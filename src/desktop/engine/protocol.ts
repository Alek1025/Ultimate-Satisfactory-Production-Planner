/**
 * Messages between Main and the Engine utility process (architecture.md, "Processes").
 *
 * Main -> Engine goes over the utility process's parent port, Engine -> Main over
 * `process.parentPort`. Everything is structured-clone safe.
 *
 * Solver processes: only Main can create utility processes, so the Engine's solver port asks
 * Main to fork one (`solver-spawn`). Main connects the new process to the Engine with a
 * MessageChannelMain (`solver-port`, carrying the Engine's end), so solve traffic goes straight
 * between Engine and solver. Main reports the process's exit (`solver-exit`) and kills it on
 * request (`solver-kill`). The Engine's solver host keeps the watchdog, warm spare and
 * cancel-by-kill semantics of M0.
 */
import type { JsonObject } from '../../project/canonical';
import type { SolveEvent, SolveSpec } from '../../solver/port';
import type { WorldState } from '../../world/types';
import type { NetworkView } from '../../planning/types';
import type { CheckFinding, DispatchReceipt, PlanCatalog } from '../contract';
import type { CompiledForDispatch } from './planning-adapter';

/** Arguments of `importWorld` in src/world (paths already checked by Main). */
export interface ImportWorldArgs {
  docsPath?: string;
  savePath?: string;
  catalogPath?: string;
  expectedCatalogHash?: string;
  /** Raw manual entries; the world module validates them. */
  manual?: unknown;
}

/** A source file a snapshot was composed from, as Main stored it. */
export interface SourceRef { path: string; name: string; sha256: string | null }
export interface SnapshotSources { docs: SourceRef | null; save: SourceRef | null; catalog: SourceRef | null }

/**
 * The plan as captured by Main at dispatch. Everything the fingerprint covers is in here (or in the
 * files the sources name, which the Engine re-reads and checks against their SHA-256).
 */
export interface PlanCapture {
  ref: string;
  baseRevision: string;
  pendingAtDispatch: number;
  planHash: string;
  worldBase: string;
  charter: JsonObject;
  network: JsonObject;
  world: WorldState;
  sources: SnapshotSources;
  /** Phase to compile (null: the charter's active phase). */
  phase: string | null;
  dispatchedAt: string;
}

/** For catalog: only the snapshot is needed. */
export interface SnapshotCapture {
  snapshotId: string;
  world: WorldState;
  sources: SnapshotSources;
}

export interface CompileReply {
  receipt: DispatchReceipt;
  /** `compiled.spec` is what gets solved. */
  compiled: CompiledForDispatch;
  /** Display names by ClassName for the explanation text (not part of the fingerprint). */
  labels: Record<string, string>;
}

export interface CheckReply {
  findings: CheckFinding[];
}

export interface EngineMethods {
  importWorld: { args: ImportWorldArgs; result: WorldState };
  /** Compile a captured plan and take its fingerprint (Draft allocation dispatch). */
  compile: { args: PlanCapture; result: CompileReply };
  /** Check plan: caps and circuits, no LP. */
  check: { args: PlanCapture; result: CheckReply };
  /** Atlas overlay data, no LP. */
  describe: { args: PlanCapture; result: NetworkView };
  /** Names and unlocks for the Charter pickers. */
  catalog: { args: SnapshotCapture; result: PlanCatalog };
  /** Liveness probe; returns the Engine's pid. */
  ping: { args: Record<string, never>; result: { pid: number } };
}
export type EngineMethod = keyof EngineMethods;

export interface EngineFailure {
  /** One of contract.ts's ErrorCode values. */
  code: string;
  message: string;
  detail?: Record<string, unknown>;
}

export interface SolverStatusReport {
  state: 'starting' | 'ready' | 'failed' | 'stopped';
  processes: number;
  spareReady: boolean;
}

export type MainToEngine =
  | { t: 'call'; id: number; method: EngineMethod; args: unknown }
  | { t: 'solve'; id: number; spec: SolveSpec; timeoutMs?: number; labels?: Record<string, string> }
  | { t: 'solve-cancel'; id: number }
  /** Carries the Engine's end of the new solver process's channel in `ports[0]`. */
  | { t: 'solver-port'; procId: number }
  | { t: 'solver-exit'; procId: number; code: number | null }
  | { t: 'shutdown' };

export type EngineToMain =
  | { t: 'ready'; pid: number }
  | { t: 'reply'; id: number; ok: true; value: unknown }
  | { t: 'reply'; id: number; ok: false; error: EngineFailure }
  | { t: 'solve-event'; id: number; event: SolveEvent }
  | { t: 'solve-end'; id: number }
  | { t: 'solver-status'; status: SolverStatusReport }
  | { t: 'solver-spawn'; procId: number; env: Record<string, string> }
  | { t: 'solver-kill'; procId: number };

/** Main -> solver process, sent once after fork; `ports[0]` is the solver's end of the channel. */
export type MainToSolver = { t: 'connect' };

const ENGINE_TAGS = new Set(['ready', 'reply', 'solve-event', 'solve-end', 'solver-status', 'solver-spawn', 'solver-kill']);
const MAIN_TAGS = new Set(['call', 'solve', 'solve-cancel', 'solver-port', 'solver-exit', 'shutdown']);

export function isEngineMessage(m: unknown): m is EngineToMain {
  return !!m && typeof m === 'object' && ENGINE_TAGS.has((m as { t?: unknown }).t as string);
}
export function isMainMessage(m: unknown): m is MainToEngine {
  return !!m && typeof m === 'object' && MAIN_TAGS.has((m as { t?: unknown }).t as string);
}

/** Bundle names next to main.js (electron-vite `main` build inputs). */
export const ENTRY = {
  engine: 'engine.js',
  solver: 'solver.js',
  solverThread: 'solver-thread.js',
} as const;
