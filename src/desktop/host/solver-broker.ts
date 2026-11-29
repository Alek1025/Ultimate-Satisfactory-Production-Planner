/**
 * Main side of solver process creation (see engine/protocol.ts). Only Main can fork utility
 * processes, so it forks each solver process the Engine asks for, connects it to the Engine
 * with a fresh message channel, reports its exit and kills it on request. One broker serves one
 * Engine process; when that Engine dies, `dispose()` kills its solver processes.
 */
import type { MainToEngine, MainToSolver } from '../engine/protocol';

export interface SolverChild<P> {
  postMessage(message: MainToSolver, transfer: P[]): void;
  onExit(listener: (code: number | null) => void): void;
  kill(): void;
}

export interface SolverBrokerDeps<P> {
  fork(env: Record<string, string>): SolverChild<P>;
  channel(): { port1: P; port2: P };
  toEngine(message: MainToEngine, transfer?: P[]): void;
}

export class SolverBroker<P> {
  private readonly children = new Map<number, SolverChild<P>>();
  private disposed = false;

  constructor(private readonly deps: SolverBrokerDeps<P>) {}

  spawn(procId: number, env: Record<string, string>): void {
    if (this.disposed) return;
    let child: SolverChild<P>;
    try {
      child = this.deps.fork(env);
    } catch {
      this.deps.toEngine({ t: 'solver-exit', procId, code: null });
      return;
    }
    this.children.set(procId, child);
    child.onExit((code) => {
      if (this.children.get(procId) !== child) return;
      this.children.delete(procId);
      if (!this.disposed) this.deps.toEngine({ t: 'solver-exit', procId, code });
    });
    const { port1, port2 } = this.deps.channel();
    child.postMessage({ t: 'connect' }, [port2]);
    this.deps.toEngine({ t: 'solver-port', procId }, [port1]);
  }

  kill(procId: number): void {
    this.children.get(procId)?.kill();
  }

  get count(): number {
    return this.children.size;
  }

  dispose(): void {
    this.disposed = true;
    for (const c of this.children.values()) c.kill();
    this.children.clear();
  }
}
