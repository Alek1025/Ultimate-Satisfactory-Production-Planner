/**
 * Which files the renderer may name. The renderer is sandboxed and treated as untrusted, so
 * Main reads only paths that came from Main itself this session: a dialog the player answered,
 * the save watcher, the install locator, or the sources recorded in a project the player opened.
 */
import path from 'node:path';
import { normalize } from './settings';

export class FileAccess {
  private readonly files = new Set<string>();
  private readonly folders = new Set<string>();

  grantFile(file: string): string {
    const abs = path.resolve(file);
    this.files.add(normalize(abs));
    return abs;
  }

  /** Every file below `folder` (the watched SaveGames folder). */
  grantFolder(folder: string): void {
    this.folders.add(normalize(folder));
  }

  revokeFolder(folder: string): void {
    this.folders.delete(normalize(folder));
  }

  allows(file: string): boolean {
    const key = normalize(file);
    if (this.files.has(key)) return true;
    for (const f of this.folders) {
      const rel = path.relative(f, key);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return true;
    }
    return false;
  }
}
