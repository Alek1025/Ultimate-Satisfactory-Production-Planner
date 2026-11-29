/** Compiler: goals required, canonical fingerprint, dispatch isolation, phases, plain JSON. */
import { describe, expect, it } from 'vitest';
import { captureDispatch } from '../../src/dispatch';
import { compilePlan, parseCharter, parseNetwork, planContentHash, PlanDocError, emptyCharter, emptyNetwork, type CompileInput } from '../../src/planning';
import { context, planningProblem, site, toyWorldDefault } from './support';

const network = () => ({
  sites: [site('mine', [0, 0], { claimRadiusM: 50 }), site('works', [1000, 0], { claimRadiusM: 50 })],
  corridors: [
    { id: 'trunk', from: 'mine', to: 'works', medium: 'belt', budgetPerMin: 100 },
    { id: 'spur', from: 'works', to: 'mine', medium: 'belt', budgetPerMin: 50 },
  ],
  claims: [{ node: 'c2', site: 'works' }, { node: 'n2', site: 'works' }],
});
const charter = () => ({
  phases: [{ id: 'p1', name: 'Survey' }, { id: 'p2', name: 'Expansion' }],
  goals: [
    { id: 'g1', item: 'Plate', site: 'works', cells: { p1: { rate: 40 }, p2: { rate: 80 } } },
    { id: 'g2', item: 'Ingot', site: 'mine', cells: { p2: { maximize: true } } },
  ],
});
const input = (over: Partial<CompileInput> = {}): CompileInput => ({
  charter: charter(), network: network(), world: toyWorldDefault(), problem: planningProblem(), context: context(), ...over,
});
const ok = (i: CompileInput) => {
  const out = compilePlan(i);
  if (!out.ok) throw new Error(out.findings.map((f) => f.message).join('\n'));
  return out.plan;
};

describe('documents', () => {
  it('parse {} to the empty documents', () => {
    expect(emptyCharter()).toMatchObject({ version: 1, phases: [{ id: 'p1', name: 'Phase 1' }], goals: [], activePhase: null });
    expect(emptyNetwork()).toMatchObject({ version: 1, sites: [], corridors: [], elevation: { undergroundBelowM: -50, highAboveM: 200 } });
    expect(parseCharter(JSON.parse(JSON.stringify(emptyCharter())))).toEqual(emptyCharter());
  });

  it('reject unknown fields and ids with | or @', () => {
    expect(() => parseCharter({ goals: [], bogus: 1 })).toThrow(PlanDocError);
    expect(() => parseNetwork({ sites: [{ id: 'a|b' }] })).toThrow(/may not contain/);
    expect(() => parseNetwork({ corridors: [{ id: 'c', from: 'a', to: 'b', medium: 'rail' }] })).toThrow(PlanDocError);
  });
});

describe('compilePlan', () => {
  it('refuses a phase without entered goals: Draft allocation needs player targets', () => {
    const out = compilePlan(input({ charter: { goals: [{ id: 'g', item: 'Plate', cells: { p1: { rate: 0 } } }] } }));
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.findings.map((f) => f.code)).toContain('no-goals');
    expect(compilePlan(input({ charter: {} })).ok).toBe(false);
  });

  it('a maximize cell counts as an entered goal', () => {
    const plan = ok(input({ phase: 'p2', charter: { ...charter(), goals: [charter().goals[1]] } }));
    expect(plan.spec.request.maximize).toEqual([{ item: 'Ingot', site: 'mine' }]);
    expect(plan.spec.request.targets).toEqual([]);
  });

  it('solves the active phase by default, any phase on request', () => {
    expect(ok(input()).spec.request.targets).toEqual([{ item: 'Plate', ratePerMin: 40, site: 'works' }]);
    expect(ok(input({ charter: { ...charter(), activePhase: 'p2' } })).index.phase).toEqual({ id: 'p2', name: 'Expansion', index: 1, count: 2 });
    const p2 = ok(input({ phase: 'p2' }));
    expect(p2.spec.request.targets).toEqual([{ item: 'Plate', ratePerMin: 80, site: 'works' }]);
    expect(p2.index.goals.map((g) => [g.id, g.kind])).toEqual([['g1', 'rate'], ['g2', 'maximize']]);
    const bad = compilePlan(input({ phase: 'p9' }));
    expect(bad.ok === false && bad.findings[0]!.code).toBe('phase-unknown');
  });

  it('applies phase-scoped exclusions and pins only in their phase', () => {
    const c = { ...charter(), exclusions: [{ id: 'x', phase: 'p2', kind: 'corridor', target: 'spur' }], pins: [{ id: 'k', phase: 'p1', kind: 'claim', node: 'n2', site: 'mine' }] };
    const p1 = ok(input({ charter: c }));
    const p2 = ok(input({ charter: c, phase: 'p2' }));
    expect(p1.spec.request.network!.corridors.map((x) => x.id)).toEqual(['spur', 'trunk']);
    expect(p2.spec.request.network!.corridors.map((x) => x.id)).toEqual(['trunk']);
    expect(p1.spec.request.network!.nodes.find((n) => n.id === 'n2')!.sites).toEqual(['mine']);
    expect(p2.spec.request.network!.nodes.find((n) => n.id === 'n2')!.sites).toEqual(['works']);
  });

  it('excluded nodes leave the network; nodes with N/A resource or purity are left out', () => {
    const world = toyWorldDefault();
    world.nodes.find((n) => n.id === 'n2')!.purity = null;
    const plan = ok(input({ world, charter: { ...charter(), exclusions: [{ id: 'x', kind: 'node', target: 'p1' }] } }));
    const ids = plan.spec.request.network!.nodes.map((n) => n.id);
    expect(ids).not.toContain('p1');
    expect(ids).not.toContain('n2');
    expect(plan.findings.map((f) => f.code)).toContain('node-field-na');
  });

  it('blocks on unknown sites, mixed goal scopes and duplicate ids', () => {
    const codes = (i: CompileInput) => { const o = compilePlan(i); return o.ok ? [] : o.findings.filter((f) => f.severity === 'bad').map((f) => f.code); };
    expect(codes(input({ charter: { goals: [{ id: 'g', item: 'Plate', site: 'nowhere', cells: { p1: { rate: 1 } } }] } }))).toContain('unknown-ref');
    expect(codes(input({ charter: { goals: [{ id: 'a', item: 'Plate', site: 'works', cells: { p1: { rate: 1 } } }, { id: 'b', item: 'Plate', cells: { p1: { rate: 1 } } }] } }))).toContain('goal-scope-mixed');
    expect(codes(input({ network: { ...network(), sites: [site('mine', [0, 0]), site('mine', [1, 1])] } }))).toContain('duplicate-id');
    expect(codes(input({ charter: { goals: [{ id: 'g', item: 'Nope', site: 'works', cells: { p1: { rate: 1 } } }] } }))).toContain('unknown-item');
  });

  it('gives the same fingerprint for reordered equivalent documents', () => {
    const a = ok(input());
    const n = network();
    const c = charter();
    const b = ok(input({
      network: { ...n, sites: [...n.sites].reverse(), corridors: [...n.corridors].reverse(), claims: [...n.claims].reverse() },
      charter: { ...c, goals: [...c.goals].reverse() },
    }));
    expect(b.fingerprint).toBe(a.fingerprint);
    expect(b.spec).toEqual(a.spec);
  });

  it('changes the fingerprint when any input changes', () => {
    const base = ok(input()).fingerprint;
    const n = network();
    n.corridors[0]!.budgetPerMin = 99;
    expect(ok(input({ network: n })).fingerprint).not.toBe(base);
    expect(ok(input({ phase: 'p2' })).fingerprint).not.toBe(base);
    expect(ok(input({ context: context({ worldSnapshot: 'snap-2' }) })).fingerprint).not.toBe(base);
    expect(ok(input({ context: context({ planRevision: 'rev-2' }) })).fingerprint).not.toBe(base);
    expect(ok(input({ context: context({ docsModel: 'other' }) })).fingerprint).not.toBe(base);
  });

  it('takes the fingerprint at dispatch: later edits to the documents never reach the plan', () => {
    const c = charter();
    const n = network();
    const plan = ok(input({ charter: c, network: n }));
    const snapshot = JSON.stringify(plan);
    c.goals[0]!.cells.p1!.rate = 999;
    n.corridors[0]!.budgetPerMin = 1;
    n.sites.pop();
    expect(JSON.stringify(plan)).toBe(snapshot);
    expect(captureDispatch(plan.dispatch).fingerprint).toBe(plan.fingerprint);
    expect(plan.dispatch.solverVersion).toMatch(/^ussp-solver .+\/highs-/);
  });

  it('is plain JSON (survives structured clone and JSON round trips unchanged)', () => {
    const plan = ok(input());
    expect(JSON.parse(JSON.stringify(plan))).toEqual(plan);
    expect(structuredClone(plan)).toEqual(plan);
  });

  it('an empty network compiles to the aggregate (M0) request', () => {
    const plan = ok(input({ network: {}, charter: { goals: [{ id: 'g', item: 'Plate', cells: { p1: { rate: 10 } } }], exclusions: [{ id: 'x', kind: 'node', target: 'p1' }] } }));
    expect(plan.index.mode).toBe('aggregate');
    expect(plan.spec.request).toMatchObject({ targets: [{ item: 'Plate', ratePerMin: 10 }], excludedNodes: ['p1'] });
    expect(plan.spec.request.network).toBeUndefined();
  });

  it('lists Provisional reasons for N/A facts', () => {
    const plan = ok(input());
    expect(plan.provisional).toEqual(['Elevation is N/A for 1 claimed node(s) (no position).']);
    const locked = ok(input({ network: { ...network(), corridors: [{ id: 'trunk', from: 'mine', to: 'works', medium: 'belt', transport: 'BeltMk9' }] } }));
    expect(locked.provisional).toContain('Corridor trunk: hardware cap N/A.');
  });
});

describe('planContentHash', () => {
  it('ignores key order and changes with content', () => {
    const a = planContentHash({ charter: { a: 1, b: [1, 2] }, network: {}, worldBase: 's' });
    expect(planContentHash({ charter: { b: [1, 2], a: 1 }, network: {}, worldBase: 's' })).toBe(a);
    expect(planContentHash({ charter: { a: 1, b: [2, 1] }, network: {}, worldBase: 's' })).not.toBe(a);
    expect(planContentHash({ charter: { a: 1, b: [1, 2] }, network: {}, worldBase: null })).not.toBe(a);
  });
});
