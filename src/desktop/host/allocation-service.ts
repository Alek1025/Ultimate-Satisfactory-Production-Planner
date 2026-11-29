/**
 * Draft allocation, Check plan and Options in Main (architecture.md, "Processes" and
 * "Persistence").
 *
 * Dispatch: the ref's working plan is captured (a deep copy) together with its world base, the
 * Engine compiles it and takes the fingerprint, and the solve streams through the Engine's solver
 * port. From then on the job only uses what was captured: edits made while it runs never reach
 * the spec or the fingerprint, and the result is stored under the fingerprint from dispatch.
 *
 * Cache: only complete solves are stored (`solve_results`, keyed by fingerprint). A later dispatch
 * with the same fingerprint is served from the store unless `reuse: false`. Partial and failed
 * solves are reported but never stored, so a stored result always is the complete answer.
 *
 * Options compares two refs' current plans by compiling each (no solve) and looking up their
 * stored results. It never ranks them.
 */
import { randomUUID } from 'node:crypto';
import type { Json } from '../../project/canonical';
import type { NetworkView } from '../../planning/types';
import type { SolveCall, SolveEvent, SolveFinal, SolveSpec } from '../../solver/port';
import type { PlanResult } from '../../solver/types';
import {
  StoredAllocation as StoredAllocationSchema,
  type AllocationJob, type AllocationLookup, type AllocationSummary, type AppEvent, type CheckReport, type DispatchReceipt,
  type DraftRequest, type DraftTicket, type IpcError, type OptionSide, type OptionsComparison, type PlanCatalog, type StoredAllocation,
} from '../contract';
import type { PlanningApi } from '../engine/planning-adapter';
import type { EngineMethods, PlanCapture } from '../engine/protocol';
import { toIpcError } from './ipc-router';
import { DesktopError, type ProjectSession } from './project-session';

type PlanningMethod = 'compile' | 'check' | 'describe' | 'catalog';

/** The parts of EngineClient the service uses. */
export interface AllocationEngine {
  call<M extends PlanningMethod>(method: M, args: EngineMethods[M]['args']): Promise<EngineMethods[M]['result']>;
  solve(spec: SolveSpec, call?: SolveCall): AsyncIterable<SolveEvent>;
}

export interface AllocationServiceOptions {
  session: ProjectSession;
  engine: AllocationEngine;
  planning: Pick<PlanningApi, 'summarize' | 'compare'>;
  emit(event: AppEvent): void;
  now?: () => Date;
  newId?: () => string;
  /** Finished jobs kept for `allocation:jobs` (default 20). */
  keepFinished?: number;
}

export const ALLOCATION_FORMAT = 'ussp.desktop/allocation@1';

interface Job {
  solveId: string;
  token: object;
  receipt: DispatchReceipt;
  plan: unknown;
  controller: AbortController;
  state: AllocationJob['state'];
  stage: { done: number; total: number };
  latest: PlanResult | null;
  terminal: SolveEvent | null;
  allocation: AllocationJob['allocation'];
  stored: boolean;
  startedAt: number;
}

export class AllocationService {
  private readonly jobs = new Map<string, Job>();
  /** Refs with a dispatch between capture and solve start (closes the BUSY race). */
  private readonly dispatching = new WeakMap<object, Set<string>>();
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly keep: number;
  private seq = 0;

  constructor(private readonly o: AllocationServiceOptions) {
    this.now = o.now ?? (() => new Date());
    this.newId = o.newId ?? randomUUID;
    this.keep = o.keepFinished ?? 20;
    o.session.onClose(() => this.cancelAll());
  }

  // ------------------------------------------------------------------ Draft allocation

  async draft(req: DraftRequest = {}): Promise<DraftTicket> {
    const capture = this.capture(req.ref, req.phase);
    const ref = capture.args.ref;
    let pending = this.dispatching.get(capture.token);
    if (!pending) this.dispatching.set(capture.token, (pending = new Set()));
    if (pending.has(ref) || this.runningFor(capture.token, ref)) {
      throw new DesktopError('BUSY', `A Draft allocation is already running on ${ref}.`);
    }
    pending.add(ref);
    try {
      const reply = await this.o.engine.call('compile', capture.args);
      this.sameProject(capture.token);
      const { receipt } = reply;
      if (req.reuse !== false) {
        const cached = this.readStored(receipt.fingerprint);
        if (cached) return { receipt, solveId: null, cached };
      }
      const job: Job = {
        solveId: this.newId(), token: capture.token, receipt, plan: reply.compiled.plan, controller: new AbortController(),
        state: 'running', stage: { done: 0, total: 0 }, latest: null, terminal: null, allocation: null, stored: false, startedAt: this.seq++,
      };
      this.jobs.set(job.solveId, job);
      const call: SolveCall = {
        signal: job.controller.signal, labels: reply.labels,
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
      };
      void this.run(job, reply.compiled.spec, call);
      return { receipt, solveId: job.solveId, cached: null };
    } finally {
      pending.delete(ref);
    }
  }

  cancel(solveId: string): { cancelled: boolean } {
    const job = this.jobs.get(solveId);
    if (!job || job.token !== this.o.session.token) throw new DesktopError('NOT_FOUND', 'No such Draft allocation in this project.');
    if (job.state !== 'running') return { cancelled: false };
    job.controller.abort();
    return { cancelled: true };
  }

  list(): AllocationJob[] {
    const token = this.o.session.token;
    return [...this.jobs.values()]
      .filter((j) => j.token === token)
      .sort((a, b) => Number(b.state === 'running') - Number(a.state === 'running') || b.startedAt - a.startedAt)
      .map((j) => this.view(j));
  }

  /** Waits for a job's terminal event (tests and shutdown). */
  async settled(solveId: string): Promise<AllocationJob> {
    for (;;) {
      const j = this.jobs.get(solveId);
      if (!j) throw new DesktopError('NOT_FOUND', `No job ${solveId}.`);
      if (j.state !== 'running') return this.view(j);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  // ------------------------------------------------------------------ stored results

  get(fingerprint: string): StoredAllocation | null {
    return this.readStored(fingerprint);
  }

  async lookup(ref?: string, phase?: string): Promise<AllocationLookup> {
    const capture = this.capture(ref, phase);
    const reply = await this.o.engine.call('compile', capture.args);
    this.sameProject(capture.token);
    return { ref: capture.args.ref, planHash: capture.args.planHash, receipt: reply.receipt, result: this.readStored(reply.receipt.fingerprint) };
  }

  history(limit = 50): AllocationSummary[] {
    const out: AllocationSummary[] = [];
    for (const row of this.o.session.listSolveResults(limit)) {
      const parsed = StoredAllocationSchema.safeParse(row.value);
      if (!parsed.success) continue;
      const v = parsed.data;
      out.push({ fingerprint: row.fingerprint, receipt: v.receipt, status: v.result.status, standing: v.allocation.standing, finishedAt: v.finishedAt });
    }
    return out;
  }

  // ------------------------------------------------------------------ Check plan, Atlas, catalog

  async check(ref?: string, phase?: string): Promise<CheckReport> {
    const capture = this.capture(ref, phase);
    const { findings } = await this.o.engine.call('check', capture.args);
    const counts = { bad: 0, warn: 0, info: 0 };
    for (const f of findings) if (f.severity in counts) counts[f.severity]++;
    return {
      ref: capture.args.ref, planHash: capture.args.planHash, worldBase: capture.args.worldBase, phase: phase ?? null,
      findings, counts, checkedAt: this.now().toISOString(),
    };
  }

  async describe(ref?: string, phase?: string): Promise<NetworkView> {
    return this.o.engine.call('describe', this.capture(ref, phase).args);
  }

  async catalog(snapshotId?: string): Promise<PlanCatalog> {
    const id = snapshotId ?? this.o.session.plan().worldBase;
    if (!id) throw new DesktopError('NO_WORLD', 'The plan has no world snapshot yet.');
    const { world, sources } = this.o.session.snapshotForCompile(id);
    return this.o.engine.call('catalog', { snapshotId: id, world, sources });
  }

  // ------------------------------------------------------------------ Options

  async compare(refs: readonly [string, string], phase?: string): Promise<OptionsComparison> {
    const sides: OptionSide[] = [];
    for (const ref of refs) {
      const plan = this.o.session.plan(ref);
      const side: OptionSide = {
        ref: plan.ref, revision: plan.base, pending: plan.pending, planHash: plan.planHash, worldBase: plan.worldBase,
        receipt: null, result: null, error: null,
      };
      try {
        const found = await this.lookup(ref, phase);
        side.receipt = found.receipt;
        side.result = found.result;
      } catch (e) {
        if (e instanceof DesktopError && e.code === 'NO_PROJECT') throw e;
        side.error = toIpcError(e) as IpcError;
      }
      sides.push(side);
    }
    const [a, b] = sides as [OptionSide, OptionSide];
    const tradeoff = a.result && b.result ? this.o.planning.compare(a.result.allocation, b.result.allocation, { a: a.ref, b: b.ref }) : null;
    return { sides: [a, b], sameWorldBase: a.worldBase === b.worldBase, tradeoff };
  }

  // ------------------------------------------------------------------ internals

  private capture(ref: string | undefined, phase: string | undefined): { token: object; args: PlanCapture } {
    const snap = this.o.session.capturePlan(ref);
    const w = snap.working;
    if (!w.worldBase) throw new DesktopError('NO_WORLD', 'The plan has no world snapshot yet.');
    const { world, sources } = this.o.session.snapshotForCompile(w.worldBase);
    return {
      token: snap.token,
      args: {
        ref: w.ref, baseRevision: w.base, pendingAtDispatch: w.pending, planHash: snap.planHash, worldBase: w.worldBase,
        charter: w.charter, network: w.network, world, sources, phase: phase ?? null, dispatchedAt: this.now().toISOString(),
      },
    };
  }

  private sameProject(token: object): void {
    if (this.o.session.token !== token) throw new DesktopError('NO_PROJECT', 'The project was closed while the plan was compiled; nothing was started.');
  }

  private runningFor(token: object, ref: string): boolean {
    for (const j of this.jobs.values()) if (j.token === token && j.state === 'running' && j.receipt.ref === ref) return true;
    return false;
  }

  private readStored(fingerprint: string): StoredAllocation | null {
    const v = this.o.session.getSolveResult(fingerprint);
    if (v === null) return null;
    const parsed = StoredAllocationSchema.safeParse(v);
    // A row this version cannot read (another format) is treated as absent, never re-keyed.
    return parsed.success && parsed.data.fingerprint === fingerprint ? parsed.data : null;
  }

  private async run(job: Job, spec: SolveSpec, call: SolveCall): Promise<void> {
    try {
      // Drain to the end (not break on the terminal event: closing the stream early would send a
      // cancel for a solve that already finished). `apply` ignores anything after the terminal.
      for await (const ev of this.o.engine.solve(spec, call)) this.apply(job, ev);
    } catch (e) {
      this.apply(job, { type: 'engine-error', code: 'crash', message: `The solve stream failed in Main: ${(e as Error)?.message ?? String(e)}`, stage: job.stage });
    }
    if (job.state === 'running') {
      this.apply(job, { type: 'engine-error', code: 'crash', message: 'The solver ended without a final result.', stage: job.stage });
    }
    this.prune();
  }

  private apply(job: Job, ev: SolveEvent): void {
    if (job.state !== 'running') return;
    if (ev.type === 'stage') {
      job.stage = { done: ev.index, total: ev.total };
      if (ev.result) job.latest = ev.result;
    } else if (ev.type === 'final') {
      job.terminal = ev;
      job.stage = { ...ev.stage };
      if (ev.result) job.latest = ev.result;
      job.state = ev.outcome === 'complete' ? 'complete' : ev.reason === 'cancelled' ? 'cancelled' : 'partial';
      job.allocation = this.summarize(job, ev);
      if (ev.outcome === 'complete' && ev.result && job.allocation) this.store(job, ev, ev.result, job.allocation);
    } else {
      job.terminal = ev;
      job.stage = { ...ev.stage };
      job.state = 'engine-error';
    }
    this.o.emit({
      type: 'allocation', solveId: job.solveId, ref: job.receipt.ref, fingerprint: job.receipt.fingerprint, event: ev,
      stored: job.stored, allocation: ev.type === 'final' ? job.allocation : null,
    });
  }

  private summarize(job: Job, ev: SolveFinal): AllocationJob['allocation'] {
    if (!ev.result) return null;
    try {
      return this.o.planning.summarize(job.plan, ev);
    } catch (e) {
      this.o.emit({ type: 'error', error: { code: 'INTERNAL', message: `The allocation receipt could not be summarized: ${(e as Error).message}` } });
      return null;
    }
  }

  private store(job: Job, ev: SolveFinal, result: PlanResult, allocation: NonNullable<AllocationJob['allocation']>): void {
    const value: StoredAllocation = {
      format: ALLOCATION_FORMAT, fingerprint: job.receipt.fingerprint, receipt: job.receipt, outcome: 'complete',
      stage: { ...ev.stage }, result, allocation, finishedAt: this.now().toISOString(),
    };
    try {
      job.stored = this.o.session.putSolveResult(job.token, job.receipt.fingerprint, JSON.parse(JSON.stringify(value)) as Json, job.receipt.solverVersion);
    } catch (e) {
      this.o.emit({ type: 'error', error: { ...toIpcError(e), message: `The allocation result was not stored: ${toIpcError(e).message}` } });
    }
  }

  private view(j: Job): AllocationJob {
    const current = j.token === this.o.session.token ? this.o.session.planHashOf(j.receipt.ref) : null;
    return {
      solveId: j.solveId, receipt: j.receipt, state: j.state, stage: { ...j.stage }, latest: j.latest, terminal: j.terminal,
      allocation: j.allocation, stored: j.stored, planChangedSinceDispatch: current !== j.receipt.planHash,
    };
  }

  private cancelAll(): void {
    for (const j of this.jobs.values()) if (j.state === 'running') j.controller.abort();
  }

  private prune(): void {
    const finished = [...this.jobs.values()].filter((j) => j.state !== 'running').sort((a, b) => b.startedAt - a.startedAt);
    for (const j of finished.slice(this.keep)) this.jobs.delete(j.solveId);
  }
}
