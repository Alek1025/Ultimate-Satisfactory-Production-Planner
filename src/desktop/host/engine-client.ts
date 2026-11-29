/**
 * Main's handle on the Engine utility process: request/response calls, streamed solves, the
 * solver broker for that Engine, status, and restarts.
 *
 *   - Calls made before the Engine reports `ready` are queued.
 *   - If the Engine dies, every call in flight fails with ENGINE_CRASHED and every solve in
 *     flight ends with an `engine-error` (never "Infeasible"); its solver processes are killed.
 *     The Engine is restarted after `restartDelayMs`, at most `maxRestarts` times within
 *     `restartWindowMs`; after that it stays `failed` until `restart()`.
 *   - It is also a SolverPort, so later milestones can solve through the Engine from Main.
 */
import type { ProcessStatus } from '../contract';
import { AsyncQueue } from '../../solver/queue';
import type { SolveCall, SolveEvent, SolveSpec, SolverPort } from '../../solver/port';
import type { StageProgress } from '../../solver/types';
import {
  isEngineMessage, type EngineFailure, type EngineMethod, type EngineMethods, type EngineToMain, type MainToEngine, type SolverStatusReport,
} from '../engine/protocol';
import { SolverBroker, type SolverChild } from './solver-broker';

export interface EngineChild<P> {
  postMessage(message: MainToEngine, transfer?: P[]): void;
  onMessage(listener: (data: unknown) => void): void;
  onExit(listener: (code: number | null) => void): void;
  kill(): void;
}

export interface EngineClientOptions<P> {
  forkEngine(): EngineChild<P>;
  forkSolver(env: Record<string, string>): SolverChild<P>;
  channel(): { port1: P; port2: P };
  restartDelayMs?: number;
  maxRestarts?: number;
  restartWindowMs?: number;
  /** How long a new Engine may take to report ready. */
  startupTimeoutMs?: number;
  now?: () => number;
}

export class EngineCallError extends Error {
  constructor(readonly code: string, message: string, readonly detail?: Record<string, unknown>) {
    super(message);
    this.name = 'EngineCallError';
  }
}

interface Generation<P> {
  child: EngineChild<P>;
  broker: SolverBroker<P>;
  ready: boolean;
  queue: Outgoing<P>[];
  dead: boolean;
  startup: ReturnType<typeof setTimeout> | null;
}

/** `gen` is the Engine the message was delivered to; null while it waits for one. */
interface PendingCall {
  resolve(v: unknown): void;
  reject(e: EngineCallError): void;
  gen: unknown;
}

interface PendingSolve {
  q: AsyncQueue<SolveEvent>;
  stage: StageProgress;
  gen: unknown;
}

type Outgoing<P> = { m: MainToEngine; transfer?: P[] };

const STOPPED_SOLVER: SolverStatusReport = { state: 'stopped', processes: 0, spareReady: false };

export class EngineClient<P> implements SolverPort {
  private gen: Generation<P> | null = null;
  /** Messages waiting for an Engine (none running, or it is restarting). */
  private backlog: Outgoing<P>[] = [];
  private nextId = 1;
  private readonly calls = new Map<number, PendingCall>();
  private readonly solves = new Map<number, PendingSolve>();
  private readonly listeners = new Set<(s: ProcessStatus) => void>();
  private engineState: ProcessStatus['engine']['state'] = 'starting';
  private engineMessage: string | null = null;
  private solverStatus: SolverStatusReport = STOPPED_SOLVER;
  private restarts = 0;
  private restartTimes: number[] = [];
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private readonly o: Required<Omit<EngineClientOptions<P>, 'forkEngine' | 'forkSolver' | 'channel'>>;

  constructor(private readonly deps: EngineClientOptions<P>) {
    this.o = {
      restartDelayMs: deps.restartDelayMs ?? 500,
      maxRestarts: deps.maxRestarts ?? 3,
      restartWindowMs: deps.restartWindowMs ?? 60_000,
      startupTimeoutMs: deps.startupTimeoutMs ?? 30_000,
      now: deps.now ?? Date.now,
    };
  }

  start(): void {
    if (this.gen && !this.gen.dead) return;
    this.stopped = false;
    this.spawn();
  }

  /** Start again after `failed` (or force a fresh Engine). */
  restart(): void {
    this.restartTimes = [];
    if (this.gen && !this.gen.dead) this.gen.child.kill();
    else this.spawn();
  }

  status(): ProcessStatus {
    return {
      engine: { state: this.engineState, restarts: this.restarts, message: this.engineMessage },
      solver: { ...this.solverStatus },
    };
  }

  onStatus(listener: (s: ProcessStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  call<M extends EngineMethod>(method: M, args: EngineMethods[M]['args']): Promise<EngineMethods[M]['result']> {
    if (this.stopped) return Promise.reject(new EngineCallError('ENGINE_UNAVAILABLE', 'The Engine is stopped.'));
    if (this.engineState === 'failed') {
      return Promise.reject(new EngineCallError('ENGINE_UNAVAILABLE', this.engineMessage ?? 'The Engine process failed to start.'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve: resolve as (v: unknown) => void, reject, gen: null });
      this.updateBusy();
      this.send({ t: 'call', id, method, args });
    });
  }

  solve(spec: SolveSpec, call: SolveCall = {}): AsyncIterable<SolveEvent> {
    const q = new AsyncQueue<SolveEvent>();
    const id = this.nextId++;
    if (this.stopped || this.engineState === 'failed') {
      q.push({ type: 'engine-error', code: 'spawn-failed', message: 'The Engine process is not available.', stage: { done: 0, total: 0 } });
      q.end();
      return q;
    }
    const pending: PendingSolve = { q, stage: { done: 0, total: 0 }, gen: null };
    this.solves.set(id, pending);
    const cancel = () => {
      if (!this.solves.has(id)) return;
      if (pending.gen !== null) { this.send({ t: 'solve-cancel', id }); return; }
      // Never reached an Engine: drop it here.
      this.solves.delete(id);
      this.backlog = this.backlog.filter((o) => !(o.m.t === 'solve' && o.m.id === id));
      if (this.gen) this.gen.queue = this.gen.queue.filter((o) => !(o.m.t === 'solve' && o.m.id === id));
      q.push({ type: 'final', outcome: 'partial', reason: 'cancelled', stage: { done: 0, total: 0 }, result: null });
      q.end();
    };
    call.signal?.addEventListener('abort', cancel, { once: true });
    q.onClose = cancel;
    this.send({
      t: 'solve', id, spec,
      ...(call.timeoutMs !== undefined ? { timeoutMs: call.timeoutMs } : {}),
      ...(call.labels ? { labels: call.labels } : {}),
    });
    if (call.signal?.aborted) cancel();
    return q;
  }

  /** Ask the Engine to shut down; kill it if it has not gone after `graceMs`. */
  async close(graceMs = 2000): Promise<void> {
    this.stopped = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    const g = this.gen;
    if (!g || g.dead) return;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => { g.child.kill(); resolve(); }, graceMs);
      g.child.onExit(() => { clearTimeout(t); resolve(); });
      if (g.ready) g.child.postMessage({ t: 'shutdown' }); else g.child.kill();
    });
  }

  // ------------------------------------------------------------------ internals

  private emit(): void {
    const s = this.status();
    for (const l of this.listeners) l(s);
  }

  private setEngine(state: ProcessStatus['engine']['state'], message: string | null = this.engineMessage): void {
    if (state === this.engineState && message === this.engineMessage) return;
    this.engineState = state;
    this.engineMessage = message;
    this.emit();
  }

  private updateBusy(): void {
    if (this.engineState !== 'ready' && this.engineState !== 'busy') return;
    this.setEngine(this.calls.size > 0 ? 'busy' : 'ready');
  }

  private send(m: MainToEngine, transfer?: P[]): void {
    const g = this.gen;
    const out: Outgoing<P> = transfer ? { m, transfer } : { m };
    if (!g || g.dead) this.backlog.push(out);
    else if (!g.ready) g.queue.push(out);
    else this.deliver(g, out);
  }

  private deliver(g: Generation<P>, { m, transfer }: Outgoing<P>): void {
    if (m.t === 'call') { const c = this.calls.get(m.id); if (c) c.gen = g; }
    if (m.t === 'solve') { const s = this.solves.get(m.id); if (s) s.gen = g; }
    g.child.postMessage(m, transfer);
  }

  private spawn(): void {
    this.setEngine(this.restarts > 0 ? 'restarting' : 'starting');
    let child: EngineChild<P>;
    try {
      child = this.deps.forkEngine();
    } catch (e) {
      this.died(null, `The Engine process could not be started: ${(e as Error).message}`);
      return;
    }
    const g: Generation<P> = {
      child,
      broker: undefined as unknown as SolverBroker<P>,
      ready: false, queue: this.backlog.splice(0), dead: false, startup: null,
    };
    g.broker = new SolverBroker<P>({
      fork: (env) => this.deps.forkSolver(env),
      channel: () => this.deps.channel(),
      // Ports are transferred straight away: they are not usable until the Engine has them.
      toEngine: (m, transfer) => { if (!g.dead) child.postMessage(m, transfer); },
    });
    this.gen = g;
    g.startup = setTimeout(() => { if (!g.ready) child.kill(); }, this.o.startupTimeoutMs);
    child.onMessage((data) => this.onMessage(g, data));
    child.onExit((code) => {
      if (g.dead) return;
      g.dead = true;
      if (g.startup) clearTimeout(g.startup);
      g.broker.dispose();
      // Never delivered: they wait for the next Engine.
      this.backlog.unshift(...g.queue.splice(0).filter((o) => o.m.t === 'call' || o.m.t === 'solve'));
      if (this.gen === g) this.died(code, `The Engine process exited (code ${code ?? 'unknown'}).`);
    });
  }

  private onMessage(g: Generation<P>, data: unknown): void {
    if (g.dead || !isEngineMessage(data)) return;
    const m: EngineToMain = data;
    switch (m.t) {
      case 'ready':
        g.ready = true;
        if (g.startup) clearTimeout(g.startup);
        for (const out of g.queue.splice(0)) this.deliver(g, out);
        this.setEngine(this.calls.size > 0 ? 'busy' : 'ready', null);
        break;
      case 'reply': {
        const c = this.calls.get(m.id);
        if (!c) break;
        this.calls.delete(m.id);
        if (m.ok) c.resolve(m.value);
        else c.reject(toCallError(m.error));
        this.updateBusy();
        break;
      }
      case 'solve-event': {
        const s = this.solves.get(m.id);
        if (!s) break;
        if (m.event.type === 'stage') s.stage = { done: m.event.index, total: m.event.total };
        s.q.push(m.event);
        break;
      }
      case 'solve-end': {
        const s = this.solves.get(m.id);
        if (!s) break;
        this.solves.delete(m.id);
        s.q.end();
        break;
      }
      case 'solver-status':
        this.solverStatus = m.status;
        this.emit();
        break;
      case 'solver-spawn': g.broker.spawn(m.procId, m.env); break;
      case 'solver-kill': g.broker.kill(m.procId); break;
    }
  }

  /** No Engine will come: fail everything still waiting for one. */
  private failWaiting(message: string): void {
    this.backlog = [];
    for (const [id, c] of this.calls) {
      this.calls.delete(id);
      c.reject(new EngineCallError('ENGINE_UNAVAILABLE', message));
    }
    for (const [id, s] of this.solves) {
      this.solves.delete(id);
      s.q.push({ type: 'engine-error', code: 'spawn-failed', message, stage: s.stage });
      s.q.end();
    }
  }

  private died(code: number | null, message: string): void {
    const g = this.gen;
    for (const [id, c] of this.calls) {
      if (c.gen !== g) continue;
      this.calls.delete(id);
      c.reject(new EngineCallError('ENGINE_CRASHED', `${message} The request was not completed.`, { exitCode: code }));
    }
    for (const [id, s] of this.solves) {
      if (s.gen !== g) continue;
      this.solves.delete(id);
      s.q.push({ type: 'engine-error', code: 'crash', message, stage: s.stage, exitCode: code });
      s.q.end();
    }
    this.solverStatus = STOPPED_SOLVER;
    if (this.stopped) { this.failWaiting('The Engine is stopped.'); this.setEngine('failed', 'The Engine is stopped.'); return; }
    const now = this.o.now();
    this.restartTimes = this.restartTimes.filter((t) => now - t < this.o.restartWindowMs);
    if (this.restartTimes.length >= this.o.maxRestarts) {
      const final = `${message} It failed ${this.restartTimes.length + 1} times within ${Math.round(this.o.restartWindowMs / 1000)} s and was not restarted.`;
      this.failWaiting(final);
      this.setEngine('failed', final);
      return;
    }
    this.restartTimes.push(now);
    this.restarts++;
    this.setEngine('restarting', message);
    this.restartTimer = setTimeout(() => { this.restartTimer = null; if (!this.stopped) this.spawn(); }, this.o.restartDelayMs);
  }
}

function toCallError(f: EngineFailure): EngineCallError {
  return new EngineCallError(f.code, f.message, f.detail);
}
