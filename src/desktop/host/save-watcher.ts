/**
 * SaveGamesWatcher (architecture.md, "Processes": Main). Follows the SaveGames folder and
 * reports save files as facts: the list of saves, and `save-detected` once a new or rewritten
 * `.sav` has stopped changing (same size and mtime for `stableMs`). It never imports anything.
 *
 * Layout followed: `<folder>/*.sav` and `<folder>/<account id>/*.sav`. A missing folder is
 * rechecked every `pollMs`; a periodic rescan catches events fs.watch missed.
 */
import { existsSync, readdirSync, statSync, watch as fsWatch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import type { DetectedSave, WatcherStatus } from '../contract';

export interface SaveWatcherOptions {
  folder: string | null;
  stableMs?: number;
  pollMs?: number;
  maxSaves?: number;
  onStatus?: (status: WatcherStatus) => void;
  onDetected?: (save: DetectedSave) => void;
  /** Injectable for tests. */
  watch?: (folder: string, listener: (filename: string | null) => void) => Pick<FSWatcher, 'close' | 'on'>;
}

interface Sample { size: number; mtimeMs: number }

const isSave = (name: string) => name.toLowerCase().endsWith('.sav');

export class SaveWatcher {
  private folder: string | null;
  private state: WatcherStatus['state'] = 'off';
  private message: string | null = null;
  private readonly saves = new Map<string, DetectedSave>();
  private readonly pending = new Map<string, { sample: Sample | null; timer: ReturnType<typeof setTimeout> }>();
  private watcher: Pick<FSWatcher, 'close' | 'on'> | null = null;
  private poll: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private readonly stableMs: number;
  private readonly pollMs: number;
  private readonly maxSaves: number;

  constructor(private readonly o: SaveWatcherOptions) {
    this.folder = o.folder;
    this.stableMs = o.stableMs ?? 2000;
    this.pollMs = o.pollMs ?? 10_000;
    this.maxSaves = o.maxSaves ?? 500;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.attach();
    this.poll = setInterval(() => this.tick(), this.pollMs);
    this.poll.unref?.();
  }

  stop(): void {
    this.running = false;
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
    this.detach();
  }

  setFolder(folder: string | null): void {
    this.detach();
    this.folder = folder;
    this.saves.clear();
    if (this.running) this.attach();
    else this.setState(folder ? 'missing' : 'off', null);
  }

  get currentFolder(): string | null {
    return this.folder;
  }

  status(): WatcherStatus {
    const saves = [...this.saves.values()].sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt) || a.path.localeCompare(b.path));
    return { folder: this.folder, state: this.state, message: this.message, saves: saves.slice(0, this.maxSaves) };
  }

  // ------------------------------------------------------------------ internals

  private setState(state: WatcherStatus['state'], message: string | null): void {
    this.state = state;
    this.message = message;
    this.o.onStatus?.(this.status());
  }

  private attach(): void {
    const folder = this.folder;
    if (!folder) { this.setState('off', null); return; }
    if (!existsSync(folder)) { this.setState('missing', null); return; }
    try {
      const watch = this.o.watch ?? ((f, l) => fsWatch(f, { recursive: true, persistent: false }, (_e, name) => l(name === null ? null : String(name))));
      this.watcher = watch(folder, (name) => this.onEvent(name));
      this.watcher.on('error', () => {
        // Usually the folder was deleted or renamed: go back to waiting for it.
        this.detach();
        this.saves.clear();
        this.setState(existsSync(folder) ? 'error' : 'missing', existsSync(folder) ? 'The folder could not be watched.' : null);
      });
    } catch (e) {
      this.setState('error', `The folder could not be watched: ${(e as Error).message}`);
      return;
    }
    for (const file of this.scan(folder)) this.record(file, false);
    this.setState('watching', null);
  }

  private detach(): void {
    this.watcher?.close();
    this.watcher = null;
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
  }

  private tick(): void {
    if (!this.running || !this.folder) return;
    if (!this.watcher) {
      if (existsSync(this.folder)) this.attach();
      return;
    }
    // Catch anything fs.watch missed: new, changed or removed files.
    const seen = new Set<string>();
    for (const file of this.scan(this.folder)) {
      seen.add(file);
      const known = this.saves.get(file);
      let st: Sample | null = null;
      try { const s = statSync(file); st = { size: s.size, mtimeMs: s.mtimeMs }; } catch { /* gone */ }
      if (!known || !st || known.sizeBytes !== st.size || Date.parse(known.modifiedAt) !== Math.trunc(st.mtimeMs)) this.check(file);
    }
    for (const file of [...this.saves.keys()]) if (!seen.has(file)) this.check(file);
  }

  /** `.sav` files directly in the folder and one level down. */
  private scan(folder: string): string[] {
    const out: string[] = [];
    let entries: import('node:fs').Dirent[];
    try { entries = readdirSync(folder, { withFileTypes: true }); } catch { return out; }
    for (const e of entries) {
      const p = path.join(folder, e.name);
      if (e.isFile() && isSave(e.name)) out.push(p);
      else if (e.isDirectory()) {
        try {
          for (const f of readdirSync(p, { withFileTypes: true })) if (f.isFile() && isSave(f.name)) out.push(path.join(p, f.name));
        } catch { /* unreadable sub-folder */ }
      }
    }
    return out;
  }

  private onEvent(name: string | null): void {
    if (!this.folder) return;
    if (name === null) { this.tick(); return; }
    if (!isSave(name)) return;
    const file = path.join(this.folder, name);
    // Only the two levels the game uses.
    if (path.relative(this.folder, file).split(path.sep).length > 2) return;
    this.check(file);
  }

  /** Wait until the file has stopped changing, then record it (or drop it if it is gone). */
  private check(file: string): void {
    const prev = this.pending.get(file);
    if (prev) clearTimeout(prev.timer);
    const sample = this.sample(file);
    const timer = setTimeout(() => this.settle(file), this.stableMs);
    timer.unref?.();
    this.pending.set(file, { sample, timer });
  }

  private sample(file: string): Sample | null {
    try {
      const s = statSync(file);
      return s.isFile() ? { size: s.size, mtimeMs: s.mtimeMs } : null;
    } catch {
      return null;
    }
  }

  private settle(file: string): void {
    const p = this.pending.get(file);
    if (!p) return;
    const now = this.sample(file);
    if (now === null) {
      this.pending.delete(file);
      if (this.saves.delete(file)) this.o.onStatus?.(this.status());
      return;
    }
    if (!p.sample || p.sample.size !== now.size || p.sample.mtimeMs !== now.mtimeMs) {
      this.check(file);
      return;
    }
    this.pending.delete(file);
    const known = this.saves.get(file);
    if (known && known.sizeBytes === now.size && Date.parse(known.modifiedAt) === Math.trunc(now.mtimeMs)) return;
    const save = this.record(file, true);
    if (save) this.o.onStatus?.(this.status());
  }

  private record(file: string, announce: boolean): DetectedSave | null {
    let st;
    try { st = statSync(file); } catch { return null; }
    const rel = path.relative(this.folder!, path.dirname(file));
    const save: DetectedSave = {
      path: file,
      name: path.basename(file).replace(/\.sav$/i, ''),
      folder: rel === '' ? null : rel,
      sizeBytes: st.size,
      modifiedAt: new Date(Math.trunc(st.mtimeMs)).toISOString(),
    };
    this.saves.set(file, save);
    if (announce) this.o.onDetected?.(save);
    return save;
  }
}
