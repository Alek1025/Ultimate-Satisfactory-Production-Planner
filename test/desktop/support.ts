/**
 * Stand-ins for Electron's process plumbing, so Main's EngineClient, the solver broker, the
 * Engine service and the solver relay run together under Vitest:
 *
 *   FakePort            MessagePortMain-like pair (async, structured-cloned, start() buffering)
 *   inProcessEngine     an EngineChild whose "process" is createEngineService in this process,
 *                       with the real brokered spawn and createProcessSolverPort
 *   relaySolverFork     a SolverChild that is a real Node process running the desktop relay and
 *                       real HiGHS (test/desktop/harness/relay-child.ts)
 */
import { fork, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createBrokeredSpawn, type PortLike } from '../../src/desktop/engine/brokered-spawn';
import type { EngineToMain, ImportWorldArgs, MainToEngine, MainToSolver } from '../../src/desktop/engine/protocol';
import type { PlanningHost } from '../../src/desktop/engine/planning-host';
import { createEngineService } from '../../src/desktop/engine/service';
import type { EngineChild } from '../../src/desktop/host/engine-client';
import type { SolverChild } from '../../src/desktop/host/solver-broker';
import { createProcessSolverPort, type ProcessSolverPort, type ProcessSolverPortOptions } from '../../src/solver/process/host';

export class FakePort implements PortLike {
  other!: FakePort;
  private readonly messageListeners: ((e: { data: unknown }) => void)[] = [];
  private readonly closeListeners: (() => void)[] = [];
  private buffer: unknown[] = [];
  private started = false;
  closed = false;

  static pair(): { port1: FakePort; port2: FakePort } {
    const a = new FakePort();
    const b = new FakePort();
    a.other = b;
    b.other = a;
    return { port1: a, port2: b };
  }

  postMessage(message: unknown): void {
    if (this.closed) return;
    const copy = structuredClone(message);
    const to = this.other;
    setImmediate(() => to.deliver(copy));
  }

  on(event: 'message' | 'close', listener: ((e: { data: unknown }) => void) | (() => void)): this {
    if (event === 'message') this.messageListeners.push(listener as (e: { data: unknown }) => void);
    else this.closeListeners.push(listener as () => void);
    return this;
  }

  start(): void {
    this.started = true;
    for (const m of this.buffer.splice(0)) this.emit(m);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.other.closed = true;
    for (const p of [this, this.other]) setImmediate(() => { for (const l of p.closeListeners) l(); });
  }

  private deliver(m: unknown): void {
    if (this.closed) return;
    if (!this.started) this.buffer.push(m);
    else this.emit(m);
  }

  private emit(data: unknown): void {
    for (const l of this.messageListeners) l({ data });
  }
}

const relayEntry = fileURLToPath(new URL('./harness/relay-child.ts', import.meta.url));
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

/** Real solver processes: Node forks of the relay harness, bridged to a FakePort. */
export function relaySolverFork(live: Set<ChildProcess> = new Set()) {
  return (env: Record<string, string>): SolverChild<FakePort> => {
    const cp = fork(relayEntry, [], {
      execArgv: ['--import', tsx], env: { ...process.env, ...env }, serialization: 'advanced', stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    live.add(cp);
    cp.on('error', () => {});
    let port: FakePort | null = null;
    cp.on('message', (m) => port?.postMessage(m));
    cp.on('exit', () => { live.delete(cp); port?.close(); });
    return {
      postMessage: (m: MainToSolver, transfer: FakePort[]) => {
        if (m.t !== 'connect' || !transfer[0]) return;
        port = transfer[0];
        port.on('message', (e) => { if (cp.connected) cp.send(e.data as never); });
        port.start();
      },
      onExit: (l) => { cp.on('exit', (code) => l(code)); },
      kill: () => { if (cp.exitCode === null && cp.signalCode === null) cp.kill('SIGKILL'); },
    };
  };
}

export interface InProcessEngine extends EngineChild<FakePort> {
  /** The Engine's solver port (for fault injection). Set once the Engine "started". */
  solver: ProcessSolverPort | null;
  /** Simulate the Engine process dying. */
  crash(code?: number): void;
  /** Received messages, for assertions. */
  received: MainToEngine[];
}

export interface InProcessEngineOptions {
  importWorld?: (args: ImportWorldArgs) => Promise<unknown>;
  planning?: PlanningHost;
  solver?: ProcessSolverPortOptions;
  /** Delay before `ready` (ms). */
  readyDelayMs?: number;
  /** Never send `ready`. */
  hang?: boolean;
}

export function inProcessEngine(o: InProcessEngineOptions = {}): InProcessEngine {
  const toMain: ((d: unknown) => void)[] = [];
  const exits: ((code: number | null) => void)[] = [];
  let dead = false;
  const post = (m: EngineToMain) => {
    if (dead) return;
    const copy = structuredClone(m);
    setImmediate(() => { if (!dead) for (const l of toMain) l(copy); });
  };
  const broker = createBrokeredSpawn(post);
  const solver = createProcessSolverPort({ heartbeatMs: 100, missedBeats: 5, startupTimeoutMs: 60_000, allowFaultInjection: true, ...o.solver, spawn: broker.spawn });
  const die = (code: number | null) => {
    if (dead) return;
    dead = true;
    void solver.close();
    setImmediate(() => { for (const l of exits) l(code); });
  };
  const service = createEngineService(post, {
    importWorld: o.importWorld ?? (async () => ({})),
    ...(o.planning ? { planning: o.planning } : {}),
    solver, broker,
    exit: (code) => die(code),
  });
  const engine: InProcessEngine = {
    solver,
    received: [],
    postMessage: (m, transfer) => {
      if (dead) return;
      engine.received.push(m);
      const copy = m.t === 'solve' || m.t === 'call' ? structuredClone(m) : m;
      setImmediate(() => { if (!dead) service.handle(copy, transfer ?? []); });
    },
    onMessage: (l) => { toMain.push(l); },
    onExit: (l) => { exits.push(l); },
    kill: () => die(null),
    crash: (code = 134) => die(code),
  };
  if (!o.hang) setTimeout(() => post({ t: 'ready', pid: process.pid }), o.readyDelayMs ?? 0);
  return engine;
}

export async function waitFor(cond: () => boolean, ms = 10_000, what = 'condition'): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

export function tempDir(prefix = 'ussp-desktop-'): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
