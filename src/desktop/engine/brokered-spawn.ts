/**
 * Engine side of solver process creation. The Engine's `createProcessSolverPort` gets this as
 * its `spawn`: each call asks Main to fork a solver utility process, and the returned handle
 * talks to it over the MessagePort Main sends back. Messages sent before the port arrives are
 * queued. It also tracks which processes are ready and idle, for the solver status display.
 */
import type { SolverProcessHandle, SpawnSolverProcess } from '../../solver/process/host';
import type { HostToChild } from '../../solver/process/protocol';
import type { EngineToMain, SolverStatusReport } from './protocol';

/** The slice of Electron's MessagePortMain used here (tests pass a fake). */
export interface PortLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (e: { data: unknown }) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  start(): void;
  close(): void;
}

interface BrokeredProc {
  procId: number;
  port: PortLike | null;
  queue: HostToChild[];
  messageListeners: ((m: unknown) => void)[];
  exitListeners: ((code: number | null, signal: string | null) => void)[];
  ready: boolean;
  busy: boolean;
  dead: boolean;
}

export interface BrokeredSpawn {
  spawn: SpawnSolverProcess;
  /** Main delivered the Engine's end of process `procId`'s channel. */
  attachPort(procId: number, port: PortLike | undefined): void;
  /** Main reports that process `procId` exited (or failed to fork: code null). */
  exited(procId: number, code: number | null): void;
  status(): SolverStatusReport;
  /** Called whenever `status()` changes. */
  onStatus(listener: (status: SolverStatusReport) => void): void;
  /** The port was closed: no more processes. */
  stop(): void;
}

export function createBrokeredSpawn(post: (m: EngineToMain) => void): BrokeredSpawn {
  const procs = new Map<number, BrokeredProc>();
  const statusListeners: ((s: SolverStatusReport) => void)[] = [];
  let nextId = 1;
  let lastFailedBeforeReady = false;
  let stopped = false;
  let lastStatus = '';

  const status = (): SolverStatusReport => {
    const live = [...procs.values()].filter((p) => !p.dead);
    const anyReady = live.some((p) => p.ready);
    return {
      state: stopped ? 'stopped' : anyReady ? 'ready' : live.length > 0 ? 'starting' : lastFailedBeforeReady ? 'failed' : 'stopped',
      processes: live.length,
      spareReady: live.some((p) => p.ready && !p.busy),
    };
  };
  const changed = () => {
    const s = status();
    const key = JSON.stringify(s);
    if (key === lastStatus) return;
    lastStatus = key;
    for (const l of statusListeners) l(s);
  };

  const spawn: SpawnSolverProcess = (env) => {
    if (stopped) throw new Error('solver processes are stopped');
    const p: BrokeredProc = {
      procId: nextId++, port: null, queue: [], messageListeners: [], exitListeners: [], ready: false, busy: false, dead: false,
    };
    procs.set(p.procId, p);
    post({ t: 'solver-spawn', procId: p.procId, env });
    changed();
    const handle: SolverProcessHandle = {
      send: (m) => {
        if (p.dead) return;
        if (m.t === 'solve') { p.busy = true; changed(); }
        if (p.port) p.port.postMessage(m); else p.queue.push(m);
      },
      onMessage: (l) => { p.messageListeners.push(l); },
      onExit: (l) => { p.exitListeners.push(l); },
      kill: () => {
        if (p.dead) return;
        post({ t: 'solver-kill', procId: p.procId });
        // Main reports the exit; until then nothing more goes to the process.
        p.port?.close();
        p.port = null;
        p.queue = [];
      },
    };
    return handle;
  };

  return {
    spawn,
    attachPort(procId, port) {
      const p = procs.get(procId);
      if (!port) return;
      if (!p || p.dead) { port.close(); return; }
      p.port = port;
      port.on('message', (e) => {
        const m = e.data as { t?: unknown } | null;
        if (m && typeof m === 'object') {
          if (m.t === 'ready') { p.ready = true; changed(); }
          if (m.t === 'final' || m.t === 'failed') { p.busy = false; changed(); }
        }
        for (const l of p.messageListeners) l(e.data);
      });
      port.start();
      for (const m of p.queue.splice(0)) port.postMessage(m);
    },
    exited(procId, code) {
      const p = procs.get(procId);
      if (!p || p.dead) return;
      p.dead = true;
      procs.delete(procId);
      lastFailedBeforeReady = !p.ready;
      p.port?.close();
      for (const l of p.exitListeners) l(code, null);
      changed();
    },
    status,
    onStatus(l) { statusListeners.push(l); },
    stop() {
      stopped = true;
      changed();
    },
  };
}
