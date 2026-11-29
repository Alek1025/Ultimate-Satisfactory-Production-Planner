// The renderer-facing surface: contract consistency, the router's validation and error
// envelopes, and the handlers behind each request (with fake dialogs).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, REQUEST_NAMES } from '../../src/desktop/channels';
import { AppEvent, requests, type FileKind, type IpcResult, type RequestName, type RequestOf, type ResponseOf } from '../../src/desktop/contract';
import { AllocationService } from '../../src/desktop/host/allocation-service';
import { FileAccess } from '../../src/desktop/host/file-access';
import { createHandlers, type Dialogs } from '../../src/desktop/host/handlers';
import { createRouter, type Router } from '../../src/desktop/host/ipc-router';
import { DesktopError, ProjectSession } from '../../src/desktop/host/project-session';
import { SaveWatcher } from '../../src/desktop/host/save-watcher';
import { DEFAULT_SETTINGS, SettingsStore } from '../../src/desktop/host/settings';
import { importWorld } from '../../src/world';
import { fixture, fixturePath } from '../fixtures';
import { m0Planning } from './m0-planning';
import { tempDir } from './support';

describe('contract', () => {
  it('lists every request in channels.ts (the preload allowlist)', () => {
    expect([...REQUEST_NAMES].sort()).toEqual(Object.keys(requests).sort());
  });

  it('describes events with a discriminated union', () => {
    expect(AppEvent.safeParse({ type: 'command', command: 'toggle-theme' }).success).toBe(true);
    expect(AppEvent.safeParse({ type: 'command', command: 'build-next' }).success).toBe(false);
  });
});

describe('router', () => {
  const ok = createRouter({
    'app:info': () => ({ contractVersion: CONTRACT_VERSION, appVersion: '0', electron: '0', node: '0', platform: 'x', systemTheme: 'dark', dev: false }),
    'settings:get': () => { throw new DesktopError('NO_PROJECT', 'none'); },
    'project:current': () => ({ nonsense: true }) as never,
    'project:recent': () => { throw new Error('boom'); },
  } as never);

  it('rejects unknown requests and bad payloads without calling a handler', async () => {
    expect(await ok('nope', {})).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
    expect(await ok('app:info', { extra: 1 })).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
    expect(await ok('files:pick', { kind: 'exe' })).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
  });

  it('wraps values and errors; never throws', async () => {
    expect(await ok('app:info')).toMatchObject({ ok: true, value: { contractVersion: CONTRACT_VERSION } });
    expect(await ok('settings:get')).toEqual({ ok: false, error: { code: 'NO_PROJECT', message: 'none' } });
    expect(await ok('project:recent')).toMatchObject({ ok: false, error: { code: 'INTERNAL', message: 'boom' } });
  });

  it('reports a response that breaks the contract as INTERNAL', async () => {
    expect(await ok('project:current')).toMatchObject({ ok: false, error: { code: 'INTERNAL' } });
  });
});

describe('handlers', () => {
  let tmp: ReturnType<typeof tempDir>;
  let router: Router;
  let session: ProjectSession;
  let settings: SettingsStore;
  let watcher: SaveWatcher;
  let files: FileAccess;
  let next: { file: string | null; project: string | null; folder: string | null };
  let emitted: unknown[];

  beforeEach(() => {
    tmp = tempDir();
    next = { file: null, project: null, folder: null };
    emitted = [];
    settings = new SettingsStore(path.join(tmp.dir, 'userData', 'settings.json'));
    files = new FileAccess();
    watcher = new SaveWatcher({ folder: null, pollMs: 50, stableMs: 20 });
    session = new ProjectSession({ importer: { importWorld }, allows: (f) => files.allows(f) });
    const dialogs: Dialogs = {
      pickFile: async (_k: FileKind) => next.file,
      newProject: async () => next.project,
      openProject: async () => next.project,
      exportProject: async () => next.project,
      pickFolder: async () => next.folder,
    };
    const allocation = new AllocationService({
      session, planning: m0Planning, emit: (e) => emitted.push(e),
      engine: { call: () => Promise.reject(new DesktopError('ENGINE_UNAVAILABLE', 'no engine in this test')), solve: () => { throw new Error('no solver'); } },
    });
    router = createRouter(createHandlers({
      session, allocation, planning: m0Planning, settings, watcher, files, dialogs,
      appInfo: () => ({ contractVersion: CONTRACT_VERSION, appVersion: '0', electron: '0', node: '0', platform: 'x', systemTheme: 'light', dev: false }),
      status: () => ({ engine: { state: 'ready', restarts: 0, message: null }, solver: { state: 'ready', processes: 1, spareReady: true } }),
      locate: () => ({ docs: [], saveFolder: null }),
      defaultSaveFolder: () => path.join(tmp.dir, 'SaveGames'),
      emit: (e) => emitted.push(e),
    }));
  });
  afterEach(() => { watcher.stop(); session.close(); tmp.cleanup(); });

  const call = <K extends RequestName>(name: K, req?: RequestOf<K>) => router(name, req) as Promise<IpcResult<ResponseOf<K>>>;
  const value = <T>(r: IpcResult<T>): T => {
    if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
    return r.value;
  };

  it('a clean install starts with defaults, no project and no recent files', async () => {
    expect(value(await call('settings:get'))).toEqual(DEFAULT_SETTINGS);
    expect(value(await call('project:current'))).toBeNull();
    expect(value(await call('project:recent'))).toEqual([]);
  });

  it('runs a project from dialog to import to reopen', async () => {
    expect(value(await call('project:new'))).toBeNull(); // cancelled dialog
    next.project = path.join(tmp.dir, 'Plan.ussp');
    const p = value(await call('project:new'))!;
    expect(p.name).toBe('Plan');

    // A path the player did not pick is refused; after picking it is accepted.
    fixture('node-catalog-1.2.json');
    const catalog = fixturePath('node-catalog-1.2.json');
    expect(await call('world:import', { catalogPath: catalog })).toMatchObject({ ok: false, error: { code: 'NOT_ALLOWED' } });
    next.file = catalog;
    expect(value(await call('files:pick', { kind: 'catalog' }))).toMatchObject({ kind: 'catalog', name: 'node-catalog-1.2.json' });
    const imported = value(await call('world:import', { catalogPath: catalog }));
    expect(value(await call('world:get'))).toMatchObject({ snapshot: { id: imported.snapshot.id } });
    expect(value(await call('world:snapshots'))).toHaveLength(1);

    expect(value(await call('project:save', { message: 'First world' })).pending).toBe(0);
    expect(value(await call('project:close'))).toBeNull();
    expect(settings.lastProject).toBeNull();

    // Reopening from the recent list needs no dialog.
    const recent = value(await call('project:recent'));
    expect(recent).toMatchObject([{ name: 'Plan', exists: true }]);
    expect(value(await call('project:open', { path: recent[0]!.path }))!.worldBase).toBe(imported.snapshot.id);
  });

  it('refuses to open a renderer-named file that is not in the recent list', async () => {
    const other = path.join(tmp.dir, 'other.ussp');
    expect(await call('project:open', { path: other })).toMatchObject({ ok: false, error: { code: 'NOT_ALLOWED' } });
  });

  it('validates plan edits strictly', async () => {
    next.project = path.join(tmp.dir, 'P.ussp');
    await call('project:new');
    expect(await router('project:edit', { edit: { kind: 'set', doc: 'charter', path: ['a'], value: 1, sneaky: true } }))
      .toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
    expect(value(await call('project:edit', { edit: { kind: 'set', doc: 'charter', path: ['a'], value: 1 } })).pending).toBe(1);
    expect(value(await call('project:plan')).charter).toEqual({ a: 1 });
  });

  it('replaces whole plan documents after validating them, on any ref', async () => {
    expect(await call('plan:replace', { doc: 'charter', value: {} })).toMatchObject({ ok: false, error: { code: 'NO_PROJECT' } });
    next.project = path.join(tmp.dir, 'P.ussp');
    await call('project:new');
    const empty = value(await call('plan:get'));
    const bad = await call('plan:replace', { doc: 'charter', value: { targets: [{ item: 'X', ratePerMin: -1 }] } });
    expect(bad).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST', detail: { issues: [expect.stringContaining('targets.0.ratePerMin')] } } });
    expect(value(await call('plan:get')).pending).toBe(0);

    const charter = { targets: [{ item: 'Desc_IronPlate_C', ratePerMin: 60 }] };
    const plan = value(await call('plan:replace', { doc: 'charter', value: charter, opId: 'c1' }));
    expect(plan).toMatchObject({ ref: 'main', pending: 1, charter });
    expect(plan.planHash).not.toBe(empty.planHash);
    // A retried op id is a no-op.
    expect(value(await call('plan:replace', { doc: 'charter', value: charter, opId: 'c1' })).pending).toBe(1);
    // Same content, same hash; reverting the content reverts the hash.
    value(await call('plan:replace', { doc: 'charter', value: {} }));
    expect(value(await call('plan:get')).planHash).toBe(empty.planHash);

    // Forks through the router.
    value(await call('plan:replace', { doc: 'charter', value: charter }));
    expect(value(await call('fork:create', { name: 'what-if', checkout: false })).ref).toBe('main');
    expect(await call('fork:create', { name: 'what-if' })).toMatchObject({ ok: false, error: { code: 'PROJECT', detail: { code: 'REF_CONFLICT' } } });
    expect(await call('fork:create', { name: '../bad' })).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
    value(await call('plan:replace', { doc: 'network', value: { sites: [] }, ref: 'what-if' }));
    expect(value(await call('plan:get', { ref: 'what-if' })).network).toEqual({ sites: [] });
    expect(value(await call('plan:get')).network).toEqual({});
    expect(value(await call('fork:checkout', { name: 'what-if' })).ref).toBe('what-if');
    expect(value(await call('fork:list')).map((f) => [f.name, f.head])).toEqual([['main', false], ['what-if', true]]);
    value(await call('project:save', { message: 'Fork' }));
    expect(value(await call('fork:log', { ref: 'what-if' }))[0]).toMatchObject({ message: 'Fork' });
    expect(await call('allocation:cancel', { solveId: 'missing' })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(value(await call('allocation:jobs'))).toEqual([]);
  });

  it('exports through the dialog', async () => {
    next.project = path.join(tmp.dir, 'P.ussp');
    await call('project:new');
    next.project = path.join(tmp.dir, 'P copy.ussp');
    expect(value(await call('project:export'))).toEqual({ path: next.project });
  });

  it('settings persist and are broadcast', async () => {
    expect(value(await call('settings:update', { theme: 'dark' })).theme).toBe('dark');
    expect(emitted).toContainEqual({ type: 'settings', settings: { ...DEFAULT_SETTINGS, theme: 'dark' } });
    expect(new SettingsStore(path.join(tmp.dir, 'userData', 'settings.json')).settings.theme).toBe('dark');
    expect(await router('settings:update', { theme: 'neon' })).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
  });

  it('follows a SaveGames folder chosen in the dialog and grants its saves', async () => {
    const folder = path.join(tmp.dir, 'Elsewhere');
    mkdirSync(path.join(folder, '7656'), { recursive: true });
    writeFileSync(path.join(folder, '7656', 'a.sav'), 'x');
    expect(value(await call('saves:setFolder'))).toBeNull(); // cancelled
    next.folder = folder;
    const status = value(await call('saves:setFolder'))!;
    expect(status.folder).toBe(folder);
    expect(files.allows(path.join(folder, '7656', 'a.sav'))).toBe(true);
    expect(settings.settings.saveFolder).toBe(folder);
    // Back to the default (null); a folder Main never saw is refused.
    expect(value(await call('saves:setFolder', { path: null }))!.folder).toBe(path.join(tmp.dir, 'SaveGames'));
    expect(files.allows(path.join(folder, '7656', 'a.sav'))).toBe(false);
    expect(await call('saves:setFolder', { path: path.join(tmp.dir, 'nope') })).toMatchObject({ ok: false, error: { code: 'NOT_ALLOWED' } });
  });
});

describe('settings store', () => {
  let tmp: ReturnType<typeof tempDir>;
  beforeEach(() => { tmp = tempDir(); });
  afterEach(() => tmp.cleanup());

  it('falls back to defaults on a corrupt file', () => {
    const file = path.join(tmp.dir, 'settings.json');
    writeFileSync(file, '{not json');
    expect(new SettingsStore(file).settings).toEqual(DEFAULT_SETTINGS);
  });

  it('keeps the ten most recent projects, newest first, without duplicates', () => {
    const file = path.join(tmp.dir, 'settings.json');
    const s = new SettingsStore(file);
    for (let i = 0; i < 12; i++) s.opened(path.join(tmp.dir, `p${i}.ussp`));
    s.opened(path.join(tmp.dir, 'p5.ussp'));
    const names = new SettingsStore(file).recent().map((r) => r.name);
    expect(names).toHaveLength(10);
    expect(names[0]).toBe('p5');
    expect(new Set(names).size).toBe(10);
    expect(JSON.parse(readFileSync(file, 'utf8')).version).toBe(1);
  });
});

describe('file access', () => {
  it('grants single files and files below a folder, nothing else', () => {
    const f = new FileAccess();
    const root = path.resolve('/games/SaveGames');
    f.grantFile(path.resolve('/x/docs.json'));
    f.grantFolder(root);
    expect(f.allows(path.resolve('/x/docs.json'))).toBe(true);
    expect(f.allows(path.join(root, '123', 'a.sav'))).toBe(true);
    expect(f.allows(path.join(root, '..', 'secret.txt'))).toBe(false);
    expect(f.allows(root)).toBe(false);
    expect(f.allows(path.resolve('/x/other.json'))).toBe(false);
  });
});
