/**
 * Network plans through the real solver (HiGHS WASM, in-process port): per-site balances,
 * corridors with budgets and hardware caps, node contention, fuel-bound circuits, the
 * whole-building recheck and sensitivity from duals.
 */
import { describe, expect, it } from 'vitest';
import { compilePlan, summarizeAllocation, type CompiledPlan } from '../../src/planning';
import { createInProcessSolverPort, runSolve, type SolveFinal } from '../../src/solver';
import { backend } from '../solver/helpers';
import { context, planningProblem, site, toyWorldDefault } from './support';

const port = createInProcessSolverPort(backend);

function compile(charter: unknown, network: unknown): CompiledPlan {
  const out = compilePlan({ charter, network, world: toyWorldDefault(), problem: planningProblem(), context: context() });
  if (!out.ok) throw new Error(out.findings.map((f) => f.message).join('\n'));
  return out.plan;
}

async function solve(plan: CompiledPlan): Promise<SolveFinal> {
  const t = await runSolve(port, plan.spec);
  if (t.type !== 'final') throw new Error(`${t.code}: ${t.message}`);
  return t;
}

const plateAtWorks = (rate: number, extra: Record<string, unknown> = {}) => ({
  goals: [{ id: 'g1', item: 'Plate', site: 'works', cells: { p1: { rate } } }],
  ...extra,
});

const twoSites = (over: { corridor?: Record<string, unknown>; mine?: Record<string, unknown>; works?: Record<string, unknown>; circuits?: unknown[] } = {}) => ({
  sites: [site('mine', [0, 0], { claimRadiusM: 50, ...over.mine }), site('works', [1000, 0], { claimRadiusM: 50, ...over.works })],
  corridors: [{ id: 'trunk', from: 'mine', to: 'works', medium: 'belt', budgetPerMin: 100, ...over.corridor }],
  circuits: over.circuits ?? [],
});

/** The mine only extracts (no recipes), so production has to happen at Works. */
const mineOnly = { allowedRecipes: [] };

describe('network plans', () => {
  it('uses a site\'s own node before shipping anything (corridor load 0)', async () => {
    const plan = compile(plateAtWorks(40), twoSites());
    const { result } = await solve(plan);
    expect(result!.status).toBe('optimal');
    const net = result!.network!;
    expect(net.corridors[0]!.totalPerMin).toBeCloseTo(0, 6);
    expect(net.nodes.map((n) => [n.id, n.site])).toEqual([['n1', 'works']]);
    expect(net.goals).toEqual([{ item: 'Plate', site: 'works', target: 40, delivered: expect.closeTo(40, 6), shortfall: 0 }]);
    expect(result!.buildings.every((b) => b.site === 'works')).toBe(true);
  });

  it('ships the lightest load over the corridor when the local node is excluded', async () => {
    const plan = compile(plateAtWorks(40, { exclusions: [{ id: 'x1', kind: 'node', target: 'n1' }] }), twoSites());
    const { result } = await solve(plan);
    expect(result!.status).toBe('optimal');
    const trunk = result!.network!.corridors[0]!;
    // 40 Plate/min is less load than the Ingot or Ore behind it.
    expect(trunk.flows).toEqual([{ item: 'Plate', ratePerMin: expect.closeTo(40, 6), direction: 'forward' }]);
    const works = result!.network!.sites.find((s) => s.id === 'works')!;
    expect(works.imports).toEqual([{ item: 'Plate', ratePerMin: expect.closeTo(40, 6) }]);
    expect(works.buildings).toBe(0);
  });

  it('respects a corridor budget, reports the shortfall and the budget as binding', async () => {
    const plan = compile(plateAtWorks(40, { exclusions: [{ id: 'x1', kind: 'node', target: 'n1' }] }), twoSites({ corridor: { budgetPerMin: 30 } }));
    const final = await solve(plan);
    const r = final.result!;
    expect(r.status).toBe('targets-not-met');
    expect(r.network!.corridors[0]!.totalPerMin).toBeCloseTo(30, 6);
    expect(r.network!.goals[0]!.shortfall).toBeCloseTo(10, 6);
    const targets = r.levels.find((l) => l.kind === 'targets')!;
    expect(targets.binding.map((b) => [b.kind, b.id])).toContainEqual(['corridor-budget', 'trunk']);
    // Diagnosis lists the cheapest relaxations (budgets up to holdings come before your own limits).
    expect(r.infeasibility!.relaxation.length).toBeGreaterThan(0);

    const receipt = summarizeAllocation(plan, final);
    expect(receipt.goals).toMatchObject({ met: 0, total: 1 });
    const budget = receipt.sensitivity.find((s) => s.kind === 'corridor' && s.limit === 'budget')!;
    expect(budget).toMatchObject({ id: 'trunk', capacity: 30, binding: true, unchangedRange: null });
    expect(budget.levels[0]).toMatchObject({ level: 'targets' });
    expect(budget.levels[0]!.shadowPrice).toBeGreaterThan(0);
  });

  it('caps a corridor at its hardware tier × lines even with a larger budget', async () => {
    const plan = compile(plateAtWorks(200, { exclusions: [{ id: 'x1', kind: 'node', target: 'n1' }] }),
      twoSites({ corridor: { budgetPerMin: 1000, transport: 'Belt1', lines: 2 } }));
    expect(plan.spec.request.network!.corridors[0]).toMatchObject({ capPerMin: 120, budgetPerMin: 1000 });
    expect(plan.findings.map((f) => f.code)).toContain('corridor-over-cap');
    const final = await solve(plan);
    expect(final.result!.network!.corridors[0]!.totalPerMin).toBeCloseTo(120, 6);
    const receipt = summarizeAllocation(plan, final);
    expect(receipt.sensitivity.find((s) => s.kind === 'corridor' && s.limit === 'cap')).toMatchObject({ binding: true, capacity: 120 });
    expect(receipt.sensitivity.find((s) => s.kind === 'corridor' && s.limit === 'budget')).toMatchObject({ binding: false, unchangedRange: { from: expect.closeTo(120, 6), to: 120 } });
  });

  it('gives a contended node to exactly one site in the integer pass', async () => {
    const network = twoSites({ works: { claimRadiusM: 5000 } });
    const plan = compile({ ...plateAtWorks(150), options: { integerPass: 'on' } }, network);
    expect(plan.index.nodes.filter((n) => n.candidates.length > 1).map((n) => n.id).sort()).toEqual(['c1', 'p1', 'p2']);
    const final = await solve(plan);
    const r = final.result!;
    expect(r.pass).toBe('integer');
    const sitesPerNode = new Map<string, Set<string>>();
    for (const n of r.network!.nodes) sitesPerNode.set(n.id, (sitesPerNode.get(n.id) ?? new Set()).add(n.site));
    for (const [, s] of sitesPerNode) expect(s.size).toBe(1);
    const receipt = summarizeAllocation(plan, final);
    expect(receipt.wholeBuilding.checks.find((c) => c.name === 'Nodes')!.ok).toBe(true);
  });

  it('feeds a fuel-bound circuit: generator fuel rides the corridor to its site', async () => {
    const circuits = [{ id: 'grid', sites: ['works'], generators: [{ site: 'works', generator: 'Burner' }] }];
    const plan = compile(plateAtWorks(40), twoSites({ circuits, mine: mineOnly }));
    const final = await solve(plan);
    const r = final.result!;
    expect(r.status).toBe('optimal');
    const grid = r.network!.circuits[0]!;
    const works = r.network!.sites.find((s) => s.id === 'works')!;
    expect(works.buildings).toBeGreaterThan(1);
    expect(grid.linearDemandMW).toBeGreaterThan(15);
    // Generation matches the linear draw; whole buildings run slower and draw no more.
    expect(grid.generatedMW).toBeCloseTo(grid.linearDemandMW, 4);
    expect(grid.demandMW).toBeLessThanOrEqual(grid.generatedMW + 1e-6);
    const coal = (grid.generatedMW / 30) * 6;
    expect(grid.generators).toEqual([expect.objectContaining({ site: 'works', generator: 'Burner', fuel: 'Coal', count: 1, fuelPerMin: expect.closeTo(coal, 4) })]);
    // The only coal node with a site is at the mine, so the fuel crosses the trunk. (Ore may too:
    // mining at the off-circuit mine burns no coal, and scarcity ranks above corridor load.)
    expect(r.network!.corridors[0]!.flows).toContainEqual({ item: 'Coal', ratePerMin: expect.closeTo(coal, 4), direction: 'forward' });
    expect(r.network!.nodes).toContainEqual(expect.objectContaining({ id: 'c1', site: 'mine' }));
    expect(r.explanation.some((l) => l.startsWith('  Circuit grid:'))).toBe(true);

    const receipt = summarizeAllocation(plan, final);
    expect(receipt.wholeBuilding.state).toBe('passed');
    expect(receipt.wholeBuilding.checks.find((c) => c.name === 'Circuits')!.ok).toBe(true);
    expect(receipt.metrics.generatedMW).toBeCloseTo(grid.generatedMW, 6);
  });

  it('a circuit with no supply leaves its sites without power: targets not met, circuit binding', async () => {
    const circuits = [{ id: 'grid', sites: ['works'], externalMW: 0 }];
    const plan = compile(plateAtWorks(40, { exclusions: [{ id: 'x1', kind: 'corridor', target: 'trunk' }] }), twoSites({ circuits }));
    expect(plan.findings.map((f) => f.code)).toContain('circuit-no-supply');
    const final = await solve(plan);
    const r = final.result!;
    expect(r.status).toBe('targets-not-met');
    expect(r.levels.find((l) => l.kind === 'targets')!.binding.map((b) => b.kind)).toContain('circuit');
    expect(summarizeAllocation(plan, final).sensitivity.find((e) => e.kind === 'circuit')).toMatchObject({ id: 'grid', binding: true });
  });

  it('external supply powers a circuit without generators', async () => {
    const circuits = [{ id: 'grid', sites: ['works'], externalMW: 100 }];
    const final = await solve(compile(plateAtWorks(40), twoSites({ circuits, mine: mineOnly })));
    expect(final.result!.status).toBe('optimal');
    const grid = final.result!.network!.circuits[0]!;
    expect(grid).toMatchObject({ generatedMW: 0, externalMW: 100 });
    expect(grid.linearDemandMW).toBeGreaterThan(15);
    expect(grid.linearDemandMW).toBeLessThanOrEqual(100);
  });

  it('a generator pin places idle generators beyond what the allocation burns', async () => {
    const circuits = [{ id: 'grid', sites: ['works'], generators: [{ site: 'works', generator: 'Burner', fuel: 'Coal' }] }];
    const pins = [{ id: 'g', kind: 'generator', site: 'works', generator: 'Burner', fuel: 'Coal', count: 3 }];
    const plan = compile(plateAtWorks(40, { pins }), twoSites({ circuits, mine: mineOnly }));
    expect(plan.spec.request.network!.circuits[0]!.generators).toEqual([{ site: 'works', generator: 'Burner', fuel: 'Coal', minCount: 3, maxCount: null }]);
    const grid = (await solve(plan)).result!.network!.circuits[0]!;
    expect(grid.generators).toEqual([expect.objectContaining({ count: 3, powerMW: expect.closeTo(grid.linearDemandMW, 4) })]);
    expect(grid.generators[0]!.clockEach).toBeLessThan(1 / 3);
  });

  it('a generator maximum caps the circuit', async () => {
    const circuits = [{ id: 'grid', sites: ['works'], generators: [{ site: 'works', generator: 'Burner', maxCount: 0 }] }];
    const r = (await solve(compile(plateAtWorks(40), twoSites({ circuits, mine: mineOnly })))).result!;
    expect(r.status).toBe('targets-not-met');
    expect(r.levels.find((l) => l.kind === 'targets')!.binding.map((b) => b.kind)).toContain('circuit');
  });

  it('a recipe pin keeps the recipe at its sites only', async () => {
    const pins = [{ id: 'r1', kind: 'recipe', recipe: 'Plate', sites: ['mine'] }, { id: 'r2', kind: 'recipe', recipe: 'WetPlate', sites: ['mine'] }];
    const plan = compile(plateAtWorks(40, { pins }), twoSites());
    expect(plan.spec.request.network!.sites.find((s) => s.id === 'works')!.deniedRecipes).toEqual(['Plate', 'WetPlate']);
    const r = (await solve(plan)).result!;
    expect(r.buildings.filter((b) => b.recipe === 'Plate' || b.recipe === 'WetPlate').every((b) => b.site === 'mine')).toBe(true);
    expect(r.network!.corridors[0]!.flows.map((f) => f.item)).toEqual(['Plate']);
  });

  it('a bidirectional corridor carries items both ways', async () => {
    const goals = [
      { id: 'g1', item: 'Plate', site: 'works', cells: { p1: { rate: 20 } } },
      { id: 'g2', item: 'Ingot', site: 'mine', cells: { p1: { rate: 10 } } },
    ];
    const network = twoSites({ corridor: { bidirectional: true }, mine: { claimRadiusM: null }, works: { claimRadiusM: null } });
    // Ore only at Works (n1), recipes only at Mine.
    const plan = compile({ goals, pins: [{ id: 'c', kind: 'claim', node: 'n1', site: 'works' }] }, { ...network, sites: [{ ...network.sites[0], allowedRecipes: null }, { ...network.sites[1], allowedRecipes: [] }] });
    const r = (await solve(plan)).result!;
    expect(r.status).toBe('optimal');
    const dirs = new Set(r.network!.corridors[0]!.flows.map((f) => `${f.item}:${f.direction}`));
    expect(dirs.has('Ore:reverse')).toBe(true);
    expect(dirs.has('Plate:forward')).toBe(true);
  });

  it('an aggregate plan (no sites) solves like M0', async () => {
    const plan = compile({ goals: [{ id: 'g1', item: 'Plate', cells: { p1: { rate: 40 } } }] }, {});
    expect(plan.index.mode).toBe('aggregate');
    expect(plan.spec.request.network).toBeUndefined();
    const final = await solve(plan);
    expect(final.result!.status).toBe('optimal');
    expect(final.result!.network).toBeUndefined();
    expect(final.result!.items.find((i) => i.item === 'Plate')).toMatchObject({ target: 40, delivered: expect.closeTo(40, 6) });
    expect(summarizeAllocation(plan, final)).toMatchObject({ standing: 'checked', goals: { met: 1, total: 1 }, wholeBuilding: { state: 'passed' } });
  });
});
