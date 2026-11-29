/**
 * Builds the LP/MILP for one plan.
 *
 * Columns ("units"):
 *   recipe   building-equivalents of a recipe at one variant (clock + Somersloops)
 *   node     nodes of one NodeGroup worked by one extractor at one clock
 *   well     fraction of one Resource Well's full output at one pressurizer clock
 *   water    Water Extractors
 * plus deliver (output of a requested item), shortfall (unmet part of a target),
 * count (integer pass: whole buildings, >= the unit), elastic (diagnosis only), and in network
 * plans flow (an item on a corridor, one direction) and gen (generator-equivalents at 100%).
 *
 * Rows:
 *   balance  per item (per site and item in a network plan):
 *            produced + extracted + manual + inflow - consumed - outflow - delivered >= 0
 *            (surplus allowed; reported as byproduct)
 *   target   delivered + shortfall >= target (per goal scope)
 *   limits   node groups (per node in a network plan), wells, raw caps, Somersloop and Power
 *            Shard budgets, corridor budgets and hardware caps, circuits, generator counts
 *   link     unit - count <= 0 (integer pass)
 *
 * Network plans (`req.network`): every unit belongs to one site. A node may be worked by any of
 * its candidate sites, but its limit row (<= 1 extractor) spans all of them, which is how sites
 * contend for it. A circuit row keeps the linear draw of its sites' buildings at or below its
 * generators' output plus its external supply; generators burn fuel from their own site's
 * balance, so the circuit is fuel-bound.
 *
 * Counted quantities (buildings, node use, Somersloops, shards) use the unit column in
 * the LP and the integer count column in the integer pass.
 */
import type { LimitRef, NetworkSpec, NodeGroup, PlanningProblem, ProblemExtractor, ProblemGenerator, ProblemRecipe, Variant, WellGroup } from './types';
import type { LpModel, LpRow } from './lp/types';
import { INF } from './lp/types';
import type { EffectiveGoal, EffectiveRequest } from './validate';
import type { Reachability } from './reachability';
import { baseRates, extractorVariants, recipeVariants, wellVariants, type VariantOptions } from './variants';
import { extractorCanMine } from './problem';

interface UnitBase {
  key: string;
  /** Network plans: the site this unit stands at; null in the aggregate model. */
  site: string | null;
  variant: Variant;
  powerPerUnit: number;
  buildingsPerUnit: number;
  count?: number;
}
export type UnitCol =
  | (UnitBase & { kind: 'recipe'; recipe: ProblemRecipe; io: { item: string; perUnit: number }[] })
  | (UnitBase & { kind: 'node'; group: NodeGroup; usableNodes: number; extractor: ProblemExtractor; resource: string; ratePerUnit: number })
  | (UnitBase & { kind: 'well'; group: WellGroup; satellites: number; resource: string; ratePerUnit: number })
  | (UnitBase & { kind: 'water'; extractor: ProblemExtractor; resource: string; ratePerUnit: number });
export interface FlowCol { kind: 'flow'; key: string; corridor: string; item: string; from: string; to: string; direction: 'forward' | 'reverse' }
export interface GenCol {
  kind: 'gen'; key: string; site: string; circuit: string; generator: ProblemGenerator; fuel: ProblemGenerator['fuels'][number];
  /** The circuit entry this column belongs to (index into circuit.generators). */
  entry: number;
  minCount: number;
}
export type Col =
  | UnitCol
  | FlowCol
  | GenCol
  | { kind: 'deliver'; key: string; item: string; site: string | null; goal: string }
  | { kind: 'shortfall'; key: string; item: string; site: string | null; goal: string; target: number }
  | { kind: 'count'; key: string; of: number }
  | { kind: 'elastic'; key: string; limit: number; penalty: number; tier: 'budget' | 'over-holdings' | 'cap' | 'map' };

export interface Limit { row: number; ref: Omit<LimitRef, 'used' | 'shadowPrice'> }

export interface BuiltModel {
  lp: LpModel;
  cols: Col[];
  /** Indices of unit columns. */
  units: number[];
  /** Indices of flow columns (network plans). */
  flows: number[];
  /** Indices of generator columns (network plans). */
  gens: number[];
  /** unit column index -> integer count column index (integer pass). */
  countOf: Map<number, number>;
  limits: Limit[];
  /** Balance row per item (aggregate) or per `site|item` (network). */
  balanceRow: Map<string, number>;
  /** Goal key -> deliver columns (one per site that may deliver it). */
  deliverCols: Map<string, number[]>;
  /** Goal key -> shortfall column (goals with a target). */
  shortfallCol: Map<string, number>;
  goals: EffectiveGoal[];
  integer: boolean;
  elastic: boolean;
  network: NetworkSpec | null;
}

export interface BuildOptions {
  integer: boolean;
  /** Integer pass: only unit columns with these keys are created. */
  support?: Set<string>;
  /** Diagnosis: limit rows get elastic columns and reachable targets become hard. */
  elastic?: boolean;
  variants: VariantOptions;
}

export function isUnit(c: Col): c is UnitCol {
  return c.kind === 'recipe' || c.kind === 'node' || c.kind === 'well' || c.kind === 'water';
}

export function unitResource(c: UnitCol): string | undefined {
  return c.kind === 'recipe' ? undefined : c.resource;
}

export function unitRate(c: UnitCol): number {
  return c.kind === 'recipe' ? 0 : c.ratePerUnit;
}

/** Balance key of an item at a site (the item itself in the aggregate model). */
export function balanceKey(site: string | null, item: string): string {
  return site === null ? item : `${site}|${item}`;
}

/** Items the plan's circuits may burn or need beside fuel (supplemental water). */
export function generatorItems(problem: PlanningProblem, net: NetworkSpec | null): Set<string> {
  const out = new Set<string>();
  if (!net) return out;
  const gens = new Map((problem.generators ?? []).map((g) => [g.id, g]));
  for (const c of net.circuits) {
    for (const e of c.generators) {
      const g = gens.get(e.generator);
      for (const f of g?.fuels ?? []) {
        if (e.fuel !== null && f.item !== e.fuel) continue;
        out.add(f.item);
        if (f.supplemental) out.add(f.supplemental.item);
      }
    }
  }
  return out;
}

export function buildModel(problem: PlanningProblem, req: EffectiveRequest, reach: Reachability, opts: BuildOptions): BuiltModel {
  const net = req.network;
  const cols: Col[] = [];
  const colLower: number[] = [];
  const colUpper: number[] = [];
  const integer: boolean[] = [];
  const rows: LpRow[] = [];
  const addCol = (c: Col, lo: number, hi: number, int = false) => {
    cols.push(c); colLower.push(lo); colUpper.push(hi); integer.push(int);
    return cols.length - 1;
  };
  const allowed = (key: string) => !opts.support || opts.support.has(key);
  /** Network keys carry the site; aggregate keys stay as in M0. */
  const at = (site: string | null) => (site === null ? '' : `${site}|`);

  // Sites: one implicit site (null) in the aggregate model.
  const sites: { id: string | null; allowed: (recipe: string) => boolean; water: boolean }[] = net
    ? net.sites.map((s) => {
      const allow = s.allowedRecipes ? new Set(s.allowedRecipes) : null;
      const deny = new Set(s.deniedRecipes);
      return { id: s.id, allowed: (r: string) => (!allow || allow.has(r)) && !deny.has(r), water: s.water };
    })
    : [{ id: null, allowed: () => true, water: true }];

  // ---- Unit columns
  const neededItems = new Set<string>([...req.targets.keys(), ...req.maximize, ...generatorItems(problem, net)]);
  const recipes = problem.recipes.filter((r) => reach.relevantRecipes.has(r.id));
  for (const r of recipes) for (const a of r.ingredients) neededItems.add(a.item);

  for (const site of sites) {
    for (const r of recipes) {
      if (!site.allowed(r.id)) continue;
      const b = problem.buildings[r.building]!;
      const base = baseRates(r, b);
      const power = r.averagePowerMW ?? b.powerMW;
      for (const v of recipeVariants(problem, r, opts.variants)) {
        const key = `recipe|${at(site.id)}${r.id}|${v.sloops}|${v.clock.toFixed(4)}`;
        if (!allowed(key)) continue;
        const io = [
          ...base.inputs.map((p) => ({ item: p.item, perUnit: -p.rate * v.clock })),
          ...base.outputs.map((p) => ({ item: p.item, perUnit: p.rate * v.clock * v.outputMultiplier })),
        ];
        addCol({ kind: 'recipe', key, site: site.id, recipe: r, variant: v, io, powerPerUnit: power * v.powerMultiplier, buildingsPerUnit: 1 }, 0, INF);
      }
    }
  }

  const rawNeeded = (r: string) => neededItems.has(r) && reach.sourceable.has(r);
  // Node groups: per resource and purity in the aggregate model; per node (with its candidate
  // sites) in a network plan.
  const nodeGroups: { group: NodeGroup; usable: number; sites: (string | null)[] }[] = net
    ? net.nodes.filter((n) => n.kind === 'resource-node' && !req.excluded.has(n.id) && n.sites.length)
      .map((n) => ({ group: { id: n.id, resource: n.resource, purity: n.purity, nodeIds: [n.id] }, usable: 1, sites: n.sites }))
    : problem.nodeGroups.map((g) => ({ group: g, usable: g.nodeIds.filter((n) => !req.excluded.has(n)).length, sites: [null] }));
  for (const { group: g, usable, sites: candidates } of nodeGroups) {
    if (!rawNeeded(g.resource)) continue;
    if (!usable) continue;
    const item = problem.items[g.resource]!;
    for (const site of candidates) {
      for (const e of problem.extractors) {
        if (e.kind === 'water-extractor' || !extractorCanMine(e, item)) continue;
        for (const { variant, ratePerUnit } of extractorVariants(problem, e, g.resource, g.purity, opts.variants)) {
          const key = `node|${at(site)}${g.id}|${e.id}|${variant.clock.toFixed(4)}`;
          if (!allowed(key)) continue;
          addCol({
            kind: 'node', key, site, group: g, usableNodes: usable, extractor: e, resource: g.resource, variant, ratePerUnit,
            powerPerUnit: e.powerMW * variant.powerMultiplier, buildingsPerUnit: 1,
          }, 0, INF); // bounded by the node-limit row (a column bound would hide the row's dual)
        }
      }
    }
  }
  if (problem.wells) {
    const wellGroups: { group: WellGroup; sites: (string | null)[] }[] = net ? networkWells(net) : problem.wellGroups.map((g) => ({ group: g, sites: [null] }));
    for (const { group: g, sites: candidates } of wellGroups) {
      if (!rawNeeded(g.resource)) continue;
      const sats = g.satellites.filter((s) => !req.excluded.has(s.id));
      if (!sats.length) continue;
      for (const site of candidates) {
        for (const { variant, ratePerUnit } of wellVariants(problem, sats, g.resource, opts.variants)) {
          const key = `well|${at(site)}${g.id}|${variant.clock.toFixed(4)}`;
          if (!allowed(key)) continue;
          addCol({
            kind: 'well', key, site, group: { ...g, satellites: sats }, satellites: sats.length, resource: g.resource, variant, ratePerUnit,
            powerPerUnit: problem.wells.pressurizer.powerMW * variant.powerMultiplier + problem.wells.extractor.powerMW * sats.length,
            buildingsPerUnit: 1 + sats.length,
          }, 0, INF);
        }
      }
    }
  }
  for (const res of problem.unlimitedResources) {
    if (!rawNeeded(res)) continue;
    const e = problem.extractors.find((x) => x.kind === 'water-extractor' && extractorCanMine(x, problem.items[res]!));
    if (!e) continue;
    for (const site of sites) {
      if (!site.water) continue;
      // Unlimited, so overclocking a Water Extractor never helps: base variant only.
      for (const { variant, ratePerUnit } of extractorVariants(problem, e, res, null, { allowShards: false, allowSloops: false })) {
        const key = `water|${at(site.id)}${e.id}|${variant.clock.toFixed(4)}`;
        if (!allowed(key)) continue;
        addCol({ kind: 'water', key, site: site.id, extractor: e, resource: res, variant, ratePerUnit, powerPerUnit: e.powerMW * variant.powerMultiplier, buildingsPerUnit: 1 }, 0, INF);
      }
    }
  }
  const units = cols.map((_, i) => i);

  // ---- Integer counts
  const countOf = new Map<number, number>();
  if (opts.integer) {
    // Whole counts only where a limit depends on them: Somersloop/shard variants and
    // extraction (node and well limits). Plain recipe buildings stay continuous and are
    // rounded up afterwards, which never breaks a limit and keeps the MILP small.
    for (const u of units) {
      const c = cols[u] as UnitCol;
      if (c.kind === 'recipe' && c.variant.sloops === 0 && c.variant.shards === 0) continue;
      if (c.kind === 'water') continue;
      const hi = c.kind === 'node' ? c.usableNodes : c.kind === 'well' ? 1 : INF;
      const n = addCol({ kind: 'count', key: `count|${c.key}`, of: u }, 0, hi, true);
      countOf.set(u, n);
      rows.push({ lower: -INF, upper: 0, idx: [u, n], val: [1, -1] });
    }
  }
  /** Column that counts whole things for unit u. */
  const counted = (u: number) => countOf.get(u) ?? u;

  // ---- Generators (network circuits)
  const gens: number[] = [];
  if (net) {
    const byId = new Map((problem.generators ?? []).map((g) => [g.id, g]));
    for (const c of net.circuits) {
      c.generators.forEach((e, entry) => {
        const g = byId.get(e.generator);
        if (!g) return;
        for (const f of g.fuels) {
          if (e.fuel !== null && f.item !== e.fuel) continue;
          if (!reach.reachable.has(f.item) || (f.supplemental && !reach.reachable.has(f.supplemental.item))) continue;
          gens.push(addCol({ kind: 'gen', key: `gen|${c.id}|${entry}|${f.item}`, site: e.site, circuit: c.id, generator: g, fuel: f, entry, minCount: e.minCount }, 0, INF));
        }
      });
    }
  }

  // ---- Deliver / shortfall
  const deliverCols = new Map<string, number[]>();
  const shortfallCol = new Map<string, number>();
  for (const goal of req.goals) {
    const scope: (string | null)[] = goal.site !== null ? [goal.site] : net ? net.sites.map((s) => s.id) : [null];
    deliverCols.set(goal.key, scope.map((site) => addCol({
      kind: 'deliver', key: `deliver|${site === null || goal.site !== null ? '' : `${site}|`}${goal.key}`, item: goal.item, site, goal: goal.key,
    }, 0, INF)));
  }
  for (const goal of req.goals) {
    if (goal.target === undefined) continue;
    const hard = opts.elastic && reach.reachable.has(goal.item);
    shortfallCol.set(goal.key, addCol({ kind: 'shortfall', key: `shortfall|${goal.key}`, item: goal.item, site: goal.site, goal: goal.key, target: goal.target }, 0, hard ? 0 : goal.target));
  }

  // ---- Corridor flows (network). An item may use a corridor when its medium matches and the
  // corridor's item list (if any) includes it; flows only exist for items some site balances.
  const terms = new Map<string, { idx: number[]; val: number[] }>();
  const add = (key: string, col: number, v: number) => {
    const t = terms.get(key) ?? { idx: [], val: [] };
    t.idx.push(col); t.val.push(v);
    terms.set(key, t);
  };
  for (const u of units) {
    const c = cols[u] as UnitCol;
    if (c.kind === 'recipe') c.io.forEach((p) => add(balanceKey(c.site, p.item), u, p.perUnit));
    else add(balanceKey(c.site, c.resource), u, c.ratePerUnit);
  }
  for (const g of gens) {
    const c = cols[g] as GenCol;
    add(balanceKey(c.site, c.fuel.item), g, -c.fuel.fuelPerMin);
    if (c.fuel.supplemental) add(balanceKey(c.site, c.fuel.supplemental.item), g, -c.fuel.supplemental.perMin);
    if (c.fuel.byproduct) add(balanceKey(c.site, c.fuel.byproduct.item), g, c.fuel.byproduct.perMin);
  }
  for (const cs of deliverCols.values()) for (const col of cs) { const c = cols[col] as Extract<Col, { kind: 'deliver' }>; add(balanceKey(c.site, c.item), col, -1); }

  const flows: number[] = [];
  if (net) {
    const items = new Set<string>();
    for (const k of terms.keys()) items.add(k.slice(k.indexOf('|') + 1));
    for (const site of req.manualAt.values()) for (const item of site.keys()) items.add(item);
    const sortedItems = [...items].sort();
    for (const c of net.corridors) {
      const only = c.items ? new Set(c.items) : null;
      for (const item of sortedItems) {
        const fluid = problem.items[item]?.fluid ?? false;
        if ((c.medium === 'pipe') !== fluid || (only && !only.has(item))) continue;
        const dirs: ('forward' | 'reverse')[] = c.bidirectional ? ['forward', 'reverse'] : ['forward'];
        for (const direction of dirs) {
          const [from, to] = direction === 'forward' ? [c.from, c.to] : [c.to, c.from];
          const col = addCol({ kind: 'flow', key: `flow|${c.id}|${item}|${direction}`, corridor: c.id, item, from, to, direction }, 0, INF);
          flows.push(col);
          add(balanceKey(from, item), col, -1);
          add(balanceKey(to, item), col, 1);
        }
      }
    }
  }

  // ---- Item balances
  const manualFor = (key: string) => {
    if (!net) return req.manual.get(key) ?? 0;
    const bar = key.indexOf('|');
    return req.manualAt.get(key.slice(0, bar))?.get(key.slice(bar + 1)) ?? 0;
  };
  const balanceRow = new Map<string, number>();
  for (const [key, t] of [...terms].sort((a, b) => a[0].localeCompare(b[0]))) {
    balanceRow.set(key, rows.length);
    rows.push({ lower: -manualFor(key), upper: INF, idx: t.idx, val: t.val });
  }
  for (const goal of req.goals) {
    if (goal.target === undefined) continue;
    const ds = deliverCols.get(goal.key)!;
    rows.push({ lower: goal.target, upper: INF, idx: [...ds, shortfallCol.get(goal.key)!], val: [...ds.map(() => 1), 1] });
  }

  // ---- Limits
  const limits: Limit[] = [];
  const addLimit = (ref: Limit['ref'], idx: number[], val: number[], elastic?: { penalty: number; tier: 'budget' | 'cap' | 'map'; overHoldings?: { at: number; penalty: number } }, lower = -INF) => {
    if (!idx.length) return;
    const row = rows.length;
    const r: LpRow = { lower, upper: ref.capacity, idx: [...idx], val: [...val] };
    rows.push(r);
    limits.push({ row, ref });
    if (opts.elastic && elastic) {
      if (elastic.overHoldings) {
        const room = Math.max(0, elastic.overHoldings.at - ref.capacity);
        if (room > 0) { r.idx.push(addCol({ kind: 'elastic', key: `elastic|${ref.kind}|${ref.id}`, limit: limits.length - 1, penalty: elastic.penalty, tier: 'budget' }, 0, room)); r.val.push(-1); }
        r.idx.push(addCol({ kind: 'elastic', key: `elastic+|${ref.kind}|${ref.id}`, limit: limits.length - 1, penalty: elastic.overHoldings.penalty, tier: 'over-holdings' }, 0, INF)); r.val.push(-1);
      } else {
        r.idx.push(addCol({ kind: 'elastic', key: `elastic|${ref.kind}|${ref.id}`, limit: limits.length - 1, penalty: elastic.penalty, tier: elastic.tier }, 0, INF)); r.val.push(-1);
      }
    }
  };
  // Relaxation preference in diagnosis (cheapest first): budget up to what you hold <
  // your own raw caps and corridor budgets < budget beyond what you hold < more nodes, corridor
  // hardware or generators than the network has.
  const groupUnits = new Map<string, number[]>();
  for (const u of units) {
    const c = cols[u] as UnitCol;
    if (c.kind === 'node' || c.kind === 'well') groupUnits.set(c.group.id, [...(groupUnits.get(c.group.id) ?? []), u]);
  }
  for (const [gid, us] of groupUnits) {
    const c0 = cols[us[0]!] as UnitCol;
    if (c0.kind === 'node') {
      addLimit({ kind: net ? 'node' : 'nodes', id: gid, resource: c0.resource, purity: c0.group.purity, capacity: c0.usableNodes }, us.map(counted), us.map(() => 1),
        { penalty: 100 / Math.max(c0.usableNodes, 1), tier: 'map' });
    } else if (c0.kind === 'well') {
      addLimit({ kind: 'well', id: gid, resource: c0.resource, capacity: 1 }, us.map(counted), us.map(() => 1), { penalty: 100, tier: 'map' });
    }
  }
  for (const [item, cap] of req.caps) {
    const us = units.filter((u) => unitResource(cols[u] as UnitCol) === item);
    addLimit({ kind: 'raw-cap', id: item, resource: item, capacity: cap }, us, us.map((u) => unitRate(cols[u] as UnitCol)),
      { penalty: 0.01 / Math.max(cap, 1), tier: 'cap' });
  }
  const sloopUnits = units.filter((u) => (cols[u] as UnitCol).variant.sloops > 0);
  addLimit({ kind: 'somersloop-budget', id: 'somersloops', capacity: req.budgets.somersloops },
    sloopUnits.map(counted), sloopUnits.map((u) => (cols[u] as UnitCol).variant.sloops),
    { penalty: 0.001 / Math.max(problem.holdings.somersloops, 1), tier: 'budget', overHoldings: { at: problem.holdings.somersloops, penalty: 0.1 } });
  const shardUnits = units.filter((u) => (cols[u] as UnitCol).variant.shards > 0);
  addLimit({ kind: 'shard-budget', id: 'powerShards', capacity: req.budgets.powerShards },
    shardUnits.map(counted), shardUnits.map((u) => (cols[u] as UnitCol).variant.shards),
    { penalty: 0.001 / Math.max(problem.holdings.powerShards, 1), tier: 'budget', overHoldings: { at: problem.holdings.powerShards, penalty: 0.1 } });

  if (net) {
    for (const c of net.corridors) {
      const fs = flows.filter((f) => (cols[f] as FlowCol).corridor === c.id);
      if (c.budgetPerMin !== null) {
        addLimit({ kind: 'corridor-budget', id: c.id, capacity: c.budgetPerMin }, fs, fs.map(() => 1), { penalty: 0.01 / Math.max(c.budgetPerMin, 1), tier: 'cap' });
      }
      if (c.capPerMin !== null) {
        addLimit({ kind: 'corridor-cap', id: c.id, capacity: c.capPerMin }, fs, fs.map(() => 1), { penalty: 100 / Math.max(c.capPerMin, 1), tier: 'map' });
      }
    }
    for (const c of net.circuits) {
      const on = new Set(c.sites);
      const us = units.filter((u) => on.has((cols[u] as UnitCol).site ?? ''));
      const gs = gens.filter((g) => (cols[g] as GenCol).circuit === c.id);
      // demand - generation <= external supply
      addLimit({ kind: 'circuit', id: c.id, capacity: c.externalMW },
        [...us, ...gs], [...us.map((u) => (cols[u] as UnitCol).powerPerUnit), ...gs.map((g) => -(cols[g] as GenCol).generator.powerMW)],
        { penalty: 100 / Math.max(c.externalMW, 100), tier: 'map' });
      c.generators.forEach((e, entry) => {
        if (e.maxCount === null) return;
        const es = gs.filter((g) => (cols[g] as GenCol).entry === entry);
        addLimit({ kind: 'generator-count', id: `${e.site}|${e.generator}|${e.fuel ?? '*'}`, capacity: e.maxCount }, es, es.map(() => 1),
          { penalty: 100 / Math.max(e.maxCount, 1), tier: 'map' });
      });
    }
  }

  return {
    lp: { colLower, colUpper, integer, rows },
    cols, units, flows, gens, countOf, limits, balanceRow, deliverCols, shortfallCol, goals: req.goals,
    integer: opts.integer, elastic: !!opts.elastic, network: net,
  };
}

/** Wells of a network plan: satellites grouped by core; candidate sites are any satellite's. */
function networkWells(net: NetworkSpec): { group: WellGroup; sites: string[] }[] {
  const byCore = new Map<string, { group: WellGroup; sites: Set<string> }>();
  for (const n of net.nodes) {
    if (n.kind !== 'well-satellite' || !n.wellCore) continue;
    const w = byCore.get(n.wellCore) ?? { group: { id: `well:${n.wellCore}`, coreId: n.wellCore, resource: n.resource, satellites: [] }, sites: new Set<string>() };
    if (w.group.resource !== n.resource) continue;
    w.group.satellites.push({ id: n.id, purity: n.purity });
    n.sites.forEach((s) => w.sites.add(s));
    byCore.set(n.wellCore, w);
  }
  return [...byCore.values()].filter((w) => w.sites.size)
    .sort((a, b) => a.group.coreId.localeCompare(b.group.coreId, undefined, { numeric: true }))
    .map((w) => ({ group: w.group, sites: [...w.sites].sort() }));
}

/** Column that counts whole things for unit u (count column in the integer pass). */
export function countedCol(m: BuiltModel, u: number): number {
  return m.countOf.get(u) ?? u;
}
