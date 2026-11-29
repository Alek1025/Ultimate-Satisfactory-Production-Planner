// Draft allocation through Main's AllocationService, the Engine service (compile + solver port)
// and real HiGHS solver processes, over real .ussp files built from the golden fixtures (missing
// fixtures fail).
//
// M2 invariants covered here:
//   - Charter -> Draft allocation -> commit -> reopen reproduces the same fingerprint and result.
//   - Edits during a solve don't change the result's fingerprint (it keeps the one from dispatch).
//   - Draft allocation requires player-entered targets.
//   - Options never rank.
import type { ChildProcess } from 'node:child_process';
import { appendFileSync, copyFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppEvent, requests, type RequestName, type StoredAllocation } from '../../src/desktop/contract';
import { createPlanningHost } from '../../src/desktop/engine/planning-host';
import { toEngineFailure } from '../../src/desktop/engine/service';
import { AllocationService, type AllocationEngine } from '../../src/desktop/host/allocation-service';
import { EngineCallError, EngineClient } from '../../src/desktop/host/engine-client';
import { DesktopError, ProjectSession, type WorldImporter } from '../../src/desktop/host/project-session';
import type { SolveEvent } from '../../src/solver/port';
import { importWorld } from '../../src/world';
import { fixture, fixturePath, type FixtureName } from '../fixtures';
import { m0Planning } from './m0-planning';
import { FakePort, inProcessEngine, relaySolverFork, tempDir, waitFor, type InProcessEngine } from './support';

const need = (name: FixtureName) => { fixture(name); return fixturePath(name); };
const IRON = 'Desc_IronPlate_C';
const charter = (rate: number) => ({ targets: [{ item: IRON, ratePerMin: rate }] });

const engineLikeImporter: WorldImporter = {
  importWorld: (a) => importWorld(a).catch((e: unknown) => {
    const f = toEngineFailure(e);
    throw new EngineCallError(f.code, f.message, f.detail);
  }),
};

// One Engine (and its warm spare) for the whole file.
const live = new Set<ChildProcess>();
const engines: InProcessEngine[] = [];
let client: EngineClient<FakePort>;

/** What the service sees as the Engine. `hold()` delays solve events; `stallNext()` makes the next solve hang in stage 2. */
const control = { held: null as Promise<void> | null, release: () => {}, stall: false };
async function* gated(src: AsyncIterable<SolveEvent>): AsyncIterable<SolveEvent> {
  for await (const e of src) {
    if (control.held) await control.held;
    yield e;
  }
}
const engine: AllocationEngine = {
  call: (m, a) => client.call(m, a),
  solve: (spec, call) => {
    if (control.stall) {
      control.stall = false;
      return engines.at(-1)!.solver!.solveWithFault(spec, { kind: 'thread-stall', afterStage: 1 }, call ?? {});
    }
    return gated(client.solve(spec, call));
  },
};
const hold = () => { control.held = new Promise((r) => { control.release = () => { control.held = null; r(); }; }); };

beforeAll(async () => {
  client = new EngineClient<FakePort>({
    forkEngine: () => { const e = inProcessEngine({ planning: createPlanningHost(m0Planning) }); engines.push(e); return e; },
    forkSolver: relaySolverFork(live),
    channel: () => FakePort.pair(),
    startupTimeoutMs: 60_000,
  });
  client.start();
  await waitFor(() => client.status().engine.state === 'ready', 20_000, 'engine ready');
}, 30_000);
afterAll(async () => {
  await client.close(500);
  for (const cp of live) cp.kill('SIGKILL');
  await waitFor(() => live.size === 0, 10_000, 'solver processes to exit');
});

let tmp: ReturnType<typeof tempDir>;
let sessions: ProjectSession[];
let events: AppEvent[];
beforeEach(() => { tmp = tempDir(); sessions = []; events = []; control.held = null; control.stall = false; });
afterEach(() => { control.release(); for (const s of sessions) s.close(); tmp.cleanup(); });

function open(file: string, create = false) {
  const session = new ProjectSession({ importer: engineLikeImporter, allows: () => true });
  sessions.push(session);
  if (create) session.create(file); else session.open(file);
  const svc = new AllocationService({ session, engine, planning: m0Planning, emit: (e) => events.push(e) });
  return { session, svc };
}

async function project(save: FixtureName | string = 'obsidian-gears.sav') {
  const file = path.join(tmp.dir, 'Plan.ussp');
  const p = open(file, true);
  await p.session.importWorld({
    docsPath: need('en-US.json'),
    savePath: save.endsWith('.sav') && !path.isAbsolute(save) ? need(save as FixtureName) : save,
    catalogPath: need('node-catalog-1.2.json'),
  });
  return { file, ...p };
}

const rejection = async (p: Promise<unknown>) => {
  try { await p; } catch (e) { return e as DesktopError & EngineCallError; }
  throw new Error('expected a rejection');
};
const allocationEvents = (solveId: string) => events.filter((e): e is Extract<AppEvent, { type: 'allocation' }> => e.type === 'allocation' && e.solveId === solveId);
/** The router checks every response against the contract; so do these tests. */
const valid = <K extends RequestName, T>(name: K, value: T): T => {
  const r = requests[name].res.safeParse(value);
  if (!r.success) throw new Error(`${name} response breaks the contract: ${r.error.message}`);
  return value;
};
const target = (s: StoredAllocation) => s.result.items.find((i) => i.item === IRON)?.target;

describe('Draft allocation', () => {
  it('requires player-entered targets', async () => {
    const { session, svc } = await project();
    const e = await rejection(svc.draft());
    expect(e.code).toBe('NO_TARGETS');
    session.edit({ kind: 'set', doc: 'charter', path: [], value: { targets: [{ item: IRON, ratePerMin: 0 }] } });
    expect((await rejection(svc.draft())).code).toBe('NO_TARGETS');
  }, 60_000);

  it('refuses without a world base', async () => {
    const { session, svc } = open(path.join(tmp.dir, 'Empty.ussp'), true);
    session.edit({ kind: 'set', doc: 'charter', path: [], value: charter(60) });
    expect((await rejection(svc.draft())).code).toBe('NO_WORLD');
  });

  it('streams stages, stores the result, and reproduces fingerprint and result after commit and reopen', async () => {
    const { file, session, svc } = await project();
    session.edit({ kind: 'set', doc: 'charter', path: [], value: charter(60) });
    const ticket = valid('allocation:draft', await svc.draft());
    expect(ticket.cached).toBeNull();
    const fp = ticket.receipt.fingerprint;
    expect(ticket.receipt).toMatchObject({ ref: 'main', pendingAtDispatch: 2, worldBase: session.plan().worldBase, planHash: session.plan().planHash });

    const job = await svc.settled(ticket.solveId!);
    expect(job).toMatchObject({ state: 'complete', stored: true, planChangedSinceDispatch: false });
    valid('allocation:jobs', svc.list());
    for (const e of events) expect(AppEvent.safeParse(e).success).toBe(true);
    expect(job.allocation).toMatchObject({ fingerprint: fp, goals: { met: 1, total: 1 } });
    const evs = allocationEvents(ticket.solveId!);
    expect(evs.every((e) => e.fingerprint === fp && e.ref === 'main')).toBe(true);
    expect(evs.slice(0, -1).every((e) => e.event.type === 'stage' && e.allocation === null)).toBe(true);
    expect(evs.at(-1)).toMatchObject({ event: { type: 'final', outcome: 'complete' }, stored: true, allocation: { fingerprint: fp } });

    const stored = valid('allocation:get', svc.get(fp))!;
    valid('allocation:history', svc.history());
    expect(stored).toMatchObject({ format: 'ussp.desktop/allocation@1', fingerprint: fp, outcome: 'complete', receipt: { fingerprint: fp } });
    expect(target(stored)).toBe(60);
    expect(svc.history().map((h) => h.fingerprint)).toEqual([fp]);

    // Commit: the plan content is unchanged, so the fingerprint is too.
    session.save('Charter: 60 Iron Plate/min');
    expect((await svc.lookup()).receipt.fingerprint).toBe(fp);

    // Reopen in a fresh session and service: same fingerprint, same stored result, served from the cache.
    session.close();
    const again = open(file);
    const found = valid('allocation:lookup', await again.svc.lookup());
    expect(found.receipt.fingerprint).toBe(fp);
    expect(found.result).toEqual(stored);
    const cached = valid('allocation:draft', await again.svc.draft());
    expect(cached).toMatchObject({ solveId: null, receipt: { fingerprint: fp } });
    expect(cached.cached).toEqual(stored);

    // reuse: false solves again and lands on the same fingerprint.
    const fresh = await again.svc.draft({ reuse: false });
    expect(fresh.receipt.fingerprint).toBe(fp);
    expect(await again.svc.settled(fresh.solveId!)).toMatchObject({ state: 'complete', stored: true });
  }, 120_000);

  it('keeps the dispatch fingerprint when the plan is edited during the solve', async () => {
    const { session, svc } = await project();
    session.edit({ kind: 'set', doc: 'charter', path: [], value: charter(60) });
    hold();
    const ticket = await svc.draft();
    const fp = ticket.receipt.fingerprint;
    const dispatchedHash = ticket.receipt.planHash;

    // Edit while the solve is in flight (its events are held back).
    session.edit({ kind: 'set', doc: 'charter', path: ['targets', 0, 'ratePerMin'], value: 90 });
    expect(session.plan().planHash).not.toBe(dispatchedHash);
    expect(svc.list()[0]).toMatchObject({ solveId: ticket.solveId, state: 'running', planChangedSinceDispatch: true });
    control.release();

    const job = await svc.settled(ticket.solveId!);
    expect(job).toMatchObject({ state: 'complete', stored: true, planChangedSinceDispatch: true, receipt: { fingerprint: fp, planHash: dispatchedHash } });
    expect(allocationEvents(ticket.solveId!).every((e) => e.fingerprint === fp)).toBe(true);
    // Stored under the dispatch fingerprint, and solved for what was dispatched (60, not 90).
    expect(target(svc.get(fp)!)).toBe(60);

    // The edited plan has another fingerprint and no result yet.
    const edited = await svc.lookup();
    expect(edited.receipt.fingerprint).not.toBe(fp);
    expect(edited.result).toBeNull();

    // Reverting the edit returns to the dispatched content, fingerprint and stored result.
    session.edit({ kind: 'set', doc: 'charter', path: ['targets', 0, 'ratePerMin'], value: 60 });
    const reverted = await svc.lookup();
    expect(reverted.receipt.fingerprint).toBe(fp);
    expect(reverted.result?.fingerprint).toBe(fp);
  }, 120_000);

  it('refuses a second solve on the same ref, cancels to "partial", and stores nothing', async () => {
    const { session, svc } = await project();
    session.edit({ kind: 'set', doc: 'charter', path: [], value: charter(60) });
    control.stall = true;
    const ticket = await svc.draft();
    await waitFor(() => allocationEvents(ticket.solveId!).length >= 1, 60_000, 'first stage');
    expect((await rejection(svc.draft())).code).toBe('BUSY');

    expect(svc.cancel(ticket.solveId!)).toEqual({ cancelled: true });
    const job = await svc.settled(ticket.solveId!);
    expect(job).toMatchObject({ state: 'cancelled', stored: false, terminal: { type: 'final', outcome: 'partial', reason: 'cancelled' } });
    expect(job.stage.done).toBeGreaterThanOrEqual(1);
    expect(svc.get(ticket.receipt.fingerprint)).toBeNull();
    expect(svc.cancel(ticket.solveId!)).toEqual({ cancelled: false });
    expect(() => svc.cancel('nope')).toThrow(DesktopError);
  }, 120_000);

  it('cancels running solves when the project closes', async () => {
    const { file, session, svc } = await project();
    session.edit({ kind: 'set', doc: 'charter', path: [], value: charter(60) });
    control.stall = true;
    const ticket = await svc.draft();
    await waitFor(() => allocationEvents(ticket.solveId!).length >= 1, 60_000, 'first stage');
    session.close();
    expect(await svc.settled(ticket.solveId!)).toMatchObject({ state: 'cancelled', stored: false });
    expect(open(file).svc.get(ticket.receipt.fingerprint)).toBeNull();
  }, 120_000);

  it('refuses to compile against a source file that changed since the import', async () => {
    const copy = path.join(tmp.dir, 'default-copy.sav');
    copyFileSync(need('default.sav'), copy);
    const { session, svc } = await project(copy);
    session.edit({ kind: 'set', doc: 'charter', path: [], value: charter(10) });
    appendFileSync(copy, Buffer.from([0]));
    const e = await rejection(svc.draft());
    expect(e.code).toBe('FILE');
    expect(e.message).toContain('changed since');
  }, 60_000);
});

describe('forks and Options', () => {
  it('forks with pending edits, compares receipts without ranking', async () => {
    const { session, svc } = await project();
    session.edit({ kind: 'set', doc: 'charter', path: [], value: charter(60) });
    const fork = session.createFork('alt', undefined, false);
    expect(fork.ref).toBe('main');
    // The fork starts with main's working plan, including its pending edits (world base + charter).
    expect(session.plan('alt').planHash).toBe(session.plan('main').planHash);
    session.edit({ kind: 'set', doc: 'charter', path: ['targets', 0, 'ratePerMin'], value: 120 }, undefined, 'alt');
    expect(session.forks().map((f) => [f.name, f.head, f.pending])).toEqual([['alt', false, 3], ['main', true, 2]]);

    const before = await svc.compare(['alt', 'main']);
    expect(before.sides.map((s) => s.ref)).toEqual(['alt', 'main']);
    expect(before.sides.every((s) => s.receipt !== null && s.result === null && s.error === null)).toBe(true);
    expect(before).toMatchObject({ sameWorldBase: true, tradeoff: null });

    const a = await svc.draft({ ref: 'main' });
    const b = await svc.draft({ ref: 'alt' });
    await Promise.all([svc.settled(a.solveId!), svc.settled(b.solveId!)]);
    const after = valid('options:compare', await svc.compare(['main', 'alt']));
    valid('fork:list', session.forks());
    valid('fork:log', session.log('alt'));
    expect(after.sides.map((s) => s.result?.fingerprint)).toEqual([a.receipt.fingerprint, b.receipt.fingerprint]);
    expect(after.tradeoff).toMatchObject({ note: 'No ranking; your objective order decides', a: { label: 'main' }, b: { label: 'alt' } });
    expect(JSON.stringify(after)).not.toMatch(/"(rank|score|best|winner|preferred|recommend\w*)"/i);

    // A side that can't compile reports why instead of failing the comparison.
    session.edit({ kind: 'set', doc: 'charter', path: [], value: {} }, undefined, 'alt');
    const broken = await svc.compare(['main', 'alt']);
    expect(broken.sides[1]).toMatchObject({ receipt: null, result: null, error: { code: 'NO_TARGETS' } });

    session.checkout('alt');
    expect(session.summary()!.ref).toBe('alt');
    expect(() => session.deleteFork('alt')).toThrow(DesktopError);
    session.checkout('main');
    expect(() => session.deleteFork('alt')).toThrow(/pending/);
    session.deleteFork('alt', true);
    expect(session.forks().map((f) => f.name)).toEqual(['main']);
  }, 180_000);
});

describe('Check plan and catalog', () => {
  it('checks the working plan and lists names and unlocks from the world base', async () => {
    const { session, svc } = await project();
    session.edit({ kind: 'set', doc: 'charter', path: [], value: charter(60) });
    const report = valid('plan:check', await svc.check());
    valid('plan:describe', await svc.describe());
    expect(report).toMatchObject({ ref: 'main', planHash: session.plan().planHash, worldBase: session.plan().worldBase, counts: { bad: 0, warn: 0, info: 0 } });

    const cat = valid('plan:catalog', await svc.catalog());
    expect(cat.language).toBe('en-US');
    expect(cat.items.find((i) => i.id === IRON)).toMatchObject({ name: 'Iron Plate', unit: 'items' });
    expect(cat.items.find((i) => i.id === 'Desc_Water_C')).toMatchObject({ unit: 'm³' });
    expect(cat.recipes.find((r) => r.id === 'Recipe_IronPlate_C')).toMatchObject({ building: 'Build_ConstructorMk1_C', unlocked: true });
    expect(cat.transports.some((t) => t.medium === 'belt' && t.unlocked === true)).toBe(true);
  }, 60_000);
});
