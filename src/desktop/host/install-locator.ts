/**
 * Finds the player's own game files in the usual places: the Docs files in a Steam library
 * (including libraries listed in libraryfolders.vdf) or an Epic install, and the default
 * SaveGames folder. Reads only the local disk; nothing is bundled or downloaded.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { InstallCandidates, PickedFile } from '../contract';

const STEAM_APP_ID = '526870';
const DOCS_REL = ['CommunityResources', 'Docs'];

export interface InstallEnv {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  home: string;
}

export function steamRoots(e: InstallEnv): string[] {
  if (e.platform === 'win32') {
    const pf86 = e.env['ProgramFiles(x86)'] ?? e.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)';
    const pf = e.env.ProgramFiles ?? e.env.PROGRAMFILES ?? 'C:\\Program Files';
    return [path.win32.join(pf86, 'Steam'), path.win32.join(pf, 'Steam')];
  }
  if (e.platform === 'linux') {
    return [path.posix.join(e.home, '.steam', 'steam'), path.posix.join(e.home, '.local', 'share', 'Steam')];
  }
  if (e.platform === 'darwin') return [path.posix.join(e.home, 'Library', 'Application Support', 'Steam')];
  return [];
}

export function epicGameDirs(e: InstallEnv): string[] {
  if (e.platform !== 'win32') return [];
  const pf = e.env.ProgramFiles ?? e.env.PROGRAMFILES ?? 'C:\\Program Files';
  return ['Satisfactory', 'SatisfactoryExperimental', 'SatisfactoryEarlyAccess'].map((d) => path.win32.join(pf, 'Epic Games', d));
}

/** Library paths from steamapps/libraryfolders.vdf (`"path" "D:\\SteamLibrary"` lines). */
export function parseLibraryFolders(vdf: string): string[] {
  const out: string[] = [];
  for (const m of vdf.matchAll(/"path"\s+"((?:[^"\\]|\\.)*)"/g)) out.push(m[1]!.replace(/\\\\/g, '\\'));
  return out;
}

export function defaultSaveFolder(e: InstallEnv): string | null {
  if (e.platform === 'win32') {
    const local = e.env.LOCALAPPDATA ?? path.win32.join(e.home, 'AppData', 'Local');
    return path.win32.join(local, 'FactoryGame', 'Saved', 'SaveGames');
  }
  if (e.platform === 'linux') {
    // Steam Play (Proton) prefix of the Windows game.
    return path.posix.join(e.home, '.steam', 'steam', 'steamapps', 'compatdata', STEAM_APP_ID, 'pfx', 'drive_c', 'users', 'steamuser',
      'AppData', 'Local', 'FactoryGame', 'Saved', 'SaveGames');
  }
  return null;
}

function gameDirs(e: InstallEnv): string[] {
  const dirs: string[] = [];
  for (const root of steamRoots(e)) {
    const libs = [root];
    try {
      libs.push(...parseLibraryFolders(readFileSync(path.join(root, 'steamapps', 'libraryfolders.vdf'), 'utf8')));
    } catch {
      // no Steam here
    }
    for (const lib of libs) dirs.push(path.join(lib, 'steamapps', 'common', 'Satisfactory'));
  }
  dirs.push(...epicGameDirs(e));
  return [...new Set(dirs.map((d) => path.resolve(d)))];
}

export function docsFilesIn(gameDir: string): PickedFile[] {
  const dir = path.join(gameDir, ...DOCS_REL);
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.json'));
  } catch {
    return [];
  }
  // en-US first, then by name: a fact about the file, used only for ordering.
  names.sort((a, b) => (a === 'en-US.json' ? -1 : b === 'en-US.json' ? 1 : a.localeCompare(b)));
  const out: PickedFile[] = [];
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const st = statSync(file);
      if (st.isFile()) out.push({ kind: 'docs', path: file, name, sizeBytes: st.size, modifiedAt: st.mtime.toISOString() });
    } catch {
      // vanished
    }
  }
  return out;
}

export function locateInstall(e: InstallEnv): InstallCandidates {
  const docs = gameDirs(e).flatMap((d) => (existsSync(d) ? docsFilesIn(d) : []));
  return { docs, saveFolder: defaultSaveFolder(e) };
}
