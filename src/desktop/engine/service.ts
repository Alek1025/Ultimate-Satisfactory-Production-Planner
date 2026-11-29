/**
 * The Engine utility process's message handling, independent of Electron (engine.ts wires it
 * to `process.parentPort`). It runs World imports off the Main thread and owns the solver port.
 */
import type { SolverPort } from '../../solver/port';
import type { BrokeredSpawn, PortLike } from './brokered-spawn';
import { EngineFault, type PlanningHost } from './planning-host';
import type { EngineFailure, EngineMethods, EngineToMain, ImportWorldArgs, MainToEngine } from './protocol';
import { isMainMessage } from './protocol';

export interface EngineDeps {
  importWorld(args: ImportWorldArgs): Promise<unknown>;
  /** Compile, check, describe and catalog (M2). Without it those calls fail with ENGINE_UNAVAILABLE. */
  planning?: PlanningHost;
  solver: SolverPort;
  broker: BrokeredSpawn;
  exit?: (code: number) => void;
}

export interface EngineService {
  handle(message: unknown, ports?: readonly PortLike[]): void;
}

/**
 * Map an importer (`WorldImportError`: code + source) or file-system error to a contract
 * ErrorCode, keeping the original code and failing input in `detail`.
 */
export function toEngineFailure(e: unknown): EngineFailure {
  if (e instanceof EngineFault) return { code: e.code, message: e.message, ...(e.detail ? { detail: e.detail } : {}) };
  const err = e as { code?: unknown; name?: unknown; message?: unknown; source?: unknown } | null;
  const message = typeof err?.message === 'string' ? err.message : String(e);
  const code = typeof err?.code === 'string' ? err.code : undefined;
  const detail: Record<string, unknown> = {};
  if (code) detail.code = code;
  if (typeof err?.source === 'string') detail.source = err.source;
  if (typeof err?.name === 'string' && err.name !== 'Error') detail.name = err.name;
  const extra = Object.keys(detail).length > 0 ? { detail } : {};
  if (code === 'catalog-hash-mismatch') return { code: 'CATALOG_HASH_MISMATCH', message, ...extra };
  if (code === 'file-not-found' || code === 'read-failed' || (code && /^E[A-Z]+$/.test(code))) return { code: 'FILE', message, ...extra };
  return { code: 'IMPORT', message, ...extra };
}

type PlanningMethod = 'compile' | 'check' | 'describe' | 'catalog';
const PLANNING_METHODS = new Set<string>(['compile', 'check', 'describe', 'catalog']);

export function createEngineService(post: (m: EngineToMain) => void, deps: EngineDeps): EngineService {
  const solves = new Map<number, AbortController>();
  const planningCall = (method: PlanningMethod, args: unknown): Promise<unknown> => {
    const host = deps.planning;
    if (!host) return Promise.reject(new EngineFault('ENGINE_UNAVAILABLE', 'This Engine has no planning module.'));
    switch (method) {
      case 'compile': return host.compile(args as EngineMethods['compile']['args']);
      case 'check': return host.check(args as EngineMethods['check']['args']);
      case 'describe': return host.describe(args as EngineMethods['describe']['args']);
      case 'catalog': return host.catalog(args as EngineMethods['catalog']['args']);
    }
  };
  deps.broker.onStatus((status) => post({ t: 'solver-status', status }));

  const reply = async (id: number, run: () => Promise<unknown>) => {
    try {
      post({ t: 'reply', id, ok: true, value: await run() });
    } catch (e) {
      post({ t: 'reply', id, ok: false, error: toEngineFailure(e) });
    }
  };

  const solve = async (m: Extract<MainToEngine, { t: 'solve' }>) => {
    const ac = new AbortController();
    solves.set(m.id, ac);
    try {
      const call = {
        signal: ac.signal,
        ...(m.timeoutMs !== undefined ? { timeoutMs: m.timeoutMs } : {}),
        ...(m.labels ? { labels: m.labels } : {}),
      };
      for await (const event of deps.solver.solve(m.spec, call)) post({ t: 'solve-event', id: m.id, event });
    } catch (e) {
      post({
        t: 'solve-event', id: m.id,
        event: { type: 'engine-error', code: 'crash', message: `Solve failed in the Engine: ${(e as Error)?.message ?? String(e)}`, stage: { done: 0, total: 0 } },
      });
    } finally {
      solves.delete(m.id);
      post({ t: 'solve-end', id: m.id });
    }
  };

  return {
    handle(message, ports = []) {
      if (!isMainMessage(message)) return;
      const m = message;
      switch (m.t) {
        case 'call':
          if (m.method === 'importWorld') void reply(m.id, () => deps.importWorld(m.args as ImportWorldArgs));
          else if (m.method === 'ping') void reply(m.id, async () => ({ pid: process.pid }));
          else if (PLANNING_METHODS.has(m.method)) void reply(m.id, () => planningCall(m.method as PlanningMethod, m.args));
          else post({ t: 'reply', id: m.id, ok: false, error: { code: 'BAD_REQUEST', message: `unknown engine method ${String(m.method)}` } });
          break;
        case 'solve': void solve(m); break;
        case 'solve-cancel': solves.get(m.id)?.abort(); break;
        case 'solver-port': deps.broker.attachPort(m.procId, ports[0]); break;
        case 'solver-exit': deps.broker.exited(m.procId, m.code); break;
        case 'shutdown':
          for (const ac of solves.values()) ac.abort();
          void deps.solver.close().finally(() => {
            deps.broker.stop();
            (deps.exit ?? ((c: number) => process.exit(c)))(0);
          });
          break;
      }
    },
  };
}
