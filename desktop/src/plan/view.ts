// Plan view-models: pure functions from the Charter, the network, the World State and the last
// Draft allocation to what the screens show. Unit-tested in Node.
//
// Copy rule: every string here states a fact. Nothing ranks options or suggests a build.
import type { Charter, Corridor, Goal, GoalCell, Network, Phase, PlanObjective, Site } from '../../../src/planning/schema';
import type { Finding, NetworkView, SensitivityEntry } from '../../../src/planning/types';
import { elevationFlag } from '../../../src/planning/geometry';
import type { NetworkResult, PlanResult } from '../../../src/solver/types';
import type { WorldState } from '../../../src/world/types';
import type { CorridorView, ContentionView, ElevationFlagView, PlanOverlay, SiteView } from '../atlas/plan-layer';
import type { Pt } from '../atlas/plan-geometry';
import { classStem } from '../model';

// ---------------------------------------------------------------- ids and names

/** Next free id with a prefix: "g1", "g2", ... (ids are stable; names are free text). */
export function nextId(prefix: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  for (let i = 1; ; i++) if (!used.has(`${prefix}${i}`)) return `${prefix}${i}`;
}

export const phaseLabel = (p: Phase, index: number): string => `${String(index + 1).padStart(2, '0')} ${p.name || p.id}`;

export function siteName(network: Network, id: string | null): string {
  if (!id) return 'Anywhere';
  const s = network.sites.find((x) => x.id === id);
  return s ? s.name || s.id : `${id} (missing)`;
}

export const corridorName = (c: Pick<Corridor, 'id' | 'name'>): string => c.name || c.id;

/** Display name for a ClassName: the catalog's name, else the class stem. */
export function nameOf(names: ReadonlyMap<string, string>, id: string): string {
  return names.get(id) ?? classStem(id);
}

export const OBJECTIVE_LABEL: Record<PlanObjective, string> = {
  targets: 'Minimize target shortfall',
  maximize: 'Maximize the items you marked',
  scarcity: 'Minimize use of scarce resources',
  transport: 'Minimize total corridor load',
  power: 'Minimize power draw',
  buildings: 'Minimize installed buildings',
};

// ---------------------------------------------------------------- Charter matrix

export function activePhaseId(c: Charter): string | null {
  return c.activePhase && c.phases.some((p) => p.id === c.activePhase) ? c.activePhase : c.phases[0]?.id ?? null;
}

export function cellText(cell: GoalCell | undefined): string {
  if (!cell) return '';
  return 'maximize' in cell ? 'max' : formatRate(cell.rate);
}

/**
 * Parse what the player typed in a matrix cell. Blank is unconstrained (null). "max" marks the
 * item to maximize. Anything else must be a non-negative number.
 */
export function parseCell(text: string): { ok: true; cell: GoalCell | null } | { ok: false; message: string } {
  const t = text.trim().toLowerCase().replace(/,/g, '');
  if (t === '') return { ok: true, cell: null };
  if (t === 'max' || t === 'maximize') return { ok: true, cell: { maximize: true } };
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0) return { ok: false, message: 'A rate is a number of 0 or more, "max", or blank for unconstrained.' };
  return { ok: true, cell: { rate: n } };
}

export function setGoalCell(c: Charter, goalId: string, phaseId: string, cell: GoalCell | null): Charter {
  return {
    ...c,
    goals: c.goals.map((g) => {
      if (g.id !== goalId) return g;
      const cells = { ...g.cells };
      if (cell) cells[phaseId] = cell; else delete cells[phaseId];
      return { ...g, cells };
    }),
  };
}

export function addGoal(c: Charter, item: string, site: string | null): Charter {
  const goal: Goal = { id: nextId('g', c.goals.map((g) => g.id)), item, site, cells: {}, note: null };
  return { ...c, goals: [...c.goals, goal] };
}

export const removeGoal = (c: Charter, id: string): Charter => ({ ...c, goals: c.goals.filter((g) => g.id !== id) });

export function updateGoal(c: Charter, id: string, patch: Partial<Pick<Goal, 'item' | 'site' | 'note'>>): Charter {
  return { ...c, goals: c.goals.map((g) => (g.id === id ? { ...g, ...patch } : g)) };
}

export function addPhase(c: Charter, name: string): Charter {
  return { ...c, phases: [...c.phases, { id: nextId('p', c.phases.map((p) => p.id)), name }] };
}

export function renamePhase(c: Charter, id: string, name: string): Charter {
  return { ...c, phases: c.phases.map((p) => (p.id === id ? { ...p, name } : p)) };
}

/** Removing a phase drops its cells and its phase-scoped pins and exclusions. The last phase stays. */
export function removePhase(c: Charter, id: string): Charter {
  if (c.phases.length <= 1) return c;
  return {
    ...c,
    phases: c.phases.filter((p) => p.id !== id),
    activePhase: c.activePhase === id ? null : c.activePhase,
    goals: c.goals.map((g) => { const cells = { ...g.cells }; delete cells[id]; return { ...g, cells }; }),
    pins: c.pins.filter((p) => p.phase !== id),
    exclusions: c.exclusions.filter((e) => e.phase !== id),
  };
}

export function move<T>(list: readonly T[], from: number, to: number): T[] {
  const out = list.slice();
  if (from < 0 || from >= out.length || to < 0 || to >= out.length) return out;
  const [x] = out.splice(from, 1);
  out.splice(to, 0, x!);
  return out;
}

/** Pins and exclusions that apply in a phase: scoped to it, or to every phase (null). */
export function inPhase<T extends { phase: string | null }>(list: readonly T[], phaseId: string | null): T[] {
  return list.filter((x) => x.phase === null || x.phase === phaseId);
}

/** The player entered at least one positive rate or a "max" cell for this phase. */
export function hasEnteredTargets(c: Charter, phaseId: string | null): boolean {
  if (!phaseId) return false;
  return c.goals.some((g) => {
    const cell = g.cells[phaseId];
    return !!cell && ('maximize' in cell || cell.rate > 0);
  });
}

export function countTargets(c: Charter, phaseId: string | null): number {
  if (!phaseId) return 0;
  return c.goals.filter((g) => !!g.cells[phaseId]).length;
}

// ---------------------------------------------------------------- numbers

export function formatRate(n: number | null | undefined, digits = 2): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  const abs = Math.abs(n);
  const d = abs >= 100 ? 0 : abs >= 10 ? 1 : digits;
  return n.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: d });
}

export const unitOf = (medium: 'belt' | 'pipe'): string => (medium === 'pipe' ? 'm³/min' : 'items/min');

export function formatSigned(n: number, digits = 2): string {
  if (Math.abs(n) < 1e-9) return '0';
  return `${n > 0 ? '+' : '−'}${formatRate(Math.abs(n), digits)}`;
}

// ---------------------------------------------------------------- allocation facts

/** Per-corridor facts of a network allocation. Aggregate (M0) results have none. */
export type CorridorFlow = NetworkResult['corridors'][number];
export type SiteResult = NetworkResult['sites'][number];

export function corridorFlows(result: PlanResult | null): Map<string, CorridorFlow> {
  return new Map((result?.network?.corridors ?? []).map((c) => [c.id, c]));
}

export function siteResult(result: PlanResult | null, id: string): SiteResult | null {
  return result?.network?.sites.find((s) => s.id === id) ?? null;
}

/** Nodes the allocation works for a site. */
export function siteNodes(result: PlanResult | null, id: string): NetworkResult['nodes'] {
  return (result?.network?.nodes ?? []).filter((n) => n.site === id);
}

/** Targets met in a result: items with a target whose shortfall is (numerically) zero. */
export function targetsMet(result: PlanResult | null): { met: number; total: number } {
  const rows = (result?.items ?? []).filter((i) => i.target !== undefined && i.target > 0);
  return { met: rows.filter((i) => i.shortfall <= 1e-6 * Math.max(1, i.target ?? 1)).length, total: rows.length };
}

export type RunLike = { state: 'running' | 'complete' | 'partial' | 'engine-error' | 'cancelled'; stage: { done: number; total: number }; latest: PlanResult | null; terminal: { type: string; message?: string } | null };

/**
 * The status line of a run. A solver failure is an engine error, never "Infeasible"; a stopped
 * solve is "Partial · stage k of n". Targets the plan cannot meet are stated as such.
 */
export function runStatus(run: RunLike): { label: string; tone: 'ok' | 'warn' | 'bad' | 'muted' } {
  const st = `stage ${run.stage.done} of ${run.stage.total || '?'}`;
  switch (run.state) {
    case 'running': return { label: `Running · ${st}`, tone: 'muted' };
    case 'partial': return { label: `Partial · ${st} (time limit)`, tone: 'warn' };
    case 'cancelled': return { label: `Partial · ${st} (cancelled)`, tone: 'warn' };
    case 'engine-error': return { label: `Engine error · ${run.terminal?.message ?? 'the solver stopped'}`, tone: 'bad' };
    case 'complete': {
      const s = run.latest?.status;
      if (s === 'targets-not-met') return { label: 'Complete · entered targets not met', tone: 'bad' };
      if (s === 'invalid-request') return { label: 'Request refused', tone: 'bad' };
      if (s === 'unbounded') return { label: 'Complete · unbounded objective', tone: 'warn' };
      return { label: run.latest?.provenOptimal === false ? 'Complete · not proven optimal' : 'Complete', tone: 'ok' };
    }
  }
}

// ---------------------------------------------------------------- sensitivity

export interface SensitivityRow { label: string; value: string; tone?: 'bad' | 'muted' }

/** Plain statements from one sensitivity entry. Binding rows give shadow prices only (no lower bound). */
export function sensitivityRows(e: SensitivityEntry, unit: string): SensitivityRow[] {
  const rows: SensitivityRow[] = [{ label: `${limitLabel(e.limit)} used`, value: `${formatRate(e.used)} / ${formatRate(e.capacity)} ${unit}` }];
  if (!e.binding) {
    if (e.unchangedRange) {
      rows.push({ label: 'Allocation unchanged for capacities', value: `${formatRate(e.unchangedRange.from)} – ${e.unchangedRange.to === null ? 'no upper limit' : formatRate(e.unchangedRange.to)}` });
    } else rows.push({ label: 'Not binding at any objective level', value: '—', tone: 'muted' });
    return rows;
  }
  for (const l of e.levels) {
    rows.push({ label: `Binding · ${l.level}`, value: `${formatSigned(l.shadowPrice, 3)} ${l.unit} per ${unit.replace('/min', '')}` });
  }
  return rows;
}

const limitLabel = (l: SensitivityEntry['limit']): string =>
  ({ budget: 'Budget', cap: 'Hardware cap', supply: 'Supply', nodes: 'Nodes', 'cap-raw': 'Raw cap', 'budget-items': 'Budget', count: 'Count' })[l] ?? l;

// ---------------------------------------------------------------- overlay

/** Elevation flag from a node's own Z (owner decision 3), by src/planning's own rule. */
export function elevationOf(zCm: number | null, t: Network['elevation']): 'underground' | 'high' | null {
  return elevationFlag(zCm, t).flag;
}

/** Route of a corridor in world cm: from-site, waypoints, to-site. Null when an end is unplaced. */
export function corridorRoute(c: Corridor, sites: ReadonlyMap<string, Site>): Pt[] | null {
  const a = sites.get(c.from)?.position, b = sites.get(c.to)?.position;
  if (!a || !b) return null;
  return [[a[0], a[1]], ...c.waypoints.map((w) => [w[0], w[1]] as Pt), [b[0], b[1]]];
}

export interface OverlayInput {
  network: Network;
  world: WorldState | null;
  view: NetworkView | null;
  result: PlanResult | null;
  /** Resource and item names by ClassName. */
  names: ReadonlyMap<string, string>;
}

export function buildOverlay({ network, world, view, result, names }: OverlayInput): PlanOverlay {
  const siteMap = new Map(network.sites.map((s) => [s.id, s]));
  const flows = corridorFlows(result);
  const views = new Map((view?.corridors ?? []).map((c) => [c.id, c]));
  const corridorCount = new Map<string, number>();
  for (const c of network.corridors) for (const s of [c.from, c.to]) corridorCount.set(s, (corridorCount.get(s) ?? 0) + 1);

  const sites: SiteView[] = [];
  for (const s of network.sites) {
    if (!s.position) continue;
    const n = corridorCount.get(s.id) ?? 0;
    sites.push({ id: s.id, name: s.name || s.id, sub: `${n} corridor${n === 1 ? '' : 's'}${s.claimRadiusM ? ` · ${formatRate(s.claimRadiusM)} m claim` : ''}`, x: s.position[0], y: s.position[1] });
  }

  const corridors: CorridorView[] = [];
  for (const c of network.corridors) {
    const route = corridorRoute(c, siteMap);
    if (!route) continue;
    const f = flows.get(c.id);
    const v = views.get(c.id);
    const load = f ? f.totalPerMin : null;
    const cap = v?.capPerMin ?? f?.capPerMin ?? null;
    const budget = c.budgetPerMin;
    const over = (load !== null && ((budget !== null && load > budget + 1e-6) || (cap !== null && load > cap + 1e-6))) || !!v?.overCap;
    const items = (f?.flows ?? []).filter((x) => x.ratePerMin > 1e-9).map((x) => nameOf(names, x.item));
    const what = items.length ? items.slice(0, 2).join(' · ') + (items.length > 2 ? ` +${items.length - 2}` : '') : c.medium === 'pipe' ? 'Pipe' : 'Belt';
    const unit = c.medium === 'pipe' ? ' m³' : '';
    const amount = load !== null ? `${formatRate(load)}${budget !== null ? ` / ${formatRate(budget)}` : ''}` : budget !== null ? `budget ${formatRate(budget)}` : 'no budget';
    corridors.push({
      id: c.id, kind: c.medium, label: `${corridorName(c)} · ${what} ${amount}${unit}`, points: route,
      budget: budget ?? cap, load, state: over ? 'over' : load === null ? 'na' : 'ok',
    });
  }

  const nodes = new Map((world?.nodes ?? []).map((n) => [n.id, n]));
  const contended: ContentionView[] = [];
  const flags: ElevationFlagView[] = [];
  if (view) {
    for (const nv of view.nodes) {
      const n = nodes.get(nv.id);
      if (!n?.position) continue;
      if (nv.contended) contended.push({ nodeId: nv.id, x: n.position[0], y: n.position[1], label: `CONTENDED · ${nv.resource ? nameOf(names, nv.resource) : 'node'} · ${nv.candidates.length} sites` });
      if (nv.elevation.flag) flags.push({ nodeId: nv.id, x: n.position[0], y: n.position[1], kind: nv.elevation.flag });
    }
  } else {
    // Without the Engine's network view, contention and flags are computed from the network alone.
    const claimers = new Map<string, Set<string>>();
    for (const cl of network.claims) {
      const set = claimers.get(cl.node) ?? new Set<string>();
      set.add(cl.site); claimers.set(cl.node, set);
    }
    for (const s of network.sites) {
      if (!s.position || !s.claimRadiusM) continue;
      const r = s.claimRadiusM * 100;
      for (const n of world?.nodes ?? []) {
        if (!n.position || (n.kind !== 'resource-node' && n.kind !== 'well-satellite')) continue;
        if (Math.hypot(n.position[0] - s.position[0], n.position[1] - s.position[1]) <= r) {
          const set = claimers.get(n.id) ?? new Set<string>();
          set.add(s.id); claimers.set(n.id, set);
        }
      }
    }
    for (const [id, set] of claimers) {
      const n = nodes.get(id);
      if (set.size > 1 && n?.position) contended.push({ nodeId: id, x: n.position[0], y: n.position[1], label: `CONTENDED · ${n.resource ? nameOf(names, n.resource) : 'node'} · ${set.size} sites` });
    }
    for (const n of world?.nodes ?? []) {
      if (!n.position) continue;
      const flag = elevationOf(n.position[2], network.elevation);
      if (flag) flags.push({ nodeId: n.id, x: n.position[0], y: n.position[1], kind: flag });
    }
  }
  return { corridors, sites, contended, flags };
}

// ---------------------------------------------------------------- findings

export interface FindingLike { code: string; message: string; severity?: string; refs?: { kind: string; id: string }[]; tier?: string }

export type FindingInput = { code: string; message: string; severity?: unknown; refs?: unknown; tier?: unknown };

export function asFinding(f: FindingInput): FindingLike {
  const refs = Array.isArray(f.refs) ? (f.refs as { kind: string; id: string }[]).filter((r) => r && typeof r.kind === 'string' && typeof r.id === 'string') : [];
  return {
    code: f.code, message: f.message, refs,
    ...(typeof f.severity === 'string' ? { severity: f.severity } : {}),
    ...(typeof f.tier === 'string' ? { tier: f.tier } : {}),
  };
}

export function findingsFor(list: readonly FindingLike[], kind: string, id: string): FindingLike[] {
  return list.filter((f) => f.refs?.some((r) => r.kind === kind && r.id === id));
}

/** Counts by severity (bad, warn, info), in that fixed order. */
export function severityCounts(list: readonly FindingLike[]): { bad: number; warn: number; info: number } {
  const c = { bad: 0, warn: 0, info: 0 };
  for (const f of list) if (f.severity === 'bad' || f.severity === 'warn' || f.severity === 'info') c[f.severity]++;
  return c;
}

export const severityOf = (f: Pick<Finding, 'severity'> | FindingLike): 'bad' | 'warn' | 'info' =>
  f.severity === 'bad' || f.severity === 'warn' ? f.severity : 'info';

// ---------------------------------------------------------------- Options

export interface TradeoffRow { metric: string; unit: string; a: number | null; b: number | null }

/**
 * Side-by-side facts from two results, in a fixed metric order (never sorted by value, so the
 * layout cannot imply a ranking). Missing values are null (shown as N/A).
 */
export function tradeoffRows(a: PlanResult | null, b: PlanResult | null, corridors: readonly Pick<Corridor, 'id' | 'name' | 'medium'>[]): TradeoffRow[] {
  const rows: TradeoffRow[] = [];
  const both = (metric: string, unit: string, f: (r: PlanResult) => number | null) =>
    rows.push({ metric, unit, a: a ? f(a) : null, b: b ? f(b) : null });
  both('Entered targets met', 'targets', (r) => targetsMet(r).met);
  both('Whole buildings', 'buildings', (r) => r.buildingCount);
  both('Power draw', 'MW', (r) => r.power.actualMW);
  both('Somersloops used', 'items', (r) => r.budgets.somersloops.used);
  both('Power Shards used', 'items', (r) => r.budgets.powerShards.used);
  const fa = corridorFlows(a), fb = corridorFlows(b);
  if (fa.size || fb.size) {
    both('Total corridor load', 'per min', (r) => [...corridorFlows(r).values()].reduce((s, c) => s + c.totalPerMin, 0));
    const ids = [...new Set([...corridors.map((c) => c.id), ...fa.keys(), ...fb.keys()])];
    for (const id of ids) {
      const c = corridors.find((x) => x.id === id);
      rows.push({
        metric: `${c ? corridorName(c) : id} load`, unit: c ? unitOf(c.medium) : 'per min',
        a: a ? fa.get(id)?.totalPerMin ?? null : null, b: b ? fb.get(id)?.totalPerMin ?? null : null,
      });
    }
  }
  const resources = [...new Set([...(a?.resources ?? []), ...(b?.resources ?? [])].map((r) => r.resource))].sort();
  for (const res of resources) {
    rows.push({
      metric: `${classStem(res)} extracted`, unit: 'per min',
      a: a ? a.resources.find((r) => r.resource === res)?.used ?? 0 : null,
      b: b ? b.resources.find((r) => r.resource === res)?.used ?? 0 : null,
    });
  }
  return rows;
}

