/**
 * Solver utility process entry (bundled as solver.js next to main.js). Main forks it for the
 * Engine and then sends `{t: 'connect'}` with the solver's end of a MessageChannelMain; all
 * solve traffic goes over that port, straight to the Engine. HiGHS runs on a worker thread
 * (solver-thread.js, from src/solver/process/thread.ts) so heartbeats keep flowing.
 */
import type { ParentPort } from 'electron';
import { BEAT_ENV, FAULTS_ENV, HEAP_ENV } from '../solver/process/protocol';
import { ENTRY, type MainToSolver } from './engine/protocol';
import { runSolverRelay } from './solver/relay';

const parent: ParentPort | undefined = process.parentPort;
if (!parent) {
  console.error('solver must run as an Electron utility process');
  process.exit(2);
}

const heapMb = Number(process.env[HEAP_ENV]) || undefined;

parent.once('message', (e) => {
  const m = e.data as MainToSolver | null;
  const port = e.ports[0];
  if (!m || m.t !== 'connect' || !port) process.exit(2);
  runSolverRelay({
    send: (msg) => port.postMessage(msg),
    onMessage: (l) => { port.on('message', (ev) => l(ev.data)); },
    onClose: (l) => { port.on('close', l); },
  }, {
    threadUrl: new URL(`./${ENTRY.solverThread}`, import.meta.url),
    beatMs: Number(process.env[BEAT_ENV]) || 500,
    faultsAllowed: process.env[FAULTS_ENV] === '1',
    ...(heapMb ? { heapMb } : {}),
  });
  port.start();
});
