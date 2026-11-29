// A solver process for tests: the desktop relay over Node IPC instead of an Electron port,
// with the real HiGHS thread from src/solver/process/thread.ts.
import { runSolverRelay } from '../../../src/desktop/solver/relay';
import { BEAT_ENV, FAULTS_ENV, HEAP_ENV } from '../../../src/solver/process/protocol';

if (!process.send) process.exit(2);
const heapMb = Number(process.env[HEAP_ENV]) || undefined;
runSolverRelay({
  send: (m) => { if (process.connected) process.send!(m); },
  onMessage: (l) => { process.on('message', l); },
  onClose: (l) => { process.on('disconnect', l); },
}, {
  threadUrl: new URL('../../../src/solver/process/thread.ts', import.meta.url),
  beatMs: Number(process.env[BEAT_ENV]) || 500,
  faultsAllowed: process.env[FAULTS_ENV] === '1',
  ...(heapMb ? { heapMb } : {}),
});
