// The M2 exit criterion end to end with the real planning domain (src/planning): Charter ->
// Draft allocation -> commit -> reopen reproduces the same fingerprint and result. The Engine runs
// `domainPlanning` (compilePlan, checkPlan, describeNetwork) and Main summarizes and compares with
// it, exactly as main.ts and engine.ts wire them. Golden fixtures; missing fixtures fail.
import type { ChildProcess } from 'node:child_process';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { planContentHash } from '../../src/planning';
import { requests, type AppEvent, type RequestName } from '../../src/desktop/contract';
import { domainPlanning } from '../../src/desktop/engine/planning-domain';
import { createPlanningHost } from '../../src/desktop/engine/planning-host';
import { toEngineFailure } from '../../src/desktop/engine/service';
import { AllocationService, type AllocationEngine } from '../../src/desktop/host/allocation-service';
import { EngineCallError, EngineClient } from '../../src/desktop/host/engine-client';
import { ProjectSession, type WorldImporter } from '../../src/desktop/host/project-session';
import type { SolveEvent } from '../../src/solver/port';
import { importWorld } from '../../src/world';
import { fixture, fixturePath, type FixtureName } from '../fixtures';
import { FakePort, inProcessEngine, relaySolverFork, tempDir, waitFor } from './support';

const need = (name: FixtureName) => { fixture(name); return fixturePath(name); };
const IRON = 'Desc_IronPlate_C';
const charter = (rate: number) => ({ goals: [{ id: 'g1', item: IRON, cells: { p1: { rate } } }] });

const importer: WorldImporter = {
  importWorld: (a) => importWorld(a).catch((e: unknown) => {
    const f = toEngineFailure(e);
    throw new EngineCallError(f.code, f.message, f.detail);
  }),
};

const live = new Set<ChildProcess>();
let client: EngineClient<FakePort>;
const gate = { held: null as Promise<void> | null, release: () => {} };
async function* gated(src: AsyncIterable<SolveEvent>): AsyncIterable<SolveEvent> {
  for await (const e of src) {
    if (gate.held) await gate.held;
    yield e;
  }
}
const engine: AllocationEngine = { call: (m, a) => client.call(m, a), solve: (spec, call) => gated(client.solve(spec, call)) };
const hold = () => { gate.held = new Promise((r) => { gate.release = () => { gate.held = null; r(); }; }); };

beforeAll(async () => {
  client = new EngineClient<FakePort>({
    forkEngine: () => inProcessEngine({ planning: createPlanningHost(domainPlanning) }),
    forkSolver: relaySolverFork(live),
    channel: () => FakePort.pair(),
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
beforeEach(() => { tmp = tempDir(); sessions = []; events = []; gate.held = null; });
afterEach(() => { gate.release(); for (const s of sessions) s.close(); tmp.cleanup(); });

function open(file: string, create = false) {
  const session = new ProjectSession({ importer, allows: () => true, planHash: planContentHash });
  sessions.push(session);
  if (create) session.create(file); else session.open(file);
  return { session, svc: new AllocationService({ session, engine, planning: domainPlanning, emit: (e) => events.push(e) }) };
}

async function project() {
  const file = path.join(tmp.dir, 'Plan.ussp');
  const p = open(file, true);
  await p.session.importWorld({ docsPath: need('en-US.json'), savePath: need('obsidian-gears.sav'), catalogPath: need('node-catalog-1.2.json') });
  return { file, ...p };
}

const valid = <K extends RequestName, T>(name: K, value: T): T => {
  const r = requests[name].res.safeParse(value);
  if (!r.success) throw new Error(`${name} response breaks the contract: ${r.error.message}`);
  return value;
};
const replace = (s: ProjectSession, doc: 'charter' | 'network', value: unknown, ref?: string) => {
  const checked = domainPlanning.validate(doc, value);
  if (!checked.ok) throw new Error(checked.issues.join('; '));
  s.edit({ kind: 'set', doc, path: [], value: checked.value }, undefined, ref);
};

describe('Draft allocation with src/planning', () => {
  it('Charter -> Draft allocation -> commit -> reopen reproduces the same fingerprint and result', async () => {
    const { file, session, svc } = await project();
    expect((await svc.draft().catch((e: { code: string }) => e)) as { code: string }).toMatchObject({ code: 'NO_TARGETS' });

    replace(session, 'charter', charter(60));
    const ticket = valid('allocation:draft', await svc.draft());
    const fp = ticket.receipt.fingerprint;
    const job = await svc.settled(ticket.solveId!);
    expect(job).toMatchObject({ state: 'complete', stored: true });
    expect(job.allocation).toMatchObject({ schema: 'ussp/allocation-receipt@1', fingerprint: fp, outcome: 'complete' });
    const stored = valid('allocation:get', svc.get(fp))!;
    expect(stored.allocation.fingerprint).toBe(fp);

    session.save('Iron Plate 60/min');
    expect((await svc.lookup()).receipt.fingerprint).toBe(fp);
    session.close();

    const again = open(file);
    const found = valid('allocation:lookup', await again.svc.lookup());
    expect(found.receipt.fingerprint).toBe(fp);
    expect(found.result).toEqual(stored);
    expect((await again.svc.draft()).cached).toEqual(stored);
  }, 180_000);

  it('keeps the dispatch fingerprint when the Charter is edited during the solve', async () => {
    const { session, svc } = await project();
    replace(session, 'charter', charter(60));
    hold();
    const ticket = await svc.draft();
    replace(session, 'charter', charter(90));
    gate.release();
    const job = await svc.settled(ticket.solveId!);
    expect(job).toMatchObject({ state: 'complete', planChangedSinceDispatch: true, receipt: { fingerprint: ticket.receipt.fingerprint } });
    expect(svc.get(ticket.receipt.fingerprint)?.result.items.find((i) => i.item === IRON)?.target).toBe(60);
    expect((await svc.lookup()).receipt.fingerprint).not.toBe(ticket.receipt.fingerprint);
  }, 180_000);

  it('checks, describes and compares forks without ranking', async () => {
    const { session, svc } = await project();
    replace(session, 'charter', charter(60));
    valid('plan:check', await svc.check());
    valid('plan:describe', await svc.describe());
    session.createFork('alt', undefined, false);
    replace(session, 'charter', charter(120), 'alt');
    const a = await svc.draft();
    const b = await svc.draft({ ref: 'alt' });
    await Promise.all([svc.settled(a.solveId!), svc.settled(b.solveId!)]);
    const cmp = valid('options:compare', await svc.compare(['main', 'alt']));
    expect(cmp.tradeoff).toMatchObject({ note: 'No ranking; your objective order decides' });
    expect(JSON.stringify(cmp)).not.toMatch(/"(rank|score|best|winner|preferred|recommend\w*)"/i);
  }, 180_000);
});
