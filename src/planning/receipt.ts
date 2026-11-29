/**
 * After a solve: the Draft allocation receipt (goals met, whole-building recheck, Provisional
 * reasons, metrics, sensitivity from duals) and the Options tradeoff receipt.
 *
 * Receipts state facts. They never rank allocations and never say what to build; the tradeoff
 * receipt has no "better", "winner" or score field by construction. Pure; safe for the renderer.
 */
import type { SolveFinal } from '../solver/port';
import type { LimitRef, PlanResult } from '../solver/types';
import type { AllocationReceipt, CompiledPlan, ReceiptMetrics, SensitivityEntry, TradeoffReceipt, WholeBuildingCheck } from './types';

const TOL = 1e-6;
const within = (used: number, cap: number) => used <= cap + TOL * Math.max(1, Math.abs(cap));
const fmt = (v: number) => Number(v.toFixed(2)).toLocaleString('en-US', { maximumFractionDigits: 2 });

type Final = Pick<SolveFinal, 'outcome' | 'stage' | 'result'>;

export function summarizeAllocation(plan: CompiledPlan, final: Final): AllocationReceipt {
  const r = final.result;
  const provisional = [...plan.provisional];
  if (final.outcome === 'partial') provisional.push(`Partial · stage ${final.stage.done} of ${final.stage.total}.`);
  else if (r && !r.provenOptimal) provisional.push('The solver stopped at a time limit before proving this allocation optimal.');
  if (!r) provisional.push('No stage finished, so there is no allocation yet.');

  const goals = goalRows(plan, r);
  const met = goals.filter((g) => g.target !== null && g.shortfall <= TOL * Math.max(1, g.target)).length;
  const total = goals.filter((g) => g.target !== null).length;
  const wholeBuilding = r ? recheck(plan, r) : { state: 'failed' as const, wholeBuildings: 0, checks: [{ name: 'Allocation', ok: false, detail: 'No allocation to check.' }] };
  const standing: AllocationReceipt['standing'] = provisional.length || wholeBuilding.state === 'failed' ? 'provisional' : 'checked';

  return {
    schema: 'ussp/allocation-receipt@1',
    fingerprint: plan.fingerprint,
    phase: { id: plan.index.phase.id, name: plan.index.phase.name },
    outcome: final.outcome,
    stage: { ...final.stage },
    status: r?.status ?? null,
    standing,
    provisional,
    goals: { met, total, rows: goals },
    wholeBuilding,
    metrics: metrics(r),
    sensitivity: r ? sensitivity(plan, r) : [],
  };
}

function goalRows(plan: CompiledPlan, r: PlanResult | null): AllocationReceipt['goals']['rows'] {
  return plan.index.goals.map((g) => {
    const target = g.kind === 'rate' ? g.ratePerMin : null;
    if (!r) return { id: g.id, item: g.item, site: g.site, target, delivered: 0, shortfall: target ?? 0 };
    if (r.network) {
      const row = r.network.goals.find((x) => x.item === g.item && x.site === g.site);
      return { id: g.id, item: g.item, site: g.site, target, delivered: row?.delivered ?? 0, shortfall: target === null ? 0 : row?.shortfall ?? target };
    }
    const flow = r.items.find((i) => i.item === g.item);
    return { id: g.id, item: g.item, site: g.site, target, delivered: flow?.delivered ?? 0, shortfall: target === null ? 0 : flow?.shortfall ?? target };
  });
}

/**
 * Whole-building recheck ("Whole buildings are rechecked before Passed"): with every building,
 * extractor and generator rounded to a whole count at the clock it really runs, re-verify node
 * use, ports, corridors, circuits and budgets against the compiled spec.
 */
export function recheck(plan: CompiledPlan, r: PlanResult): WholeBuildingCheck {
  const checks: WholeBuildingCheck['checks'] = [];
  const problem = plan.spec.problem;
  const req = plan.spec.request;

  const targets = r.items.filter((i) => i.target !== undefined);
  const short = r.status === 'targets-not-met' || r.status === 'invalid-request';
  checks.push({ name: 'Entered targets', ok: !short, detail: short ? `${(r.infeasibility?.shortfalls.length ?? targets.filter((t) => t.shortfall > 0).length)} target(s) short.` : `${targets.length} target item(s) met.` });

  // Nodes: each node holds one extractor; each aggregate node group at most its usable nodes.
  const overNodes: string[] = [];
  if (r.network) {
    const use = new Map<string, number>();
    for (const n of r.network.nodes) use.set(n.id, (use.get(n.id) ?? 0) + n.count);
    for (const [id, n] of use) if (n > 1) overNodes.push(`${id} (${n})`);
  } else {
    const excluded = new Set(req.excludedNodes);
    const usable = new Map(problem.nodeGroups.map((g) => [g.id, g.nodeIds.filter((n) => !excluded.has(n)).length]));
    const use = new Map<string, number>();
    for (const e of r.extraction) if (e.source === 'node' && e.groupId) use.set(e.groupId, (use.get(e.groupId) ?? 0) + e.count);
    for (const [id, n] of use) if (n > (usable.get(id) ?? 0)) overNodes.push(`${id} (${n} of ${usable.get(id) ?? 0})`);
    for (const e of r.extraction) if (e.source === 'well' && e.count > 1) overNodes.push(`${e.groupId} (${e.count})`);
  }
  checks.push({ name: 'Nodes', ok: !overNodes.length, detail: overNodes.length ? `More extractors than nodes: ${overNodes.join(', ')}.` : 'One extractor per node at most.' });

  // Ports: no building input or output above the fastest unlocked belt or pipe.
  const overPorts: string[] = [];
  for (const b of r.buildings) {
    for (const p of [...b.inputs, ...b.outputs]) {
      const t = problem.items[p.item]?.fluid ? problem.transport.pipe : problem.transport.belt;
      if (t && b.count > 0 && !within(p.ratePerMin / b.count, t.ratePerMin)) overPorts.push(`${b.recipe} ${p.item} ${fmt(p.ratePerMin / b.count)}/min`);
    }
  }
  checks.push({ name: 'Belt and pipe ports', ok: !overPorts.length, detail: overPorts.length ? `Ports above the fastest unlocked belt or pipe: ${overPorts.slice(0, 5).join('; ')}.` : 'Every port fits the fastest unlocked belt or pipe.' });

  if (r.network) {
    const overCorr: string[] = [];
    for (const c of r.network.corridors) {
      if (c.budgetPerMin !== null && !within(c.totalPerMin, c.budgetPerMin)) overCorr.push(`${c.id} ${fmt(c.totalPerMin)} of budget ${fmt(c.budgetPerMin)}/min`);
      if (c.capPerMin !== null && !within(c.totalPerMin, c.capPerMin)) overCorr.push(`${c.id} ${fmt(c.totalPerMin)} of cap ${fmt(c.capPerMin)}/min`);
    }
    checks.push({ name: 'Corridors', ok: !overCorr.length, detail: overCorr.length ? `Over a corridor limit: ${overCorr.join('; ')}.` : `${r.network.corridors.length} corridor(s) within budget and hardware cap.` });
    const overCirc: string[] = [];
    for (const c of r.network.circuits) {
      if (!within(c.demandMW, c.generatedMW + c.externalMW)) overCirc.push(`${c.id} draws ${fmt(c.demandMW)} MW of ${fmt(c.generatedMW + c.externalMW)} MW`);
    }
    checks.push({ name: 'Circuits', ok: !overCirc.length, detail: overCirc.length ? `Over supply: ${overCirc.join('; ')}.` : `${r.network.circuits.length} circuit(s) within supply.` });
  }

  const b = r.budgets;
  const overBudget = [
    ...(within(b.somersloops.used, b.somersloops.budget) ? [] : [`Somersloops ${b.somersloops.used} of ${b.somersloops.budget}`]),
    ...(within(b.powerShards.used, b.powerShards.budget) ? [] : [`Power Shards ${b.powerShards.used} of ${b.powerShards.budget}`]),
  ];
  checks.push({ name: 'Somersloop and Power Shard budgets', ok: !overBudget.length, detail: overBudget.length ? `${overBudget.join('; ')}.` : 'Within both budgets.' });

  return { state: checks.every((c) => c.ok) ? 'passed' : 'failed', wholeBuildings: r.buildingCount, checks };
}

function metrics(r: PlanResult | null): ReceiptMetrics {
  const corridorLoad: Record<string, number> = {};
  for (const c of r?.network?.corridors ?? []) corridorLoad[c.id] = c.totalPerMin;
  return {
    wholeBuildings: r?.buildingCount ?? 0,
    powerMW: r?.power.actualMW ?? 0,
    generatedMW: (r?.network?.circuits ?? []).reduce((s, c) => s + c.generatedMW, 0),
    corridorLoad,
    totalCorridorLoad: Object.values(corridorLoad).reduce((s, v) => s + v, 0),
    nodesUsed: r?.network
      ? new Set(r.network.nodes.map((n) => n.id)).size
      : (r?.extraction ?? []).filter((e) => e.source === 'node').reduce((s, e) => s + e.count, 0),
    somersloops: r?.budgets.somersloops.used ?? 0,
    powerShards: r?.budgets.powerShards.used ?? 0,
  };
}

const KIND: Record<LimitRef['kind'], [SensitivityEntry['kind'], SensitivityEntry['limit']]> = {
  'corridor-budget': ['corridor', 'budget'],
  'corridor-cap': ['corridor', 'cap'],
  circuit: ['circuit', 'supply'],
  node: ['node', 'nodes'],
  nodes: ['nodes', 'nodes'],
  well: ['well', 'nodes'],
  'raw-cap': ['raw-cap', 'cap-raw'],
  'somersloop-budget': ['somersloop-budget', 'budget-items'],
  'shard-budget': ['shard-budget', 'budget-items'],
  'generator-count': ['generator-count', 'count'],
};

/**
 * Sensitivity from duals. A row binding at some objective level lists its shadow price per level.
 * A row binding at no level keeps the allocation unchanged for any capacity from what it uses up
 * to the next hard limit: its dual stays zero, so every level's optimum stays optimal.
 */
export function sensitivity(plan: CompiledPlan, r: PlanResult): SensitivityEntry[] {
  const entries = new Map<string, SensitivityEntry>();
  const key = (kind: string, id: string, limit: string) => `${kind}|${id}|${limit}`;
  const put = (kind: SensitivityEntry['kind'], limit: SensitivityEntry['limit'], id: string, capacity: number, used: number) => {
    const k = key(kind, id, limit);
    if (!entries.has(k)) entries.set(k, { kind, id, limit, capacity, used, binding: false, levels: [], unchangedRange: null });
    return entries.get(k)!;
  };

  for (const c of r.network?.corridors ?? []) {
    if (c.budgetPerMin !== null) put('corridor', 'budget', c.id, c.budgetPerMin, c.totalPerMin);
    if (c.capPerMin !== null) put('corridor', 'cap', c.id, c.capPerMin, c.totalPerMin);
  }
  for (const c of r.network?.circuits ?? []) put('circuit', 'supply', c.id, c.externalMW, c.linearDemandMW - c.generatedMW);
  for (const cap of plan.spec.request.rawCaps) put('raw-cap', 'cap-raw', cap.item, cap.maxPerMin, r.resources.find((x) => x.resource === cap.item)?.used ?? 0);
  put('somersloop-budget', 'budget-items', 'somersloops', r.budgets.somersloops.budget, r.budgets.somersloops.used);
  put('shard-budget', 'budget-items', 'powerShards', r.budgets.powerShards.budget, r.budgets.powerShards.used);
  for (const n of r.network?.nodes ?? []) {
    const e = put(n.id.startsWith('well:') ? 'well' : 'node', 'nodes', n.id, 1, 0);
    e.used += n.count;
  }

  for (const level of r.levels) {
    const name = level.item ? `${level.kind}:${level.item}` : level.kind;
    for (const b of level.binding) {
      const [kind, limit] = KIND[b.kind];
      const e = put(kind, limit, b.id, b.capacity, b.used);
      e.binding = true;
      e.levels.push({ level: name, unit: level.unit, shadowPrice: b.shadowPrice ?? 0 });
    }
  }
  for (const e of entries.values()) {
    if (e.binding) continue;
    const corridor = e.kind === 'corridor' && e.limit === 'budget' ? r.network?.corridors.find((c) => c.id === e.id) : undefined;
    e.unchangedRange = { from: Math.max(0, e.used), to: corridor?.capPerMin ?? null };
  }
  return [...entries.values()].sort((a, b) => Number(b.binding) - Number(a.binding) || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id) || a.limit.localeCompare(b.limit));
}

/**
 * Side-by-side facts for two allocations ("Options"). No ranking: the rows list each metric for
 * A and B and their difference (B − A), and nothing says which is preferable.
 */
export function compareOptions(a: AllocationReceipt, b: AllocationReceipt, labels: { a: string; b: string } = { a: 'A', b: 'B' }): TradeoffReceipt {
  const rows: TradeoffReceipt['rows'] = [];
  const row = (metric: string, unit: string, va: number, vb: number) => rows.push({ metric, unit, a: va, b: vb, delta: vb - va });
  row('Whole buildings', 'buildings', a.metrics.wholeBuildings, b.metrics.wholeBuildings);
  row('Power draw', 'MW', a.metrics.powerMW, b.metrics.powerMW);
  row('Generated power', 'MW', a.metrics.generatedMW, b.metrics.generatedMW);
  row('Corridor load', 'per min', a.metrics.totalCorridorLoad, b.metrics.totalCorridorLoad);
  for (const id of [...new Set([...Object.keys(a.metrics.corridorLoad), ...Object.keys(b.metrics.corridorLoad)])].sort()) {
    row(`Corridor ${id} load`, 'per min', a.metrics.corridorLoad[id] ?? 0, b.metrics.corridorLoad[id] ?? 0);
  }
  row('Nodes used', 'nodes', a.metrics.nodesUsed, b.metrics.nodesUsed);
  row('Somersloops', 'items', a.metrics.somersloops, b.metrics.somersloops);
  row('Power Shards', 'items', a.metrics.powerShards, b.metrics.powerShards);
  row('Entered targets met', 'goals', a.goals.met, b.goals.met);
  const targets = (x: AllocationReceipt) => JSON.stringify(x.goals.rows.map((g) => [g.item, g.site, g.target]).sort());
  return {
    schema: 'ussp/tradeoff-receipt@1',
    note: 'No ranking; your objective order decides',
    a: { label: labels.a, fingerprint: a.fingerprint, standing: a.standing },
    b: { label: labels.b, fingerprint: b.fingerprint, standing: b.standing },
    sameTargets: targets(a) === targets(b),
    rows,
  };
}
