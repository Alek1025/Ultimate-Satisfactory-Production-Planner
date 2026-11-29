/** Receipts: Provisional reasons, whole-building recheck, and Options that never rank. */
import { describe, expect, it } from 'vitest';
import { compareOptions, compilePlan, summarizeAllocation, type AllocationReceipt, type CompiledPlan } from '../../src/planning';
import { createInProcessSolverPort, runSolve, type SolveFinal } from '../../src/solver';
import { backend } from '../solver/helpers';
import { context, planningProblem, site, toyWorldDefault } from './support';

const port = createInProcessSolverPort(backend);
const network = (budget: number) => ({
  sites: [site('mine', [0, 0], { claimRadiusM: 50 }), site('works', [1000, 0])],
  corridors: [{ id: 'trunk', from: 'mine', to: 'works', medium: 'belt', budgetPerMin: budget }],
});
const charter = { goals: [{ id: 'g1', item: 'Plate', site: 'works', cells: { p1: { rate: 40 } } }] };

function compile(budget: number): CompiledPlan {
  const out = compilePlan({ charter, network: network(budget), world: toyWorldDefault(), problem: planningProblem(), context: context() });
  if (!out.ok) throw new Error('compile failed');
  return out.plan;
}
async function receipt(budget: number): Promise<AllocationReceipt> {
  const plan = compile(budget);
  const t = await runSolve(port, plan.spec);
  return summarizeAllocation(plan, t as SolveFinal);
}

describe('summarizeAllocation', () => {
  it('passes the whole-building recheck and names each check', async () => {
    const r = await receipt(100);
    expect(r.wholeBuilding.state).toBe('passed');
    expect(r.wholeBuilding.checks.map((c) => c.name)).toEqual(['Entered targets', 'Nodes', 'Belt and pipe ports', 'Corridors', 'Circuits', 'Somersloop and Power Shard budgets']);
    expect(r.goals).toEqual({ met: 1, total: 1, rows: [{ id: 'g1', item: 'Plate', site: 'works', target: 40, delivered: expect.closeTo(40, 6), shortfall: 0 }] });
    // Nothing here rests on N/A facts (c2, which has no position, is not claimed).
    expect(r.standing).toBe('checked');
    expect(r.provisional).toEqual([]);
    expect(r.metrics.totalCorridorLoad).toBeCloseTo(40, 6);
  });

  it('fails the recheck when whole buildings break a limit', async () => {
    const plan = compile(100);
    const t = (await runSolve(port, plan.spec)) as SolveFinal;
    const broken = structuredClone(t);
    broken.result!.network!.corridors[0]!.totalPerMin = 101;
    const r = summarizeAllocation(plan, broken);
    expect(r.wholeBuilding.state).toBe('failed');
    expect(r.wholeBuilding.checks.find((c) => c.name === 'Corridors')).toMatchObject({ ok: false });
    expect(r.standing).toBe('provisional');
  });

  it('a partial solve with no finished stage is Provisional with no status', () => {
    const r = summarizeAllocation(compile(100), { outcome: 'partial', stage: { done: 0, total: 5 }, result: null });
    expect(r).toMatchObject({ status: null, standing: 'provisional', outcome: 'partial', goals: { met: 0, total: 1 } });
    expect(r.provisional).toContain('Partial · stage 0 of 5.');
    expect(JSON.parse(JSON.stringify(r))).toEqual(r);
  });
});

describe('compareOptions', () => {
  it('lists facts side by side with no ranking', async () => {
    const a = await receipt(100);
    const b = await receipt(30);
    const t = compareOptions(a, b, { a: 'main@r1', b: 'fork@r2' });
    expect(Object.keys(t).sort()).toEqual(['a', 'b', 'note', 'rows', 'sameTargets', 'schema']);
    expect(t.note).toBe('No ranking; your objective order decides');
    expect(t.sameTargets).toBe(true);
    for (const row of t.rows) {
      expect(Object.keys(row).sort()).toEqual(['a', 'b', 'delta', 'metric', 'unit']);
      expect(row.delta).toBeCloseTo(row.b - row.a, 9);
    }
    expect(t.rows.find((r) => r.metric === 'Entered targets met')).toMatchObject({ a: 1, b: 0 });
    const text = JSON.stringify(t);
    expect(text).not.toMatch(/\b(better|worse|best|winner|recommend\w*|should|score|rank(ed|ing)?\b(?!; your))/i);
  });

  it('notices different targets', async () => {
    const a = await receipt(100);
    const b = structuredClone(a);
    b.goals.rows[0]!.target = 41;
    expect(compareOptions(a, b).sameTargets).toBe(false);
  });
});
