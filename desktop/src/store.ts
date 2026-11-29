// Renderer state (Zustand). Main owns the truth: every value here is a copy of something Main
// returned or pushed, plus view state (screen, selection, staged files). The map camera lives
// outside React in atlas/camera-store.ts.
import { create } from 'zustand';
import type {
  AppEvent, AppInfo, InstallCandidates, IpcError, PickedFile, ProcessStatus, ProjectSummary, RecentProject, Settings, SnapshotInfo,
  WatcherStatus, DetectedSave, FileKind,
} from '../../src/desktop/contract';
import type { WorldState } from '../../src/world/types';
import { call, contractMismatch, getApi, onEvent } from './bridge';
import { asWorldState } from './model';
import { onAllocationEvent, refreshPlan, resetPlan, resyncJobs, setNotifier } from './plan-store';

export type Screen = 'atlas' | 'charter' | 'options' | 'redline' | 'world';
export type Theme = 'dark' | 'light';

export interface Selection { kind: 'node'; id: string }

export interface StagedFile { kind: FileKind; path: string; name: string; origin: 'picked' | 'detected' | 'watcher'; modifiedAt?: string }
export interface Staged { docs: StagedFile | null; save: StagedFile | null; catalog: StagedFile | null }

export interface Toast { id: number; tone: 'error' | 'info'; message: string; save?: DetectedSave }

export interface LoadedWorld { snapshot: SnapshotInfo; state: WorldState }

export interface AppState {
  bridge: 'pending' | 'ready' | 'missing' | 'mismatch';
  bridgeMessage: string | null;
  info: AppInfo | null;
  settings: Settings | null;
  /** Theme shown before settings arrive, and when settings say 'system'. */
  systemTheme: Theme;
  project: ProjectSummary | null;
  recent: RecentProject[];
  snapshots: SnapshotInfo[];
  world: LoadedWorld | null;
  worldError: IpcError | null;
  saves: WatcherStatus | null;
  status: ProcessStatus | null;
  candidates: InstallCandidates | null;
  staged: Staged;
  pinCatalog: boolean;
  lastImportNotes: string[];
  screen: Screen;
  selection: Selection | null;
  /** Atlas filter: show only nodes of this resource className. */
  resourceFilter: string | null;
  busy: string | null;
  toasts: Toast[];
}

const emptyStaged: Staged = { docs: null, save: null, catalog: null };

const prefersDark = () => (typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)').matches : true);

export const useApp = create<AppState>(() => ({
  bridge: 'pending',
  bridgeMessage: null,
  info: null,
  settings: null,
  systemTheme: prefersDark() ? 'dark' : 'light',
  project: null,
  recent: [],
  snapshots: [],
  world: null,
  worldError: null,
  saves: null,
  status: null,
  candidates: null,
  staged: emptyStaged,
  pinCatalog: true,
  lastImportNotes: [],
  screen: 'atlas',
  selection: null,
  resourceFilter: null,
  busy: null,
  toasts: [],
}));

const set = useApp.setState;
const get = useApp.getState;

export function resolvedTheme(s: Pick<AppState, 'settings' | 'systemTheme'>): Theme {
  const pref = s.settings?.theme ?? 'system';
  return pref === 'system' ? s.systemTheme : pref;
}

// ---------------------------------------------------------------- toasts

let toastSeq = 0;
export function toast(message: string, tone: Toast['tone'] = 'error', save?: DetectedSave) {
  const t: Toast = { id: ++toastSeq, tone, message, ...(save ? { save } : {}) };
  set({ toasts: [...get().toasts.slice(-2), t] });
  if (tone === 'info') setTimeout(() => dismissToast(t.id), 12_000);
}
export const dismissToast = (id: number) => set({ toasts: get().toasts.filter((t) => t.id !== id) });

function fail(e: IpcError, context?: string) {
  toast(context ? `${context}: ${e.message}` : e.message);
}

/** Run an IPC call with a busy label; returns the value or null on failure (already reported). */
async function run<T>(label: string | null, p: () => Promise<{ ok: true; value: T } | { ok: false; error: IpcError }>, context?: string): Promise<T | null> {
  if (label) set({ busy: label });
  try {
    const r = await p();
    if (!r.ok) { fail(r.error, context); return null; }
    return r.value;
  } finally {
    if (label) set({ busy: null });
  }
}

// ---------------------------------------------------------------- startup and events

export async function boot(): Promise<void> {
  const api = getApi();
  if (!api) {
    set({ bridge: 'missing', bridgeMessage: 'Open World Architect from the desktop app. This window has no desktop bridge.' });
    return;
  }
  const mismatch = contractMismatch(api);
  if (mismatch) { set({ bridge: 'mismatch', bridgeMessage: mismatch }); return; }
  setNotifier((m, tone) => toast(m, tone ?? 'error'));
  onEvent(handleEvent);
  const [info, settings, project, recent, saves, status] = await Promise.all([
    call('app:info'), call('settings:get'), call('project:current'), call('project:recent'), call('saves:status'), call('status:get'),
  ]);
  set({
    bridge: 'ready',
    ...(info.ok ? { info: info.value, systemTheme: info.value.systemTheme } : {}),
    ...(settings.ok ? { settings: settings.value } : {}),
    ...(recent.ok ? { recent: recent.value } : {}),
    ...(saves.ok ? { saves: saves.value } : {}),
    ...(status.ok ? { status: status.value } : {}),
  });
  if (project.ok) await adoptProject(project.value);
  if (project.ok && project.value) void resyncJobs();
}

function handleEvent(e: AppEvent) {
  switch (e.type) {
    case 'project': void adoptProject(e.project); break;
    case 'settings': set({ settings: e.settings }); break;
    case 'saves': set({ saves: e.status }); break;
    case 'save-detected': toast(`Save written: ${e.save.name}`, 'info', e.save); break;
    case 'status': set({ status: e.status }); break;
    case 'error': fail(e.error); break;
    case 'command': runCommand(e.command); break;
    case 'allocation': onAllocationEvent(e); break;
  }
}

function runCommand(c: Extract<AppEvent, { type: 'command' }>['command']) {
  switch (c) {
    case 'toggle-theme': void toggleTheme(); break;
    case 'toggle-rail': void toggleRail(); break;
    case 'import-world': set({ screen: 'world' }); break;
    case 'show-world': set({ screen: 'world' }); break;
    case 'show-atlas': set({ screen: 'atlas' }); break;
  }
}

/** Take a project summary from Main and refresh what depends on it. */
async function adoptProject(project: ProjectSummary | null) {
  const prev = get().project;
  set({ project });
  if (!project) {
    set({ snapshots: [], world: null, worldError: null, selection: null, staged: emptyStaged, lastImportNotes: [] });
    resetPlan();
    void refreshRecent();
    return;
  }
  // Every project event can carry a plan edit, a fork switch or a new world base.
  void refreshPlan();
  const changedFile = prev?.path !== project.path;
  if (changedFile) set({ selection: null, resourceFilter: null, staged: emptyStaged, lastImportNotes: [] });
  if (changedFile || prev?.worldBase !== project.worldBase || prev?.snapshotCount !== project.snapshotCount) {
    await Promise.all([refreshSnapshots(), loadWorld(project.worldBase)]);
  }
}

async function refreshRecent() {
  const r = await call('project:recent');
  if (r.ok) set({ recent: r.value });
}

async function refreshSnapshots() {
  const r = await call('world:snapshots');
  if (r.ok) set({ snapshots: r.value });
}

const worldCache = new Map<string, LoadedWorld>();

async function loadWorld(snapshotId: string | null) {
  if (!snapshotId) { set({ world: null, worldError: null }); return; }
  const cached = worldCache.get(snapshotId);
  if (cached) { set({ world: cached, worldError: null }); return; }
  const r = await call('world:get', { snapshotId });
  if (!r.ok) { set({ world: null, worldError: r.error }); return; }
  const state = asWorldState(r.value.world);
  if (!state) {
    set({ world: null, worldError: { code: 'INTERNAL', message: 'The snapshot holds a World State this renderer cannot read.' } });
    return;
  }
  const loaded = { snapshot: r.value.snapshot, state };
  worldCache.set(snapshotId, loaded);
  // Selection survives switching snapshots when the node exists in both (provenance per snapshot).
  const sel = get().selection;
  set({ world: loaded, worldError: null, ...(sel && !state.nodes.some((n) => n.id === sel.id) ? { selection: null } : {}) });
}

// ---------------------------------------------------------------- settings

export async function updateSettings(patch: Partial<Settings>) {
  const cur = get().settings;
  if (cur) set({ settings: { ...cur, ...patch } }); // optimistic; Main echoes a settings event
  const r = await call('settings:update', patch);
  if (r.ok) set({ settings: r.value });
  else fail(r.error, 'Settings were not saved');
}

export async function setTheme(theme: Theme) { await updateSettings({ theme }); }
export async function toggleTheme() { await setTheme(resolvedTheme(get()) === 'dark' ? 'light' : 'dark'); }
export async function toggleRail() { await updateSettings({ railCollapsed: !(get().settings?.railCollapsed ?? false) }); }

// ---------------------------------------------------------------- project

export async function newProject() {
  const p = await run('Creating project…', () => call('project:new', {}), 'Project not created');
  if (p) await adoptProject(p);
}
export async function openProject(path?: string) {
  const p = await run('Opening project…', () => call('project:open', path ? { path } : {}), 'Project not opened');
  if (p) {
    await adoptProject(p);
    if (p.recovery.pendingReplayed > 0) toast(`Replayed ${p.recovery.pendingReplayed} pending edit(s) from the journal.`, 'info');
  }
}
export async function saveProject() {
  const p = await run('Saving…', () => call('project:save', {}), 'Project not saved');
  if (p) { await adoptProject(p); toast(`Saved ${p.name} · ${p.ref}@${p.revision.slice(0, 8)}`, 'info'); }
}
export async function exportProject() {
  const r = await run('Exporting…', () => call('project:export', {}), 'Export failed');
  if (r) toast(`Exported to ${r.path}`, 'info');
}
export async function closeProject() {
  const r = await call('project:close');
  if (r.ok) await adoptProject(null);
  else fail(r.error, 'Project not closed');
}

// ---------------------------------------------------------------- sources and import

export function stage(file: StagedFile | null, kind: FileKind) {
  set({ staged: { ...get().staged, [kind]: file } });
}

export function stagePicked(f: PickedFile, origin: StagedFile['origin'] = 'picked') {
  stage({ kind: f.kind, path: f.path, name: f.name, origin, modifiedAt: f.modifiedAt }, f.kind);
}

export function stageSave(s: DetectedSave, origin: StagedFile['origin'] = 'detected') {
  stage({ kind: 'save', path: s.path, name: s.name, origin, modifiedAt: s.modifiedAt }, 'save');
}

export async function pickFile(kind: FileKind) {
  const r = await call('files:pick', { kind });
  if (!r.ok) { fail(r.error, 'File not opened'); return; }
  if (r.value) stagePicked(r.value);
}

export async function locateInstall() {
  const r = await run('Looking in install folders…', () => call('files:locate'), 'Install folders not read');
  if (!r) return;
  set({ candidates: r });
  const s = get();
  if (!s.staged.docs && r.docs[0]) stagePicked(r.docs[0], 'detected');
  const st = await call('saves:status');
  if (st.ok) set({ saves: st.value });
}

export async function setSaveFolder(path?: string | null) {
  const r = await call('saves:setFolder', path === undefined ? {} : { path });
  if (!r.ok) { fail(r.error, 'Save folder not changed'); return; }
  if (r.value) set({ saves: r.value });
}

export function setPinCatalog(pin: boolean) { set({ pinCatalog: pin }); }

/** The catalog hash the project pinned: the world base's catalog, if it has one. */
export function pinnedCatalogHash(s: Pick<AppState, 'world' | 'snapshots' | 'project'>): string | null {
  const base = s.project?.worldBase;
  const snap = s.snapshots.find((x) => x.id === base) ?? s.world?.snapshot ?? null;
  return snap?.catalogHash ?? null;
}

export async function importStaged() {
  const s = get();
  const { docs, save, catalog } = s.staged;
  if (!docs && !save && !catalog) return;
  const pinned = pinnedCatalogHash(s);
  const req = {
    ...(docs ? { docsPath: docs.path } : {}),
    ...(save ? { savePath: save.path } : {}),
    ...(catalog ? { catalogPath: catalog.path } : {}),
    ...(catalog && pinned && s.pinCatalog ? { expectedCatalogHash: pinned } : {}),
  };
  const r = await call('world:import', req);
  if (!r.ok) {
    if (r.error.code === 'CATALOG_HASH_MISMATCH') {
      toast(`Catalog pack rejected: its SHA-256 differs from the pinned ${pinned?.slice(0, 8)}…. Nothing was imported.`);
    } else fail(r.error, 'Import failed');
    return;
  }
  set({ lastImportNotes: r.value.notes, staged: emptyStaged });
  if (r.value.duplicate) toast('These inputs were imported before; the existing snapshot is selected.', 'info');
  await adoptProject(r.value.project);
  // A duplicate import can leave worldBase and the snapshot count unchanged.
  if (r.value.duplicate) await Promise.all([refreshSnapshots(), loadWorld(r.value.project.worldBase)]);
}

export async function importBusy(): Promise<void> {
  set({ busy: 'Reading and composing the world…' });
  try { await importStaged(); } finally { set({ busy: null }); }
}

export async function selectSnapshot(snapshotId: string | null) {
  const p = await run('Switching snapshot…', () => call('world:select', { snapshotId }), 'Snapshot not selected');
  if (p) await adoptProject(p);
}

// ---------------------------------------------------------------- view

export const go = (screen: Screen) => set({ screen });
export const select = (selection: Selection | null) => set({ selection });
export const setResourceFilter = (resourceFilter: string | null) => set({ resourceFilter });
