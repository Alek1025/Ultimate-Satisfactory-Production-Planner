import { describe, expect, it } from 'vitest';
import { emptyCharter, emptyNetwork, parseCharter, parseNetwork, type Network } from '../../src/planning/schema';
import type { SensitivityEntry } from '../../src/planning/types';
import type { PlanResult } from '../../src/solver/types';
import {
  addGoal, addPhase, buildOverlay, cellText, corridorFlows, elevationOf, hasEnteredTargets, inPhase, move, nextId, parseCell, removePhase,
  runStatus, sensitivityRows, setGoalCell, targetsMet, tradeoffRows,
} from '../../desktop/src/plan/view';

function result(patch: Partial<PlanResult> = {}): PlanResult {
  const budget = { budget: 0, available: 0, used: 0, where: [] };
  return {
    schemaVersion: 1, status: 'optimal', pass: 'lp', provenOptimal: true, stage: { done: 3, total: 3 }, levels: [], buildings: [], extraction: [],
    items: [], power: { linearMW: 10, actualMW: 12 }, buildingCount: 4, budgets: { somersloops: budget, powerShards: budget }, resources: [],
    explanation: [], assumptions: [], warnings: [], provenance: { gameDataHash: 'x', saveBuild: 1, solvedAt: '', solver: 'highs' },
    ...patch,
  } as PlanResult;
}

describe('Charter matrix edits', () => {
  it('parses cells: blank is unconstrained, "max" maximizes, numbers are rates', () => {
    expect(parseCell('')).toEqual({ ok: true, cell: null });
    expect(parseCell('  ')).toEqual({ ok: true, cell: null });
    expect(parseCell('max')).toEqual({ ok: true, cell: { maximize: true } });
    expect(parseCell('1,200')).toEqual({ ok: true, cell: { rate: 1200 } });
    expect(parseCell('0')).toEqual({ ok: true, cell: { rate: 0 } });
    expect(parseCell('-5').ok).toBe(false);
    expect(parseCell('lots').ok).toBe(false);
    expect(cellText(undefined)).toBe('');
    expect(cellText({ maximize: true })).toBe('max');
    expect(cellText({ rate: 90 })).toBe('90');
  });

  it('sets and clears cells, and keeps documents valid for the schema', () => {
    let c = addGoal(emptyCharter(), 'Desc_IronPlate_C', null);
    const g = c.goals[0]!;
    c = setGoalCell(c, g.id, 'p1', { rate: 120 });
    expect(c.goals[0]!.cells).toEqual({ p1: { rate: 120 } });
    expect(parseCharter(c)).toEqual(c);
    c = setGoalCell(c, g.id, 'p1', null);
    expect(c.goals[0]!.cells).toEqual({});
  });

  it('removing a phase drops its cells, pins and exclusions, but never the last phase', () => {
    let c = addPhase(emptyCharter(), 'Expansion');
    const p2 = c.phases[1]!.id;
    c = addGoal(c, 'Desc_IronPlate_C', null);
    c = setGoalCell(setGoalCell(c, 'g1', 'p1', { rate: 1 }), 'g1', p2, { rate: 2 });
    c = { ...c, activePhase: p2, exclusions: [{ id: 'x1', phase: p2, kind: 'node', target: 'n1', note: null }, { id: 'x2', phase: null, kind: 'node', target: 'n2', note: null }] };
    const after = removePhase(c, p2);
    expect(after.phases.map((p) => p.id)).toEqual(['p1']);
    expect(after.goals[0]!.cells).toEqual({ p1: { rate: 1 } });
    expect(after.exclusions.map((x) => x.id)).toEqual(['x2']);
    expect(after.activePhase).toBeNull();
    expect(removePhase(after, 'p1')).toBe(after);
    expect(parseCharter(after)).toEqual(after);
  });

  it('Draft allocation requires targets the player entered for the phase', () => {
    let c = addGoal(emptyCharter(), 'Desc_IronPlate_C', null);
    expect(hasEnteredTargets(c, 'p1')).toBe(false);
    c = setGoalCell(c, 'g1', 'p1', { rate: 0 });
    expect(hasEnteredTargets(c, 'p1')).toBe(false);
    expect(hasEnteredTargets(setGoalCell(c, 'g1', 'p1', { rate: 30 }), 'p1')).toBe(true);
    expect(hasEnteredTargets(setGoalCell(c, 'g1', 'p1', { maximize: true }), 'p1')).toBe(true);
    expect(hasEnteredTargets(setGoalCell(c, 'g1', 'p1', { rate: 30 }), 'p2')).toBe(false);
    expect(hasEnteredTargets(c, null)).toBe(false);
  });

  it('scopes pins to a phase or every phase, and reorders lists', () => {
    const list = [{ id: 'a', phase: null }, { id: 'b', phase: 'p1' }, { id: 'c', phase: 'p2' }];
    expect(inPhase(list, 'p1').map((x) => x.id)).toEqual(['a', 'b']);
    expect(move(['targets', 'power', 'buildings'], 2, 0)).toEqual(['buildings', 'targets', 'power']);
    expect(move(['a'], 0, 4)).toEqual(['a']);
    expect(nextId('g', ['g1', 'g3'])).toBe('g2');
  });
});

describe('Draft allocation status', () => {
  const run = (state: Parameters<typeof runStatus>[0]['state'], latest: PlanResult | null = null, terminal: { type: string; message?: string } | null = null) =>
    ({ state, stage: { done: 2, total: 5 }, latest, terminal });

  it('a solver failure is an engine error, never "Infeasible"', () => {
    const s = runStatus(run('engine-error', null, { type: 'engine-error', message: 'solver process exited' }));
    expect(s.label).toMatch(/^Engine error/);
    expect(s.label).not.toMatch(/infeasible/i);
  });

  it('a stopped solve is "Partial · stage k of n"', () => {
    expect(runStatus(run('partial')).label).toMatch(/^Partial · stage 2 of 5/);
    expect(runStatus(run('cancelled')).label).toMatch(/^Partial · stage 2 of 5/);
    expect(runStatus(run('running')).label).toBe('Running · stage 2 of 5');
  });

  it('states targets not met as a fact', () => {
    expect(runStatus(run('complete', result({ status: 'targets-not-met' }))).label).toBe('Complete · entered targets not met');
    expect(runStatus(run('complete', result())).tone).toBe('ok');
    const items = [
      { item: 'A', produced: 0, consumed: 0, extracted: 0, manualAvailable: 0, manualUsed: 0, delivered: 10, target: 10, shortfall: 0, surplus: 0 },
      { item: 'B', produced: 0, consumed: 0, extracted: 0, manualAvailable: 0, manualUsed: 0, delivered: 5, target: 10, shortfall: 5, surplus: 0 },
      { item: 'C', produced: 0, consumed: 0, extracted: 0, manualAvailable: 0, manualUsed: 0, delivered: 5, shortfall: 0, surplus: 5 },
    ];
    expect(targetsMet(result({ items }))).toEqual({ met: 1, total: 2 });
  });
});

describe('sensitivity rows', () => {
  const base: SensitivityEntry = { kind: 'corridor', id: 'c1', limit: 'budget', capacity: 540, used: 486, binding: false, levels: [], unchangedRange: { from: 486, to: 600 } };

  it('a slack row states the range where the allocation is unchanged', () => {
    const rows = sensitivityRows(base, 'm³/min');
    expect(rows[0]).toEqual({ label: 'Budget used', value: '486 / 540 m³/min' });
    expect(rows[1]).toEqual({ label: 'Allocation unchanged for capacities', value: '486 – 600' });
  });

  it('a binding row gives shadow prices only, with no lower bound', () => {
    const rows = sensitivityRows({ ...base, binding: true, used: 540, unchangedRange: null, levels: [{ level: 'targets', unit: 'items/min', shadowPrice: -0.67 }] }, 'm³/min');
    expect(rows).toHaveLength(2);
    expect(rows[1]!.label).toBe('Binding · targets');
    expect(rows[1]!.value).toBe('−0.67 items/min per m³');
    expect(rows.map((r) => r.label).join(' ')).not.toMatch(/unchanged/i);
  });
});

describe('Atlas overlay', () => {
  const network: Network = parseNetwork({
    sites: [
      { id: 's1', name: 'North Pit', position: [0, 0, 0], claimRadiusM: 100 },
      { id: 's2', name: 'Foundry', position: [50_000, 0, 0], claimRadiusM: 100 },
      { id: 's3', name: 'Unplaced' },
    ],
    corridors: [
      { id: 'c1', name: 'North Trunk', from: 's1', to: 's2', medium: 'belt', budgetPerMin: 360, waypoints: [[25_000, 10_000]] },
      { id: 'c2', from: 's1', to: 's3', medium: 'pipe' },
    ],
  });
  const world = {
    nodes: [
      { id: 'n1', kind: 'resource-node', position: [5_000, 0, -9_000], resource: 'Desc_OreIron_C' },
      { id: 'n2', kind: 'resource-node', position: [900_000, 0, 30_000], resource: 'Desc_Coal_C' },
    ],
  } as never;
  const names = new Map([['Desc_OreIron_C', 'Iron Ore'], ['Desc_IronIngot_C', 'Iron Ingot']]);

  it('routes corridors through their bends and skips corridors with an unplaced end', () => {
    const o = buildOverlay({ network, world, view: null, result: null, names });
    expect(o.sites.map((s) => s.id)).toEqual(['s1', 's2']);
    expect(o.corridors).toHaveLength(1);
    expect(o.corridors[0]!.points).toEqual([[0, 0], [25_000, 10_000], [50_000, 0]]);
    expect(o.corridors[0]!.state).toBe('na');
    expect(o.corridors[0]!.label).toContain('budget 360');
  });

  it('marks a corridor over budget from the allocation flows', () => {
    const r = result({ network: { sites: [], circuits: [], nodes: [], goals: [], corridors: [{ id: 'c1', flows: [{ item: 'Desc_IronIngot_C', ratePerMin: 400, direction: 'forward' }], totalPerMin: 400, budgetPerMin: 360, capPerMin: 480 }] } });
    expect(corridorFlows(r).get('c1')!.totalPerMin).toBe(400);
    const o = buildOverlay({ network, world, view: null, result: r, names });
    expect(o.corridors[0]!.state).toBe('over');
    expect(o.corridors[0]!.label).toBe('North Trunk · Iron Ingot 400 / 360');
    expect(corridorFlows(result())).toEqual(new Map());
  });

  it('without the Engine view, flags contention from claims and radii, and elevation from Z', () => {
    const contested = { ...network, claims: [{ node: 'n1', site: 's2' }] };
    const o = buildOverlay({ network: contested, world, view: null, result: null, names });
    expect(o.contended.map((c) => c.nodeId)).toEqual(['n1']);
    expect(o.contended[0]!.label).toBe('CONTENDED · Iron Ore · 2 sites');
    expect(o.flags).toEqual([
      { nodeId: 'n1', x: 5_000, y: 0, kind: 'underground' },
      { nodeId: 'n2', x: 900_000, y: 0, kind: 'high' },
    ]);
    expect(elevationOf(null, emptyNetwork().elevation)).toBeNull();
    expect(elevationOf(0, emptyNetwork().elevation)).toBeNull();
  });

  it('prefers the Engine network view for contention and flags', () => {
    const view = {
      phase: 'p1', sites: [], corridors: [], circuits: [], findings: [],
      nodes: [{ id: 'n2', resource: 'Desc_Coal_C', candidates: ['s1', 's2'], contended: true, excluded: false, elevation: { flag: null, zM: 300, tier: 'OBS' as const } }],
    };
    const o = buildOverlay({ network, world, view, result: null, names });
    expect(o.contended.map((c) => c.nodeId)).toEqual(['n2']);
    expect(o.flags).toEqual([]);
  });
});

describe('Options tradeoff rows', () => {
  const a = result({ buildingCount: 42, power: { linearMW: 1, actualMW: 326 } });
  const b = result({ buildingCount: 46, power: { linearMW: 1, actualMW: 308 } });

  it('keep a fixed order whatever the values, so the layout never ranks', () => {
    const ab = tradeoffRows(a, b, []).map((r) => r.metric);
    const ba = tradeoffRows(b, a, []).map((r) => r.metric);
    expect(ab).toEqual(ba);
    expect(ab.slice(0, 3)).toEqual(['Entered targets met', 'Whole buildings', 'Power draw']);
  });

  it('show a missing side as null, and carry no ranking words', () => {
    const rows = tradeoffRows(a, null, []);
    expect(rows.every((r) => r.b === null)).toBe(true);
    const text = JSON.stringify(tradeoffRows(a, b, []));
    expect(text).not.toMatch(/\b(better|worse|best|winner|recommend|prefer)/i);
  });
});
