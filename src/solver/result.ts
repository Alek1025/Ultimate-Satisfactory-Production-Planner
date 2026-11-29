/**
 * Turns a solved model into the structured, JSON-serializable parts of PlanResult:
 * placed buildings (with the real clock each one runs at), extraction, item flows,
 * budgets, resource use and power, plus (network plans) per-site, per-corridor and per-circuit
 * facts.
 */
import type { BudgetUse, BuildingLine, ExtractionLine, GeneratorLine, ItemFlow, NetworkResult, PlanningProblem, PlanResult } from './types';
import type { BuiltModel, FlowCol, GenCol, UnitCol } from './model';
import { balanceKey } from './model';
import type { EffectiveRequest } from './validate';
import { baseRates, shardsForClock } from './variants';

/** Below this many building-equivalents a unit is solver noise, not a building to place. */
const EPS = 1e-5;
/**
 * Below this many building-equivalents a recipe line is solver residue (seen after the integer
 * pass: 2e-5 of an Assembler). Its flows stay in the balances so targets and totals are exactly
 * what was solved, but no building is placed or listed for it.
 */
const MIN_PLACED = 1e-4;

export interface Extracted {
  buildings: BuildingLine[];
  extraction: ExtractionLine[];
  items: ItemFlow[];
  power: PlanResult['power'];
  buildingCount: number;
  budgets: PlanResult['budgets'];
  resources: PlanResult['resources'];
  network?: NetworkResult;
  /** Physical counts exceed a budget or node limit (only possible in the LP pass). */
  roundingViolations: string[];
}

const clean = (v: number) => (Math.abs(v) < 1e-6 ? 0 : v);

export function physicalCount(m: BuiltModel, u: number, x: Float64Array): number {
  const n = m.countOf.get(u);
  if (n !== undefined) return Math.round(x[n]!);
  const c = m.cols[u] as UnitCol;
  if (c.kind === 'well') return x[u]! > EPS ? 1 : 0;
  return Math.max(1, Math.ceil(x[u]! - 1e-6));
}

/** Per-key sums. */
class Tally {
  readonly m = new Map<string, number>();
  add(k: string, v: number) { this.m.set(k, (this.m.get(k) ?? 0) + v); }
  get(k: string) { return this.m.get(k) ?? 0; }
}

export function extractResult(problem: PlanningProblem, req: EffectiveRequest, m: BuiltModel, x: Float64Array): Extracted {
  const { perShard } = problem.overclock;
  const buildings: BuildingLine[] = [];
  const extraction: ExtractionLine[] = [];
  // Keyed by balanceKey(site, item); in the aggregate model that is the item.
  const produced = new Tally();
  const consumed = new Tally();
  const extracted = new Tally();
  let linearMW = 0, actualMW = 0, buildingCount = 0;
  const sloopWhere: BudgetUse['where'] = [];
  const shardWhere: BudgetUse['where'] = [];
  const groupNodes = new Map<string, { used: number; capacity: number }>();
  // Network bookkeeping
  const siteBuildings = new Tally();
  const sitePower = new Tally();
  const siteLinearPower = new Tally();
  const nodeLines: NetworkResult['nodes'] = [];
  const siteOf = (s: string | null) => (s === null ? {} : { site: s });

  for (const u of m.units) {
    const amount = x[u]!;
    if (amount <= EPS) continue;
    const c = m.cols[u] as UnitCol;
    const count = physicalCount(m, u, x);
    if (count === 0) continue;
    const clockEach = c.variant.clock * amount / count;
    const shardsEach = shardsForClock(clockEach, perShard);
    linearMW += c.powerPerUnit * amount;
    if (c.site !== null) siteLinearPower.add(c.site, c.powerPerUnit * amount);
    if (c.kind === 'recipe' && amount < MIN_PLACED) {
      const base = baseRates(c.recipe, problem.buildings[c.recipe.building]!);
      base.inputs.forEach((q) => consumed.add(balanceKey(c.site, q.item), q.rate * c.variant.clock * amount));
      base.outputs.forEach((q) => produced.add(balanceKey(c.site, q.item), q.rate * c.variant.clock * c.variant.outputMultiplier * amount));
      continue;
    }
    let powerMW: number;
    let placed: number;
    if (c.kind === 'recipe') {
      const b = problem.buildings[c.recipe.building]!;
      const p = c.recipe.averagePowerMW ?? b.powerMW;
      powerMW = count * p * clockEach ** b.powerExponent * c.variant.outputMultiplier ** b.boostPowerExponent;
      placed = count;
      const base = baseRates(c.recipe, b);
      const inputs = base.inputs.map((q) => ({ item: q.item, ratePerMin: q.rate * c.variant.clock * amount }));
      const outputs = base.outputs.map((q) => ({ item: q.item, ratePerMin: q.rate * c.variant.clock * c.variant.outputMultiplier * amount }));
      inputs.forEach((q) => consumed.add(balanceKey(c.site, q.item), q.ratePerMin));
      outputs.forEach((q) => produced.add(balanceKey(c.site, q.item), q.ratePerMin));
      buildings.push({
        ...siteOf(c.site), recipe: c.recipe.id, building: c.recipe.building, variant: c.variant, amount, count, clockEach, shardsEach,
        sloopsEach: c.variant.sloops, inputs, outputs, powerMW,
      });
      if (c.variant.sloops) sloopWhere.push({ recipe: c.recipe.id, building: c.recipe.building, count, each: c.variant.sloops });
      if (shardsEach) shardWhere.push({ recipe: c.recipe.id, building: c.recipe.building, count, each: shardsEach });
    } else {
      const rate = c.ratePerUnit * amount;
      extracted.add(balanceKey(c.site, c.resource), rate);
      if (c.kind === 'well') {
        const w = problem.wells!;
        powerMW = w.pressurizer.powerMW * clockEach ** w.pressurizer.powerExponent + w.extractor.powerMW * c.satellites;
        placed = 1 + c.satellites;
        extraction.push({
          ...siteOf(c.site), source: 'well', resource: c.resource, groupId: c.group.id, extractor: w.pressurizer.id, variant: c.variant, amount, count: 1,
          clockEach, shardsEach, ratePerMin: rate, powerMW, satellites: c.satellites,
        });
        const g = groupNodes.get(c.group.id) ?? { used: 0, capacity: 1 };
        g.used += 1;
        groupNodes.set(c.group.id, g);
        if (shardsEach) shardWhere.push({ resource: c.resource, building: w.pressurizer.id, count: 1, each: shardsEach });
        if (c.site !== null) nodeLines.push({ id: c.group.id, site: c.site, resource: c.resource, extractor: w.pressurizer.id, count: 1, clockEach, ratePerMin: rate });
      } else {
        const e = c.extractor;
        powerMW = count * e.powerMW * clockEach ** e.powerExponent;
        placed = count;
        const networkNode = c.kind === 'node' && c.site !== null;
        extraction.push({
          ...siteOf(c.site), ...(networkNode ? { nodeId: c.group.id } : {}),
          source: c.kind, resource: c.resource, ...(c.kind === 'node' ? { groupId: c.group.id, purity: c.group.purity } : {}),
          extractor: e.id, variant: c.variant, amount, count, clockEach, shardsEach, ratePerMin: rate, powerMW,
        });
        if (c.kind === 'node') {
          const g = groupNodes.get(c.group.id) ?? { used: 0, capacity: c.usableNodes };
          g.used += count;
          groupNodes.set(c.group.id, g);
          if (networkNode) nodeLines.push({ id: c.group.id, site: c.site!, resource: c.resource, extractor: e.id, count, clockEach, ratePerMin: rate });
        }
        if (shardsEach) shardWhere.push({ resource: c.resource, building: e.id, count, each: shardsEach });
      }
    }
    actualMW += powerMW;
    buildingCount += placed;
    if (c.site !== null) { sitePower.add(c.site, powerMW); siteBuildings.add(c.site, placed); }
  }

  // Generators
  const genLines = generatorLines(m, x);
  for (const g of genLines) {
    consumed.add(balanceKey(g.site, g.fuel), g.fuelPerMin);
    if (g.supplemental) consumed.add(balanceKey(g.site, g.supplemental.item), g.supplemental.ratePerMin);
    if (g.byproduct) produced.add(balanceKey(g.site, g.byproduct.item), g.byproduct.ratePerMin);
    buildingCount += g.count;
    siteBuildings.add(g.site, g.count);
  }

  // Deliveries and shortfalls by key
  const delivered = new Tally();
  for (const cs of m.deliverCols.values()) {
    for (const col of cs) {
      const c = m.cols[col] as Extract<BuiltModel['cols'][number], { kind: 'deliver' }>;
      delivered.add(balanceKey(c.site, c.item), x[col]!);
    }
  }
  const shortByItem = new Tally();
  for (const col of m.shortfallCol.values()) shortByItem.add((m.cols[col] as { item: string }).item, x[col]!);

  // Corridor flows by key
  const imports = new Tally();
  const exports = new Tally();
  for (const f of m.flows) {
    const v = x[f]!;
    if (v <= EPS) continue;
    const c = m.cols[f] as FlowCol;
    exports.add(balanceKey(c.from, c.item), v);
    imports.add(balanceKey(c.to, c.item), v);
  }

  // Item flows (whole plan)
  const byItem = (t: Tally) => {
    const out = new Tally();
    for (const [k, v] of t.m) out.add(k.includes('|') ? k.slice(k.indexOf('|') + 1) : k, v);
    return out;
  };
  const P = byItem(produced), C = byItem(consumed), E = byItem(extracted), D = byItem(delivered);
  const manualUsedAt = new Tally();
  if (m.network) {
    for (const [site, items] of req.manualAt) {
      for (const [item, avail] of items) {
        const k = balanceKey(site, item);
        manualUsedAt.add(k, Math.min(avail, Math.max(0, consumed.get(k) + delivered.get(k) + exports.get(k) - produced.get(k) - extracted.get(k) - imports.get(k))));
      }
    }
  }
  const all = new Set([...P.m.keys(), ...C.m.keys(), ...E.m.keys(), ...D.m.keys(), ...req.manual.keys()]);
  const items: ItemFlow[] = [];
  for (const item of [...all].sort()) {
    const p = P.get(item), cns = C.get(item), ex = E.get(item), d = D.get(item);
    const manualAvailable = req.manual.get(item) ?? 0;
    const manualUsed = m.network
      ? [...manualUsedAt.m].filter(([k]) => k.slice(k.indexOf('|') + 1) === item).reduce((s, [, v]) => s + v, 0)
      : Math.min(manualAvailable, Math.max(0, cns + d - p - ex));
    const surplus = Math.max(0, p + ex + manualUsed - cns - d);
    const target = req.targets.get(item);
    const flow = Math.max(p + ex + manualUsed, cns + d);
    const t = problem.items[item]?.fluid ? problem.transport.pipe : problem.transport.belt;
    items.push({
      item, produced: clean(p), consumed: clean(cns), extracted: clean(ex), manualAvailable, manualUsed: clean(manualUsed), delivered: clean(d),
      ...(target !== undefined ? { target } : {}),
      shortfall: clean(shortByItem.get(item)),
      surplus: clean(surplus),
      ...(t && flow > 1e-6 ? { lines: { transport: t.id, count: Math.ceil(flow / t.ratePerMin - 1e-9) } } : {}),
    });
  }

  // Budgets
  const sum = (w: BudgetUse['where']) => w.reduce((s, e) => s + e.count * e.each, 0);
  const budgets = {
    somersloops: { budget: req.budgets.somersloops, available: problem.holdings.somersloops, used: sum(sloopWhere), where: sloopWhere },
    powerShards: { budget: req.budgets.powerShards, available: problem.holdings.powerShards, used: sum(shardWhere), where: shardWhere },
  };

  const roundingViolations: string[] = [];
  if (budgets.somersloops.used > budgets.somersloops.budget) roundingViolations.push(`Somersloops: ${budgets.somersloops.used} needed after rounding to whole buildings, budget ${budgets.somersloops.budget}.`);
  if (budgets.powerShards.used > budgets.powerShards.budget) roundingViolations.push(`Power Shards: ${budgets.powerShards.used} needed after rounding to whole buildings, budget ${budgets.powerShards.budget}.`);
  for (const [gid, g] of groupNodes) if (g.used > g.capacity) roundingViolations.push(`${gid}: ${g.used} needed after rounding to whole extractors, ${g.capacity} available.`);

  // Resource use
  const maxRate = new Map<string, number>();
  const bestPerGroup = new Map<string, { resource: string; rate: number }>();
  for (const u of m.units) {
    const c = m.cols[u] as UnitCol;
    if (c.kind === 'node') {
      const r = c.ratePerUnit * c.usableNodes;
      const prev = bestPerGroup.get(c.group.id);
      if (!prev || r > prev.rate) bestPerGroup.set(c.group.id, { resource: c.resource, rate: r });
    } else if (c.kind === 'well') {
      const prev = bestPerGroup.get(c.group.id);
      if (!prev || c.ratePerUnit > prev.rate) bestPerGroup.set(c.group.id, { resource: c.resource, rate: c.ratePerUnit });
    }
  }
  for (const g of bestPerGroup.values()) maxRate.set(g.resource, (maxRate.get(g.resource) ?? 0) + g.rate);
  const resources: PlanResult['resources'] = [];
  for (const [resource, used] of [...E.m].sort((a, b) => a[0].localeCompare(b[0]))) {
    const unlimited = problem.unlimitedResources.includes(resource);
    const cap = req.caps.get(resource);
    const avail = unlimited ? (cap ?? null) : Math.min(maxRate.get(resource) ?? 0, cap ?? Number.POSITIVE_INFINITY);
    const map = problem.mapAvailability[resource] ?? null;
    resources.push({ resource, used: clean(used), available: avail, mapAvailability: map, mapShare: map ? used / map : null });
  }

  let network: NetworkResult | undefined;
  if (m.network) {
    const net = m.network;
    const list = (t: Tally, site: string) => [...t.m]
      .filter(([k, v]) => k.startsWith(`${site}|`) && v > 1e-6)
      .map(([k, v]) => ({ item: k.slice(site.length + 1), ratePerMin: v }))
      .sort((a, b) => a.item.localeCompare(b.item));
    const sites: NetworkResult['sites'] = net.sites.map((s) => {
      const keys = new Set([...produced.m.keys(), ...extracted.m.keys(), ...imports.m.keys(), ...manualUsedAt.m.keys()].filter((k) => k.startsWith(`${s.id}|`)));
      const surplus = new Tally();
      for (const k of keys) {
        const v = produced.get(k) + extracted.get(k) + imports.get(k) + manualUsedAt.get(k) - consumed.get(k) - exports.get(k) - delivered.get(k);
        if (v > Math.max(0.01, 1e-4 * (produced.get(k) + extracted.get(k)))) surplus.add(k, v);
      }
      return {
        id: s.id, buildings: siteBuildings.get(s.id), powerMW: sitePower.get(s.id),
        imports: list(imports, s.id), exports: list(exports, s.id), delivered: list(delivered, s.id),
        manualUsed: list(manualUsedAt, s.id), surplus: list(surplus, s.id),
      };
    });
    const corridors: NetworkResult['corridors'] = net.corridors.map((c) => {
      const flows = m.flows.map((f) => ({ f, col: m.cols[f] as FlowCol })).filter(({ f, col }) => col.corridor === c.id && x[f]! > EPS)
        .map(({ f, col }) => ({ item: col.item, ratePerMin: x[f]!, direction: col.direction }));
      return { id: c.id, flows, totalPerMin: flows.reduce((s, f) => s + f.ratePerMin, 0), budgetPerMin: c.budgetPerMin, capPerMin: c.capPerMin };
    });
    const circuits: NetworkResult['circuits'] = net.circuits.map((c) => {
      const gl = genLines.filter((g) => g.circuit === c.id);
      return {
        id: c.id,
        demandMW: c.sites.reduce((s, id) => s + sitePower.get(id), 0),
        linearDemandMW: c.sites.reduce((s, id) => s + siteLinearPower.get(id), 0),
        generatedMW: gl.reduce((s, g) => s + g.powerMW, 0),
        externalMW: c.externalMW,
        generators: gl,
      };
    });
    const goals: NetworkResult['goals'] = m.goals.map((g) => {
      const d = m.deliverCols.get(g.key)!.reduce((s, col) => s + x[col]!, 0);
      const sc = m.shortfallCol.get(g.key);
      return { item: g.item, site: g.site, target: g.target ?? null, delivered: clean(d), shortfall: sc === undefined ? 0 : clean(x[sc]!) };
    });
    for (const c of circuits) {
      if (c.demandMW > c.generatedMW + c.externalMW + 1e-6 * Math.max(1, c.demandMW)) {
        roundingViolations.push(`Circuit ${c.id}: whole buildings draw ${c.demandMW.toFixed(1)} MW; generators and external supply give ${(c.generatedMW + c.externalMW).toFixed(1)} MW.`);
      }
    }
    network = { sites, corridors, circuits, nodes: nodeLines, goals };
  }

  return {
    buildings, extraction, items,
    power: { linearMW, actualMW },
    buildingCount, budgets, resources, ...(network ? { network } : {}), roundingViolations,
  };
}

/**
 * Whole generators per circuit entry: each fuel column rounds up on its own, and an entry with a
 * pinned count places at least that many (idle ones run at 0%).
 */
function generatorLines(m: BuiltModel, x: Float64Array): GeneratorLine[] {
  const out: GeneratorLine[] = [];
  const byEntry = new Map<string, { lines: GeneratorLine[]; first: GenCol }>();
  for (const g of m.gens) {
    const c = m.cols[g] as GenCol;
    const amount = x[g]!;
    const key = `${c.circuit}|${c.entry}`;
    const e = byEntry.get(key) ?? { lines: [], first: c };
    byEntry.set(key, e);
    if (amount <= EPS) continue;
    const count = Math.max(1, Math.ceil(amount - 1e-6));
    const line: GeneratorLine = {
      site: c.site, circuit: c.circuit, generator: c.generator.id, fuel: c.fuel.item, amount, count, clockEach: amount / count,
      powerMW: amount * c.generator.powerMW, fuelPerMin: amount * c.fuel.fuelPerMin,
      supplemental: c.fuel.supplemental ? { item: c.fuel.supplemental.item, ratePerMin: amount * c.fuel.supplemental.perMin } : null,
      byproduct: c.fuel.byproduct ? { item: c.fuel.byproduct.item, ratePerMin: amount * c.fuel.byproduct.perMin } : null,
    };
    e.lines.push(line);
    out.push(line);
  }
  for (const { lines, first } of byEntry.values()) {
    const placed = lines.reduce((s, l) => s + l.count, 0);
    if (placed >= first.minCount) continue;
    const idle = first.minCount - placed;
    const into = lines.sort((a, b) => b.amount - a.amount)[0];
    if (into) { into.count += idle; into.clockEach = into.amount / into.count; continue; }
    out.push({
      site: first.site, circuit: first.circuit, generator: first.generator.id, fuel: first.fuel.item, amount: 0, count: idle, clockEach: 0,
      powerMW: 0, fuelPerMin: 0, supplemental: null, byproduct: null,
    });
  }
  return out;
}
