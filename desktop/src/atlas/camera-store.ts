// Map camera and cursor live outside React (architecture: "Map camera and cursor state live
// outside React"), so panning and the cursor readout never re-render components.
import type { Camera } from './geometry';

type Listener = () => void;

export class CameraStore {
  private cam: Camera | null = null;
  private cursorWorld: [number, number] | null = null;
  private readonly listeners = new Set<Listener>();
  private readonly cursorListeners = new Set<Listener>();

  get camera(): Camera | null { return this.cam; }
  set(next: Camera): void {
    this.cam = next;
    for (const l of this.listeners) l();
  }
  subscribe(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  get cursor(): [number, number] | null { return this.cursorWorld; }
  setCursor(p: [number, number] | null): void {
    this.cursorWorld = p;
    for (const l of this.cursorListeners) l();
  }
  subscribeCursor(l: Listener): () => void {
    this.cursorListeners.add(l);
    return () => this.cursorListeners.delete(l);
  }
}

/** One camera per map surface. The Atlas camera survives switching screens. */
export const atlasCamera = new CameraStore();
