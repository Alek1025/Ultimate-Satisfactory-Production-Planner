/** Check plan and the Atlas view: caps, detents, lengths, contention, elevation flags, circuits; no LP. */
import { describe, expect, it } from 'vitest';
import { checkPlan, describeNetwork, elevationFlag, type CheckInput } from '../../src/planning/browser';
import { planningProblem, site, toyWorldDefault } from './support';

const goal = { goals: [{ id: 'g1', item: 'Plate', site: 'works', cells: { p1: { rate: 40 } } }] };
const input = (network: unknown, over: Partial<CheckInput> = {}): CheckInput => ({ charter: goal, network, world: toyWorldDefault(), problem: planningProblem(), ...over });
const codes = (i: CheckInput) => checkPlan(i).map((f) => `${f.severity}:${f.code}`);

const sites = [site('mine', [0, 0], { claimRadiusM: 50 }), site('works', [1000, 0], { claimRadiusM: 600 })];

describe('corridors', () => {
  it('resolves hardware cap, detents and length through waypoints', () => {
    const view = describeNetwork(input({
      sites, corridors: [{ id: 't', from: 'mine', to: 'works', medium: 'belt', lines: 2, budgetPerMin: 200, waypoints: [[0, 50000]] }],
    }));
    const t = view.corridors[0]!;
    expect(t.transport).toEqual({ id: 'Belt', ratePerMin: 120 });
    expect(t.capPerMin).toBe(240);
    expect(t.detents).toEqual([
      { transport: 'Belt1', lines: 1, ratePerMin: 60 },
      { transport: 'Belt1', lines: 2, ratePerMin: 120 },
      { transport: 'Belt', lines: 2, ratePerMin: 240 },
    ]);
    // (0,0) -> (0,500 m) -> (1000 m, 0)
    expect(t.lengthM).toBeCloseTo(500 + Math.hypot(1000, 500), 6);
    expect(t).toMatchObject({ lengthTier: 'DER', overCap: false });
  });

  it('flags a budget above the hardware cap as bad, and a missing position as N/A length', () => {
    const i = input({
      sites: [...sites, site('far', null)],
      corridors: [
        { id: 't', from: 'mine', to: 'works', medium: 'belt', transport: 'Belt1', budgetPerMin: 90 },
        { id: 'u', from: 'works', to: 'far', medium: 'pipe' },
      ],
    });
    const f = checkPlan(i);
    expect(f[0]).toMatchObject({ code: 'corridor-over-cap', severity: 'bad', refs: [{ kind: 'corridor', id: 't' }] });
    expect(f.find((x) => x.code === 'corridor-length-na')).toMatchObject({ tier: 'N/A', refs: [{ kind: 'corridor', id: 'u' }] });
    const view = describeNetwork(i);
    expect(view.corridors.find((c) => c.id === 't')).toMatchObject({ overCap: true, capPerMin: 60 });
    expect(view.corridors.find((c) => c.id === 'u')).toMatchObject({ lengthM: null, lengthTier: 'N/A', capPerMin: 300 });
  });

  it('reports items a corridor medium cannot carry, unknown endpoints and self loops', () => {
    expect(codes(input({ sites, corridors: [{ id: 't', from: 'mine', to: 'works', medium: 'belt', items: ['Water'] }] }))).toContain('warn:corridor-medium-item');
    expect(codes(input({ sites, corridors: [{ id: 't', from: 'mine', to: 'nowhere', medium: 'belt' }] }))).toContain('bad:unknown-ref');
    expect(codes(input({ sites, corridors: [{ id: 't', from: 'mine', to: 'mine', medium: 'belt' }] }))).toContain('bad:corridor-self');
  });
});

describe('nodes', () => {
  it('marks nodes claimable by more than one site as contended', () => {
    const view = describeNetwork(input({ sites: [site('mine', [0, 0], { claimRadiusM: 50 }), site('works', [1000, 0], { claimRadiusM: 2000 })] }));
    expect(view.nodes.filter((n) => n.contended).map((n) => n.id).sort()).toEqual(['c1', 'p1', 'p2']);
    expect(view.nodes.find((n) => n.id === 'p1')!.candidates).toEqual(['mine', 'works']);
    expect(checkPlan(input({ sites: [site('mine', [0, 0], { claimRadiusM: 50 }), site('works', [1000, 0], { claimRadiusM: 2000 })] }))
      .filter((f) => f.code === 'node-contended')).toHaveLength(3);
  });

  it('flags underground and very high nodes from their own Z, with adjustable thresholds', () => {
    const view = describeNetwork(input({ sites }));
    const flag = (id: string) => view.nodes.find((n) => n.id === id)?.elevation;
    expect(flag('p2')).toEqual({ flag: 'underground', zM: -80, tier: 'DER' });
    expect(flag('n2')).toEqual({ flag: 'high', zM: 300, tier: 'DER' });
    expect(flag('n1')).toEqual({ flag: null, zM: 0, tier: 'DER' });
    const custom = describeNetwork(input({ sites, elevation: { undergroundBelowM: -100, highAboveM: 400 } }));
    expect(custom.nodes.find((n) => n.id === 'p2')!.elevation.flag).toBeNull();
    expect(elevationFlag(null, { undergroundBelowM: -50, highAboveM: 200 })).toEqual({ flag: null, zM: null, tier: 'N/A' });
    expect(checkPlan(input({ sites: [site('mine', [0, 0], { claimRadiusM: 50 })] })).find((f) => f.code === 'node-elevation')).toMatchObject({ refs: [{ kind: 'node', id: 'p2' }], tier: 'DER' });
  });

  it('reports claims on unknown nodes and nodes with no position', () => {
    const i = input({ sites, claims: [{ node: 'ghost', site: 'mine' }, { node: 'c2', site: 'mine' }] });
    expect(codes(i)).toEqual(expect.arrayContaining(['warn:unknown-node', 'info:node-elevation-na']));
  });

  it('a claim pin gives the node to one site; an exclusion removes it', () => {
    const wide = { sites: [site('mine', [0, 0], { claimRadiusM: 5000 }), site('works', [1000, 0], { claimRadiusM: 5000 })] };
    const charter = { ...goal, pins: [{ id: 'k', kind: 'claim', node: 'p1', site: 'works' }], exclusions: [{ id: 'x', kind: 'node', target: 'n1' }] };
    const view = describeNetwork(input(wide, { charter }));
    expect(view.nodes.find((n) => n.id === 'p1')).toMatchObject({ candidates: ['works'], contended: false });
    expect(view.nodes.find((n) => n.id === 'n1')).toMatchObject({ candidates: [], excluded: true });
  });
});

describe('circuits', () => {
  it('reports a circuit with no supply, shared sites and generators the save has not unlocked', () => {
    expect(codes(input({ sites, circuits: [{ id: 'c', sites: ['works'] }] }))).toContain('warn:circuit-no-supply');
    expect(codes(input({ sites, circuits: [{ id: 'a', sites: ['works'], externalMW: 5 }, { id: 'b', sites: ['works'], externalMW: 5 }] }))).toContain('bad:circuit-site-shared');
    expect(codes(input({ sites, circuits: [{ id: 'c', sites: ['works'], generators: [{ site: 'works', generator: 'Reactor' }] }] }))).toContain('warn:circuit-generator-locked');
    expect(codes(input({ sites, circuits: [{ id: 'c', sites: ['works'], generators: [{ site: 'works', generator: 'Burner', fuel: 'Ore' }] }] }))).toContain('warn:circuit-fuel-unknown');
  });

  it('describes rated power and fuel-bound circuits', () => {
    const view = describeNetwork(input({ sites, circuits: [{ id: 'c', sites: ['works'], generators: [{ site: 'works', generator: 'Burner', maxCount: 4 }], externalMW: 10 }] }));
    expect(view.circuits).toEqual([{
      id: 'c', sites: ['works'], generators: [{ site: 'works', generator: 'Burner', fuel: null, maxCount: 4, pinnedCount: 0 }],
      ratedMW: 120, externalMW: 10, fuelBound: true,
    }]);
    expect(view.sites.find((s) => s.id === 'works')!.circuit).toBe('c');
  });
});

describe('robustness', () => {
  it('turns invalid documents into findings instead of throwing', () => {
    expect(checkPlan(input({ sites: 'nope' }))).toEqual([expect.objectContaining({ code: 'doc-invalid', severity: 'bad' })]);
    expect(describeNetwork(input({ sites: 'nope' }))).toMatchObject({ phase: null, corridors: [] });
  });

  it('checks without a Docs file and save, and says what is N/A', () => {
    const f = checkPlan(input({ sites, corridors: [{ id: 't', from: 'mine', to: 'works', medium: 'belt', budgetPerMin: 9999 }] }, { problem: null }));
    expect(f.map((x) => x.code)).toContain('no-problem');
    expect(f.map((x) => x.code)).not.toContain('corridor-over-cap');
    expect(describeNetwork(input({ sites, corridors: [{ id: 't', from: 'mine', to: 'works', medium: 'belt' }] }, { problem: null })).corridors[0]).toMatchObject({ capPerMin: null, detents: [] });
  });

  it('every finding message states facts without recommending', () => {
    const messy = input({
      sites: [...sites, site('far', null), site('mine', [5, 5])],
      corridors: [
        { id: 't', from: 'mine', to: 'works', medium: 'belt', transport: 'Belt1', budgetPerMin: 90, items: ['Water', 'Nope'] },
        { id: 'u', from: 'works', to: 'far', medium: 'pipe', transport: 'PipeMk9' },
        { id: 'v', from: 'works', to: 'works', medium: 'belt' },
      ],
      claims: [{ node: 'ghost', site: 'mine' }, { node: 'c2', site: 'nowhere' }],
      circuits: [{ id: 'a', sites: ['works', 'ghost'] }, { id: 'b', sites: ['works'], generators: [{ site: 'works', generator: 'Reactor' }] }],
    }, { charter: { phases: [{ id: 'p1' }], goals: [{ id: 'g', item: 'Plate', cells: { p9: { rate: 1 } } }], pins: [{ id: 'r', kind: 'recipe', recipe: 'Nope', sites: ['x'] }] } });
    const f = checkPlan(messy);
    expect(f.length).toBeGreaterThan(8);
    for (const x of f) expect(x.message).not.toMatch(/\b(should|recommend\w*|best|upgrade|consider|try)\b/i);
  });
});
