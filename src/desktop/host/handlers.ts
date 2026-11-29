/**
 * The request handlers behind contract.ts, wired to Main's services. Electron specifics
 * (dialogs, app info) are injected, so the whole request surface runs under Vitest.
 */
import { statSync } from 'node:fs';
import path from 'node:path';
import { parsePlanEdit } from '../../project/edits';
import { ProjectError } from '../../project/errors';
import type { AppEvent, AppInfo, FileKind, InstallCandidates, PickedFile, ProcessStatus, ProjectSummary, WatcherStatus } from '../contract';
import type { PlanningApi } from '../engine/planning-adapter';
import type { AllocationService } from './allocation-service';
import type { FileAccess } from './file-access';
import type { Handlers } from './ipc-router';
import { DesktopError, type ProjectSession } from './project-session';
import type { SaveWatcher } from './save-watcher';
import { normalize, type SettingsStore } from './settings';

/** Native dialogs; each returns null when the player cancels. */
export interface Dialogs {
  pickFile(kind: FileKind): Promise<string | null>;
  newProject(): Promise<string | null>;
  openProject(): Promise<string | null>;
  exportProject(defaultName: string): Promise<string | null>;
  pickFolder(title: string, defaultPath?: string): Promise<string | null>;
}

export interface HandlerDeps {
  session: ProjectSession;
  allocation: AllocationService;
  /** Validates whole charter and network documents (src/planning). */
  planning: Pick<PlanningApi, 'validate'>;
  settings: SettingsStore;
  watcher: SaveWatcher;
  files: FileAccess;
  dialogs: Dialogs;
  appInfo(): AppInfo;
  status(): ProcessStatus;
  locate(): InstallCandidates;
  /** The platform default SaveGames folder. */
  defaultSaveFolder(): string | null;
  emit(event: AppEvent): void;
}

export function describeFile(kind: FileKind, file: string): PickedFile {
  let st;
  try {
    st = statSync(file);
  } catch (e) {
    throw new DesktopError('FILE', `${path.basename(file)} could not be read: ${(e as Error).message}`);
  }
  if (!st.isFile()) throw new DesktopError('FILE', `${path.basename(file)} is not a file.`);
  return { kind, path: file, name: path.basename(file), sizeBytes: st.size, modifiedAt: st.mtime.toISOString() };
}

/** Point the watcher at a folder (null = the platform default) and update the grants. */
export function followSaveFolder(d: Pick<HandlerDeps, 'watcher' | 'files' | 'defaultSaveFolder'>, chosen: string | null): WatcherStatus {
  const previous = d.watcher.currentFolder;
  if (previous) d.files.revokeFolder(previous);
  const folder = chosen ?? d.defaultSaveFolder();
  if (folder) d.files.grantFolder(folder);
  d.watcher.setFolder(folder);
  return d.watcher.status();
}

export function createHandlers(d: HandlerDeps): Handlers {
  const openFile = (file: string): ProjectSummary => {
    try {
      const s = d.session.open(file);
      d.settings.opened(s.path);
      return s;
    } catch (e) {
      if (e instanceof DesktopError && e.detail?.code === 'NOT_FOUND') d.settings.forget(file);
      throw e;
    }
  };
  const isRecent = (file: string) => d.settings.recent().some((r) => normalize(r.path) === normalize(file));

  return {
    'app:info': () => d.appInfo(),
    'settings:get': () => d.settings.settings,
    'settings:update': (patch) => {
      const before = d.settings.settings;
      const next = d.settings.update(patch);
      if (patch.saveFolder !== undefined && patch.saveFolder !== before.saveFolder) {
        d.emit({ type: 'saves', status: followSaveFolder(d, next.saveFolder) });
      }
      d.emit({ type: 'settings', settings: next });
      return next;
    },

    'project:current': () => d.session.summary(),
    'project:recent': () => d.settings.recent(),
    'project:new': async (req) => {
      const file = req?.path ?? (await d.dialogs.newProject());
      if (file === null) return null;
      const s = d.session.create(file);
      d.settings.opened(s.path);
      return s;
    },
    'project:open': async (req) => {
      const given = req?.path;
      // A path from the renderer must be a recent project; anything else goes through the dialog.
      if (given !== undefined && !isRecent(given) && !d.files.allows(given)) {
        throw new DesktopError('NOT_ALLOWED', `${path.basename(given)} is not in the recent list. Open it from the dialog.`);
      }
      const file = given ?? (await d.dialogs.openProject());
      if (file === null) return null;
      return openFile(file);
    },
    'project:save': (req) => d.session.save(req?.message),
    'project:export': async (req) => {
      const current = d.session.summary();
      if (!current) throw new DesktopError('NO_PROJECT', 'No project is open.');
      const file = req?.path ?? (await d.dialogs.exportProject(`${current.name} copy.ussp`));
      if (file === null) return null;
      return { path: d.session.exportTo(file) };
    },
    'project:close': () => {
      d.session.close();
      d.settings.closed();
      return null;
    },
    'project:edit': (req) => {
      let edit;
      try {
        edit = parsePlanEdit(req.edit);
      } catch (e) {
        if (e instanceof ProjectError) throw new DesktopError('BAD_REQUEST', e.message, { code: e.code });
        throw e;
      }
      return d.session.edit(edit, req.opId);
    },
    'project:plan': () => d.session.plan(),

    'files:pick': async ({ kind }) => {
      const file = await d.dialogs.pickFile(kind);
      if (file === null) return null;
      return describeFile(kind, d.files.grantFile(file));
    },
    'files:locate': () => {
      const found = d.locate();
      for (const f of found.docs) d.files.grantFile(f.path);
      return found;
    },

    'world:import': (req) => d.session.importWorld(req),
    'world:manual': (req) => d.session.setManual(req),
    'world:snapshots': () => d.session.snapshots(),
    'world:get': (req) => d.session.world(req?.snapshotId),
    'world:select': ({ snapshotId }) => d.session.select(snapshotId),

    'saves:status': () => d.watcher.status(),
    'saves:setFolder': async (req) => {
      let chosen: string | null;
      if (req?.path === undefined) {
        const picked = await d.dialogs.pickFolder('SaveGames folder', d.watcher.currentFolder ?? d.defaultSaveFolder() ?? undefined);
        if (picked === null) return null;
        chosen = picked;
      } else {
        chosen = req.path;
        // A folder named by the renderer is only accepted if Main already knows it.
        const known = [d.watcher.currentFolder, d.defaultSaveFolder(), d.settings.settings.saveFolder].filter((f): f is string => !!f).map(normalize);
        if (chosen !== null && !known.includes(normalize(chosen))) throw new DesktopError('NOT_ALLOWED', 'Choose the folder in the dialog.');
      }
      d.settings.update({ saveFolder: chosen });
      const status = followSaveFolder(d, chosen);
      d.emit({ type: 'settings', settings: d.settings.settings });
      return status;
    },

    'status:get': () => d.status(),

    'plan:replace': ({ doc, value, ref, opId }) => {
      const checked = d.planning.validate(doc, value);
      if (!checked.ok) throw new DesktopError('BAD_REQUEST', `The ${doc} is not valid: ${checked.issues.join('; ')}`, { issues: checked.issues });
      d.session.edit({ kind: 'set', doc, path: [], value: checked.value }, opId, ref);
      return d.session.plan(ref);
    },
    'plan:get': (req) => d.session.plan(req?.ref),
    'plan:check': (req) => d.allocation.check(req?.ref, req?.phase),
    'plan:describe': (req) => d.allocation.describe(req?.ref, req?.phase),
    'plan:catalog': (req) => d.allocation.catalog(req?.snapshotId),

    'allocation:draft': (req) => d.allocation.draft(req),
    'allocation:cancel': ({ solveId }) => d.allocation.cancel(solveId),
    'allocation:jobs': () => d.allocation.list(),
    'allocation:get': ({ fingerprint }) => d.allocation.get(fingerprint),
    'allocation:lookup': (req) => d.allocation.lookup(req?.ref, req?.phase),
    'allocation:history': (req) => d.allocation.history(req?.limit),

    'fork:list': () => d.session.forks(),
    'fork:create': ({ name, from, checkout }) => d.session.createFork(name, from, checkout ?? true),
    'fork:checkout': ({ name }) => d.session.checkout(name),
    'fork:delete': ({ name, discardPending }) => d.session.deleteFork(name, discardPending ?? false),
    'fork:log': (req) => d.session.log(req?.ref, req?.limit),

    'options:compare': ({ refs, phase }) => d.allocation.compare(refs, phase),
  };
}
