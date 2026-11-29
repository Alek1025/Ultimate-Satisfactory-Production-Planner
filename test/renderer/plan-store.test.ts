// The renderer's plan store against a fake `window.ussp` bridge (no Electron).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, type AppEvent, type DispatchReceipt, type PlanView } from '../../src/desktop/contract';
import type { PlanResult } from '../../src/solver/types';
import {
  applySolveEvent, draftAllocation, editCharter, flushWrites, onAllocationEvent, refreshPlan, resetPlan, setNotifier, usePlan, type Run,
} from '../../desktop/src/plan-store';
import { addGoal, setGoalCell } from '../../desktop/src/plan/view';

const FP = 'a'.repeat(64);

function receipt(planHash: string): DispatchReceipt {
  return {
    fingerprint: FP, ref: 'main', baseRevision: 'r1', pendingAtDispatch: 0, planHash, worldBase: 'w1',
    inputs: { docsHash: null, catalogHash: null, saveHash: null }, solverVersion: 'highs', dispatchedAt: '', phase: { id: 'p1', name: 'Phase 1' },
    findings: [], provisional: [],
  } as DispatchReceipt;
}

const plan = (charter: object, hash: string): PlanView => ({ ref: 'main', base: 'r1', pending: 0, worldBase: 'w1', planHash: hash, charter: charter as never, network: {} });

const partial = { schemaVersion: 1, status: 'optimal', provenOptimal: false, buildingCount: 3 } as unknown as PlanResult;

interface Fake { calls: { name: string; req: unknown }[]; handlers: Record<string, (req: any) => unknown> }
let fake: Fake;
const notes: string[] = [];

beforeEach(() => {
  let hash = 0;
  let stored: PlanView = plan({}, 'h0');
  fake = {
    calls: [],
    handlers: {
      'plan:get': () => ({ ok: true, value: stored }),
      'plan:replace': (req) => { stored = plan(req.value, `h${++hash}`); return { ok: true, value: stored }; },
      'plan:describe': () => ({ ok: false, error: { code: 'NO_WORLD', message: 'no world' } }),
      'plan:catalog': () => ({ ok: false, error: { code: 'NO_WORLD', message: 'no world' } }),
      'fork:list': () => ({ ok: true, value: [] }),
      'allocation:lookup': () => ({ ok: false, error: { code: 'NO_TARGETS', message: 'none' } }),
      'allocation:draft': () => ({ ok: true, value: { receipt: receipt(stored.planHash), solveId: 'solve-1', cached: null } }),
    },
  };
  (globalThis as { ussp?: unknown }).ussp = {
    contractVersion: CONTRACT_VERSION,
    invoke: async (name: string, req: unknown) => {
      fake.calls.push({ name, req });
      const h = fake.handlers[name];
      return h ? h(req) : { ok: false, error: { code: 'INTERNAL', message: `no fake for ${name}` } };
    },
    onEvent: () => () => {},
  };
  notes.length = 0;
  setNotifier((m) => notes.push(m));
  resetPlan();
});

afterEach(() => { delete (globalThis as { ussp?: unknown }).ussp; });

type AllocationEvent = Extract<AppEvent, { type: 'allocation' }>;
const allocationEvent = (event: AllocationEvent['event'], stored = false): Extract<AppEvent, { type: 'allocation' }> =>
  ({ type: 'allocation', solveId: 'solve-1', ref: 'main', fingerprint: FP, event, stored, allocation: null });

describe('plan store', () => {
  it('loads and parses the working plan; an empty charter gets the default phase', async () => {
    await refreshPlan();
    const s = usePlan.getState();
    expect(s.plan?.planHash).toBe('h0');
    expect(s.charter.phases.map((p) => p.id)).toEqual(['p1']);
    expect(s.phase).toBe('p1');
    expect(s.docError).toBeNull();
  });

  it('writes whole documents in order and adopts what Main kept', async () => {
    await refreshPlan();
    editCharter((c) => addGoal(c, 'Desc_IronPlate_C', null));
    editCharter((c) => setGoalCell(c, 'g1', 'p1', { rate: 120 }));
    await flushWrites();
    const replaces = fake.calls.filter((c) => c.name === 'plan:replace');
    expect(replaces).toHaveLength(2);
    const opIds = replaces.map((c) => (c.req as { opId: string }).opId);
    expect(new Set(opIds).size).toBe(2);
    expect(usePlan.getState().charter.goals[0]!.cells).toEqual({ p1: { rate: 120 } });
    expect(usePlan.getState().plan?.planHash).toBe('h2');
  });

  it('a refused edit reloads the stored plan instead of keeping the local change', async () => {
    await refreshPlan();
    fake.handlers['plan:replace'] = () => ({ ok: false, error: { code: 'BAD_REQUEST', message: 'invalid charter', detail: { issues: [{ path: 'goals/0/item', message: 'required' }] } } });
    editCharter((c) => addGoal(c, 'Desc_IronPlate_C', null));
    expect(usePlan.getState().charter.goals).toHaveLength(1);
    await flushWrites();
    await new Promise((r) => setTimeout(r, 0));
    expect(usePlan.getState().charter.goals).toHaveLength(0);
    expect(notes.some((n) => n.includes('Edit not kept') && n.includes('goals/0/item'))).toBe(true);
  });

  it('edits during a solve leave the dispatched fingerprint unchanged', async () => {
    await refreshPlan();
    editCharter((c) => setGoalCell(addGoal(c, 'Desc_IronPlate_C', null), 'g1', 'p1', { rate: 60 }));
    await draftAllocation();
    const dispatched = usePlan.getState().run!;
    expect(dispatched.state).toBe('running');
    expect(dispatched.receipt.fingerprint).toBe(FP);
    expect(dispatched.receipt.planHash).toBe('h1');

    editCharter((c) => setGoalCell(c, 'g1', 'p1', { rate: 90 }));
    await flushWrites();
    onAllocationEvent(allocationEvent({ type: 'stage', index: 1, total: 3, pass: 'lp', level: null, result: partial } as never));
    onAllocationEvent(allocationEvent({ type: 'final', outcome: 'complete', stage: { done: 3, total: 3 }, result: partial } as never, true));
    const run = usePlan.getState().run!;
    expect(run.state).toBe('complete');
    expect(run.stored).toBe(true);
    expect(run.receipt.fingerprint).toBe(FP);
    expect(run.receipt.planHash).toBe('h1');
    expect(usePlan.getState().plan?.planHash).toBe('h2');
  });

  it('reports missing targets as a fact and starts nothing', async () => {
    fake.handlers['allocation:draft'] = () => ({ ok: false, error: { code: 'NO_TARGETS', message: 'Draft allocation requires player-entered targets' } });
    await refreshPlan();
    await draftAllocation();
    expect(usePlan.getState().run).toBeNull();
    expect(notes.some((n) => n.includes('needs at least one target you entered'))).toBe(true);
  });

  it('ignores events from other solves', async () => {
    await refreshPlan();
    editCharter((c) => setGoalCell(addGoal(c, 'X', null), 'g1', 'p1', { rate: 1 }));
    await draftAllocation();
    onAllocationEvent({ ...allocationEvent({ type: 'final', outcome: 'complete', stage: { done: 1, total: 1 }, result: partial } as never), solveId: 'other' });
    expect(usePlan.getState().run!.state).toBe('running');
  });
});

describe('solve event reducer', () => {
  const base: Run = { solveId: 's', receipt: receipt('h'), state: 'running', stage: { done: 0, total: 0 }, latest: null, terminal: null, stored: false, cached: false, allocation: null };

  it('streams stages, keeps the last plan on a partial stop, and never stores a failure', () => {
    let r = applySolveEvent(base, { type: 'stage', index: 2, total: 4, pass: 'lp', level: null, result: partial } as never, false);
    expect(r.stage).toEqual({ done: 2, total: 4 });
    expect(r.latest).toBe(partial);
    const cancelled = applySolveEvent(r, { type: 'final', outcome: 'partial', reason: 'cancelled', stage: { done: 2, total: 4 }, result: null }, false);
    expect(cancelled.state).toBe('cancelled');
    expect(cancelled.latest).toBe(partial);
    const timeout = applySolveEvent(r, { type: 'final', outcome: 'partial', reason: 'timeout', stage: { done: 2, total: 4 }, result: null }, false);
    expect(timeout.state).toBe('partial');
    r = applySolveEvent(r, { type: 'engine-error', code: 'CRASHED', message: 'exit 1', stage: { done: 2, total: 4 } } as never, true);
    expect(r.state).toBe('engine-error');
    expect(r.stored).toBe(false);
  });
});
