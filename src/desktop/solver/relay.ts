/**
 * The solver process's main thread, independent of how it talks to its host.
 *
 * Same job and messages as M0's `src/solver/process/child.ts` (which is bound to Node's
 * `process.send`): relay solve jobs to the HiGHS thread (`src/solver/process/thread.ts`), send a
 * heartbeat with resident memory every `beatMs`, and report a dead HiGHS thread. In the desktop
 * app the transport is an Electron MessagePortMain connected straight to the Engine; tests drive
 * it over Node IPC.
 */
import { Worker } from 'node:worker_threads';
import { isOutOfMemory } from '../../solver/errors';
import type { ChildToHost, Fault, HostToChild, ThreadToChild } from '../../solver/process/protocol';

export interface RelayTransport {
  send(message: ChildToHost): void;
  onMessage(listener: (message: unknown) => void): void;
  /** The host went away (port closed or IPC disconnected). */
  onClose(listener: () => void): void;
}

export interface RelayOptions {
  /** The HiGHS thread module (thread.ts from source, solver-thread.js when bundled). */
  threadUrl: URL;
  beatMs: number;
  faultsAllowed: boolean;
  /** JS heap cap for the HiGHS thread, MB. */
  heapMb?: number;
  /** Ends the process. Injected so tests of the relay can observe it. */
  exit?: (code: number) => void;
}

const rssMb = () => process.memoryUsage.rss() / 2 ** 20;

export function runSolverRelay(transport: RelayTransport, o: RelayOptions): void {
  const exit = o.exit ?? ((code: number) => process.exit(code));
  const send = transport.send.bind(transport);
  transport.onClose(() => exit(0));

  const thread = new Worker(o.threadUrl, o.heapMb ? { resourceLimits: { maxOldGenerationSizeMb: o.heapMb } } : {});
  let current: { id: number; fault: Fault | undefined; stages: number } | null = null;

  setInterval(() => send({ t: 'beat', rssMb: rssMb() }), o.beatMs).unref();
  send({ t: 'beat', rssMb: rssMb() });

  const hogs: Buffer[] = [];
  const processFault = (fault: Fault | undefined, stagesDone: number): void => {
    if (!fault || fault.afterStage !== stagesDone) return;
    switch (fault.kind) {
      case 'crash': exit(70); break;
      case 'hang': for (;;) { /* wedge the main thread: no more heartbeats */ }
      case 'oom': {
        const target = (o.heapMb ?? 2048) + 256;
        while (rssMb() < target) hogs.push(Buffer.alloc(64 * 2 ** 20, 1));
        send({ t: 'beat', rssMb: rssMb() });
        break;
      }
      default: break; // thread faults are injected by the thread
    }
  };

  thread.on('message', (m: ThreadToChild) => {
    switch (m.t) {
      case 'ready': send(m); break;
      case 'started':
        send(m);
        if (current?.id === m.id) processFault(current.fault, 0);
        break;
      case 'stage':
        send(m);
        if (current?.id === m.id) { current.stages = m.stage.index; processFault(current.fault, current.stages); }
        break;
      case 'final':
      case 'failed':
        if (current?.id === m.id) current = null;
        send(m);
        if (m.t === 'failed' && m.code === 'spawn-failed') setTimeout(() => exit(1), 50);
        break;
    }
  });

  const threadDied = (code: 'crash' | 'out-of-memory', message: string) => {
    send({ t: 'failed', id: current?.id ?? null, code, message });
    setTimeout(() => exit(1), 50);
  };
  thread.on('error', (e) => threadDied(isOutOfMemory(e) ? 'out-of-memory' : 'crash', `Solver thread failed: ${e.message}`));
  thread.on('exit', (code) => threadDied('crash', `Solver thread exited with code ${code}.`));

  transport.onMessage((raw) => {
    const m = raw as HostToChild | null;
    if (!m || typeof m !== 'object' || m.t !== 'solve') return;
    const fault = o.faultsAllowed ? m.job.fault : undefined;
    current = { id: m.job.id, fault, stages: 0 };
    const job = { ...m.job };
    if (fault) job.fault = fault; else delete job.fault;
    thread.postMessage({ t: 'solve', job });
  });
}
