// The SaveGames watcher and the install locator, on real folders.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DetectedSave, WatcherStatus } from '../../src/desktop/contract';
import { defaultSaveFolder, locateInstall, parseLibraryFolders } from '../../src/desktop/host/install-locator';
import { SaveWatcher } from '../../src/desktop/host/save-watcher';
import { tempDir, waitFor } from './support';

describe('save watcher', () => {
  let tmp: ReturnType<typeof tempDir>;
  let detected: DetectedSave[];
  let statuses: WatcherStatus[];
  let watcher: SaveWatcher;
  const start = (folder: string | null) => {
    watcher = new SaveWatcher({ folder, stableMs: 60, pollMs: 80, onDetected: (s) => detected.push(s), onStatus: (s) => statuses.push(s) });
    watcher.start();
    return watcher;
  };
  beforeEach(() => { tmp = tempDir(); detected = []; statuses = []; });
  afterEach(() => { watcher?.stop(); tmp.cleanup(); });

  it('lists existing saves without announcing them, newest first, two levels deep', () => {
    const root = path.join(tmp.dir, 'SaveGames');
    mkdirSync(path.join(root, '7656', 'deeper'), { recursive: true });
    writeFileSync(path.join(root, '7656', 'old.sav'), 'a');
    writeFileSync(path.join(root, 'top.sav'), 'b');
    writeFileSync(path.join(root, '7656', 'notes.txt'), 'c');
    writeFileSync(path.join(root, '7656', 'deeper', 'ignored.sav'), 'd');
    const w = start(root);
    expect(w.status().state).toBe('watching');
    expect(w.status().saves.map((s) => s.name).sort()).toEqual(['old', 'top']);
    expect(w.status().saves.find((s) => s.name === 'old')!.folder).toBe('7656');
    expect(detected).toEqual([]);
  });

  it('announces a new save once it has stopped changing, and again when rewritten', async () => {
    const root = path.join(tmp.dir, 'SaveGames');
    mkdirSync(path.join(root, '7656'), { recursive: true });
    start(root);
    const file = path.join(root, '7656', 'Autosave_0.sav');
    writeFileSync(file, 'first');
    await waitFor(() => detected.length === 1, 5000, 'first detection');
    expect(detected[0]).toMatchObject({ name: 'Autosave_0', folder: '7656', sizeBytes: 5 });
    await new Promise((r) => setTimeout(r, 200));
    expect(detected).toHaveLength(1);
    writeFileSync(file, 'second write');
    await waitFor(() => detected.length === 2, 5000, 'second detection');
    expect(detected[1]!.sizeBytes).toBe(12);
    rmSync(file);
    await waitFor(() => watcher.status().saves.length === 0, 5000, 'removal');
  });

  it('waits for a missing folder and starts watching when it appears', async () => {
    const root = path.join(tmp.dir, 'NotYet');
    const w = start(root);
    expect(w.status().state).toBe('missing');
    mkdirSync(root);
    await waitFor(() => w.status().state === 'watching', 5000, 'folder to appear');
    writeFileSync(path.join(root, 'a.sav'), 'x');
    await waitFor(() => detected.length === 1, 5000, 'detection');
  });

  it('is off without a folder', () => {
    expect(start(null).status()).toEqual({ folder: null, state: 'off', message: null, saves: [] });
  });
});

describe('install locator', () => {
  let tmp: ReturnType<typeof tempDir>;
  beforeEach(() => { tmp = tempDir(); });
  afterEach(() => tmp.cleanup());

  it('parses Steam library folders', () => {
    const vdf = '"libraryfolders"\n{\n\t"0"\n\t{\n\t\t"path"\t\t"C:\\\\Program Files (x86)\\\\Steam"\n\t}\n\t"1"\n\t{\n\t\t"path"\t\t"D:\\\\SteamLibrary"\n\t}\n}';
    expect(parseLibraryFolders(vdf)).toEqual(['C:\\Program Files (x86)\\Steam', 'D:\\SteamLibrary']);
  });

  it('finds Docs files in a second Steam library, en-US first', () => {
    const pf86 = path.join(tmp.dir, 'pf86');
    const steam = path.join(pf86, 'Steam');
    const lib = path.join(tmp.dir, 'lib');
    mkdirSync(path.join(steam, 'steamapps'), { recursive: true });
    writeFileSync(path.join(steam, 'steamapps', 'libraryfolders.vdf'), `"libraryfolders" { "1" { "path" "${lib.replace(/\\/g, '\\\\')}" } }`);
    const docs = path.join(lib, 'steamapps', 'common', 'Satisfactory', 'CommunityResources', 'Docs');
    mkdirSync(docs, { recursive: true });
    writeFileSync(path.join(docs, 'da.json'), '[]');
    writeFileSync(path.join(docs, 'en-US.json'), '[]');
    const found = locateInstall({ platform: process.platform, env: { 'ProgramFiles(x86)': pf86, ProgramFiles: path.join(tmp.dir, 'pf'), LOCALAPPDATA: tmp.dir }, home: tmp.dir });
    if (process.platform === 'win32') {
      expect(found.docs.map((d) => d.name)).toEqual(['en-US.json', 'da.json']);
      expect(found.saveFolder).toBe(path.join(tmp.dir, 'FactoryGame', 'Saved', 'SaveGames'));
    } else {
      expect(found.docs).toEqual([]);
    }
  });

  it('knows the default SaveGames folder per platform', () => {
    expect(defaultSaveFolder({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\p\\AppData\\Local' }, home: 'C:\\Users\\p' }))
      .toBe('C:\\Users\\p\\AppData\\Local\\FactoryGame\\Saved\\SaveGames');
    expect(defaultSaveFolder({ platform: 'linux', env: {}, home: '/home/p' })).toContain('/compatdata/526870/');
    expect(defaultSaveFolder({ platform: 'darwin', env: {}, home: '/Users/p' })).toBeNull();
  });
});
