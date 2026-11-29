// Main <-> Engine <-> solver transport: EngineClient + SolverBroker (Main), service + brokered
// spawn + process solver port (Engine), relay + HiGHS thread (solver process).
import type { ChildProcess } from 'node:child_process';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { EngineCallError, EngineClient } from '../../src/desktop/host/engine-client';
import { toEngineFailure } from '../../src/desktop/engine/service';
import type { SolveEvent, SolveSpec } from '../../src/solver/port';
import { WorldImportError } from '../../src/world';
import { request, toyProblem } from '../solver/helpers';
import { FakePort, inProcessEngine, relaySolverFork, waitFor, type InProcessEngine, type InProcessEngineOptions } from './support';

const spec = (): SolveSpec => ({ problem: toyProblem(), request: request({ maximize: [{ item: 'Plate' }] }) });
const live = new Set<ChildProcess>();
const clients: EngineClient<FakePort>[] = [];

function client(o: InProcessEngineOptions & { maxRestarts?: number; restartDelayMs?: number; startupTimeoutMs?: number } = {}) {
  const engines: InProcessEngine[] = [];
  const c = new EngineClient<FakePort>({
    forkEngine: () => { const e = inProcessEngine(o); engines.push(e); return e; },
    forkSolver: relaySolverFork(live),
    channel: () => FakePort.pair(),
    restartDelayMs: o.restartDelayMs ?? 10,
    maxRestarts: o.maxRestarts ?? 3,
    startupTimeoutMs: o.startupTimeoutMs ?? 60_000,
  });
  clients.push(c);
  c.start();
  return { c, engines, current: () => engines[engines.length - 1]! };
}

async function collect(it: AsyncIterable<SolveEvent>): Promise<SolveEvent[]> {
  const out: SolveEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close(200)));
});
afterAll(async () => {
  for (const cp of live) cp.kill('SIGKILL');
  await waitFor(() => live.size === 0, 10_000, 'solver processes to exit');
});

describe('solver transport', () => {
  it('starts a warm spare through Main and reports it ready', async () => {
    const { c } = client();
    await waitFor(() => c.status().engine.state === 'ready', 10_000, 'engine ready');
    await waitFor(() => c.status().solver.spareReady, 60_000, 'warm spare');
    expect(c.status().solver).toMatchObject({ state: 'ready', processes: 1, spareReady: true });
    expect(live.size).toBe(1);
  }, 70_000);

  it('solves over Engine -> solver ports and streams every stage', async () => {
    const { c } = client();
    const events = await collect(c.solve(spec(), { labels: { Plate: 'Iron Plate' } }));
    const stages = events.filter((e) => e.type === 'stage');
    const last = events[events.length - 1]!;
    expect(stages.map((s) => s.index)).toEqual([1, 2, 3, 4, 5]);
    expect(last).toMatchObject({ type: 'final', outcome: 'complete' });
    if (last.type === 'final') expect(last.result?.status).toBe('optimal');
  }, 70_000);

  it('a solver process crash is an engine error, never "Infeasible", and the spare comes back', async () => {
    const { c, current } = client();
    await waitFor(() => c.status().solver.spareReady, 60_000, 'warm spare');
    const solver = current().solver!;
    const events = await collect(solver.solveWithFault(spec(), { kind: 'crash', afterStage: 1 }));
    const last = events[events.length - 1]!;
    expect(last).toMatchObject({ type: 'engine-error', code: 'crash' });
    expect(JSON.stringify(events)).not.toMatch(/infeasible/i);
    await waitFor(() => c.status().solver.spareReady, 60_000, 'replacement spare');
  }, 90_000);

  it('cancelling kills the solver process and ends partial', async () => {
    const { c, current } = client();
    await waitFor(() => c.status().solver.spareReady, 60_000, 'warm spare');
    const ac = new AbortController();
    const it = current().solver!.solveWithFault(spec(), { kind: 'thread-stall', afterStage: 1 }, { signal: ac.signal });
    const events: SolveEvent[] = [];
    for await (const e of it) {
      events.push(e);
      if (e.type === 'stage') ac.abort();
    }
    expect(events[events.length - 1]).toMatchObject({ type: 'final', outcome: 'partial', reason: 'cancelled' });
  }, 90_000);
});

describe('engine lifecycle', () => {
  it('queues calls made before the Engine is ready', async () => {
    const { c } = client({ readyDelayMs: 100, importWorld: async (a) => ({ echoed: a.docsPath }) });
    const p = c.call('importWorld', { docsPath: 'x.json' });
    expect(c.status().engine.state).toBe('starting');
    await expect(p).resolves.toEqual({ echoed: 'x.json' });
  });

  it('a crash fails the call in flight with ENGINE_CRASHED and restarts the Engine', async () => {
    const releases: (() => void)[] = [];
    const { c, engines, current } = client({ importWorld: () => new Promise((r) => { releases.push(() => r({ ok: 1 })); }) });
    await waitFor(() => c.status().engine.state === 'ready');
    const inflight = c.call('importWorld', {});
    await waitFor(() => releases.length === 1, 10_000, 'import to start');
    current().crash(134);
    await expect(inflight).rejects.toMatchObject({ code: 'ENGINE_CRASHED' });
    await waitFor(() => engines.length === 2 && c.status().engine.state === 'ready');
    expect(c.status().engine.restarts).toBe(1);
    const next = c.call('importWorld', {});
    await waitFor(() => releases.length === 2, 10_000, 'second import to start');
    releases[1]!();
    await expect(next).resolves.toEqual({ ok: 1 });
  });

  it('a solve in flight when the Engine dies ends with an engine error', async () => {
    const { c, current } = client();
    await waitFor(() => c.status().solver.spareReady, 60_000, 'warm spare');
    const it = c.solve(spec());
    const events: SolveEvent[] = [];
    for await (const e of it) {
      events.push(e);
      if (e.type === 'stage' && e.index === 1) current().crash(1);
    }
    expect(events[events.length - 1]).toMatchObject({ type: 'engine-error', code: 'crash' });
  }, 70_000);

  it('stops restarting after too many crashes and reports the Engine failed', async () => {
    const { c, current } = client({ maxRestarts: 2 });
    for (let i = 0; i < 3; i++) {
      await waitFor(() => c.status().engine.state === 'ready', 10_000, `engine ready #${i}`);
      current().crash(1);
      await waitFor(() => c.status().engine.state !== 'ready');
    }
    await waitFor(() => c.status().engine.state === 'failed');
    expect(c.status().engine.message).toMatch(/not restarted/);
    await expect(c.call('ping', {})).rejects.toBeInstanceOf(EngineCallError);
    await expect(c.call('ping', {})).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    c.restart();
    await waitFor(() => c.status().engine.state === 'ready');
    await expect(c.call('ping', {})).resolves.toMatchObject({ pid: process.pid });
  });

  it('an Engine that never reports ready is killed and restarted', async () => {
    const { c, engines } = client({ hang: true, startupTimeoutMs: 50, maxRestarts: 1 });
    await waitFor(() => engines.length >= 2);
    await waitFor(() => c.status().engine.state === 'failed');
  });
});

describe('importer errors map to contract codes', () => {
  it('catalog hash mismatch, missing file and invalid input', () => {
    expect(toEngineFailure(new WorldImportError('nope', 'catalog-hash-mismatch', 'catalog'))).toMatchObject({
      code: 'CATALOG_HASH_MISMATCH', detail: { code: 'catalog-hash-mismatch', source: 'catalog' },
    });
    expect(toEngineFailure(new WorldImportError('gone', 'file-not-found', 'save')).code).toBe('FILE');
    expect(toEngineFailure(new WorldImportError('bad', 'save-invalid', 'save')).code).toBe('IMPORT');
    expect(toEngineFailure(Object.assign(new Error('x'), { code: 'EACCES' })).code).toBe('FILE');
  });

  it('cross the Engine boundary as EngineCallError', async () => {
    const { c } = client({ importWorld: async () => { throw new WorldImportError('pack differs', 'catalog-hash-mismatch', 'catalog'); } });
    await expect(c.call('importWorld', {})).rejects.toMatchObject({ code: 'CATALOG_HASH_MISMATCH', message: 'pack differs' });
  });
});
