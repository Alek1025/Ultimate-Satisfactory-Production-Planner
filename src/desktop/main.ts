/**
 * Electron Main entry (out/main/main.js). Main is the sole `.ussp` writer and owns windows,
 * dialogs, the menu and the SaveGames watcher; it forks the Engine utility process
 * (engine.js) and, on the Engine's behalf, the solver utility processes (solver.js), which run
 * HiGHS on a worker thread (solver-thread.js). See architecture.md, "Processes".
 *
 * Security: the renderer is sandboxed and context-isolated, talks only through the preload's
 * `window.ussp`, may not navigate or open windows, gets no permissions, and every http(s)/ws
 * request is blocked except the dev server's (no network access at runtime).
 *
 * Environment: USSP_USER_DATA overrides the userData folder (clean-install end-to-end runs).
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { app, BrowserWindow, ipcMain, Menu, MessageChannelMain, nativeTheme, session, utilityProcess, type MessagePortMain } from 'electron';
import { CONTRACT_VERSION, EVENT_CHANNEL, INVOKE_PREFIX, REQUEST_NAMES } from './channels';
import type { AppEvent, AppInfo, MenuCommand } from './contract';
import { planContentHash } from '../planning';
import { domainPlanning } from './engine/planning-domain';
import { ENTRY, type MainToEngine, type MainToSolver } from './engine/protocol';
import { AllocationService } from './host/allocation-service';
import { electronDialogs } from './host/electron-dialogs';
import { EngineClient } from './host/engine-client';
import { FileAccess } from './host/file-access';
import { createHandlers, followSaveFolder } from './host/handlers';
import { defaultSaveFolder, locateInstall, type InstallEnv } from './host/install-locator';
import { createRouter, toIpcError, type Router } from './host/ipc-router';
import { buildMenu } from './host/menu';
import { ProjectSession } from './host/project-session';
import { SaveWatcher } from './host/save-watcher';
import { SettingsStore } from './host/settings';

const here = path.dirname(fileURLToPath(import.meta.url));
const rendererUrl = process.env.ELECTRON_RENDERER_URL ?? null;
const rendererFile = path.join(here, '..', 'renderer', 'index.html');
const preloadFile = path.join(here, '..', 'preload', 'preload.cjs');

if (process.env.USSP_USER_DATA) app.setPath('userData', path.resolve(process.env.USSP_USER_DATA));
if (!app.requestSingleInstanceLock()) app.exit(0);

let win: BrowserWindow | null = null;
let quitting = false;
const startupErrors: AppEvent[] = [];

function broadcast(event: AppEvent): void {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(EVENT_CHANNEL, event);
}

function installEnv(): InstallEnv {
  return { platform: process.platform, env: process.env, home: app.getPath('home') };
}

/** Only the app's own page may call Main. */
function trustedSender(url: string | undefined): boolean {
  if (!url) return false;
  if (rendererUrl) return url.startsWith(new URL(rendererUrl).origin);
  return url.startsWith(pathToFileURL(rendererFile).href);
}

function lockDownNetwork(): void {
  const devOrigin = rendererUrl ? new URL(rendererUrl) : null;
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    let u: URL;
    try { u = new URL(details.url); } catch { callback({ cancel: true }); return; }
    const remote = ['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol);
    const allowed = !remote || (devOrigin !== null && u.hostname === devOrigin.hostname && u.port === devOrigin.port);
    callback({ cancel: !allowed });
  });
  session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  app.on('web-contents-created', (_e, contents) => {
    contents.on('will-attach-webview', (e) => e.preventDefault());
    contents.on('will-navigate', (e, url) => { if (!trustedSender(url)) e.preventDefault(); });
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  });
}

function createEngine(): EngineClient<MessagePortMain> {
  const engineEntry = path.join(here, ENTRY.engine);
  const solverEntry = path.join(here, ENTRY.solver);
  return new EngineClient<MessagePortMain>({
    forkEngine: () => {
      const child = utilityProcess.fork(engineEntry, [], { serviceName: 'USSP Engine', stdio: 'inherit' });
      return {
        postMessage: (m: MainToEngine, transfer?: MessagePortMain[]) => child.postMessage(m, transfer),
        onMessage: (l) => { child.on('message', l); },
        onExit: (l) => { child.on('exit', (code) => l(code)); },
        kill: () => { child.kill(); },
      };
    },
    forkSolver: (env) => {
      const child = utilityProcess.fork(solverEntry, [], { serviceName: 'USSP Solver', stdio: 'inherit', env: { ...process.env, ...env } });
      return {
        postMessage: (m: MainToSolver, transfer: MessagePortMain[]) => child.postMessage(m, transfer),
        onExit: (l) => { child.on('exit', (code) => l(code)); },
        kill: () => { child.kill(); },
      };
    },
    channel: () => new MessageChannelMain(),
  });
}

function createWindow(settings: SettingsStore): BrowserWindow {
  const pref = settings.settings.theme;
  const dark = pref === 'dark' || (pref === 'system' && nativeTheme.shouldUseDarkColors);
  const w = new BrowserWindow({
    width: 1440, height: 900, minWidth: 1024, minHeight: 640, show: false,
    title: 'Ultimate Satisfactory Production Planner',
    backgroundColor: dark ? '#0f1720' : '#f4f1e8',
    webPreferences: {
      preload: preloadFile, contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false, spellcheck: false,
    },
  });
  w.once('ready-to-show', () => w.show());
  w.webContents.on('did-finish-load', () => { for (const e of startupErrors.splice(0)) w.webContents.send(EVENT_CHANNEL, e); });
  if (rendererUrl) void w.loadURL(rendererUrl);
  else void w.loadFile(rendererFile);
  return w;
}

async function main(): Promise<void> {
  await app.whenReady();
  lockDownNetwork();

  const settings = new SettingsStore(path.join(app.getPath('userData'), 'settings.json'));
  const files = new FileAccess();
  const engine = createEngine();
  engine.onStatus((status) => broadcast({ type: 'status', status }));
  engine.start();

  const watcher = new SaveWatcher({
    folder: null,
    onStatus: (status) => broadcast({ type: 'saves', status }),
    onDetected: (save) => broadcast({ type: 'save-detected', save }),
  });
  const deps = { watcher, files, defaultSaveFolder: () => defaultSaveFolder(installEnv()) };
  followSaveFolder(deps, settings.settings.saveFolder);
  watcher.start();

  const projectSession = new ProjectSession({
    importer: { importWorld: (args) => engine.call('importWorld', args) },
    allows: (f) => files.allows(f),
    onChange: (project) => { broadcast({ type: 'project', project }); refreshMenu(); },
    onFoldError: (e) => broadcast({ type: 'error', error: { ...toIpcError(e), message: `Pending edits were not folded (they stay in the journal): ${toIpcError(e).message}` } }),
    planHash: planContentHash,
  });
  // Draft allocation: compile in the Engine, solve through its solver port, store results in the project.
  const allocation = new AllocationService({ session: projectSession, engine, planning: domainPlanning, emit: broadcast });

  const appInfo = (): AppInfo => ({
    contractVersion: CONTRACT_VERSION,
    appVersion: app.getVersion(),
    electron: process.versions.electron ?? '',
    node: process.versions.node,
    platform: process.platform,
    systemTheme: nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
    dev: rendererUrl !== null,
  });

  const handlers = createHandlers({
    session: projectSession, allocation, planning: domainPlanning, settings, watcher, files,
    dialogs: electronDialogs(() => win, { saveFolder: () => watcher.currentFolder, projects: () => app.getPath('documents') }),
    appInfo,
    status: () => engine.status(),
    locate: () => locateInstall(installEnv()),
    defaultSaveFolder: deps.defaultSaveFolder,
    emit: broadcast,
  });
  const router: Router = createRouter(handlers, { onInternalError: (name, e) => console.error(`[ussp] ${name} failed:`, e) });

  for (const name of REQUEST_NAMES) {
    ipcMain.handle(`${INVOKE_PREFIX}${name}`, (event, payload: unknown) => {
      if (!trustedSender(event.senderFrame?.url)) return { ok: false, error: { code: 'NOT_ALLOWED', message: 'Untrusted sender.' } };
      return router(name, payload);
    });
  }

  // Menu items reuse the IPC handlers, so they get the same validation and errors.
  const viaMenu = (name: (typeof REQUEST_NAMES)[number], payload?: unknown) => {
    void router(name, payload).then((r) => {
      if (!r.ok) broadcast({ type: 'error', error: r.error });
      else if (name === 'project:close') broadcast({ type: 'project', project: null });
      refreshMenu();
    });
  };
  function refreshMenu(): void {
    Menu.setApplicationMenu(buildMenu({
      newProject: () => viaMenu('project:new'),
      openProject: () => viaMenu('project:open'),
      openRecent: (p) => viaMenu('project:open', { path: p }),
      save: () => viaMenu('project:save'),
      exportCopy: () => viaMenu('project:export'),
      closeProject: () => viaMenu('project:close'),
      command: (command: MenuCommand) => broadcast({ type: 'command', command }),
      quit: () => app.quit(),
    }, { recent: settings.recent(), projectOpen: projectSession.isOpen, dev: rendererUrl !== null, mac: process.platform === 'darwin' }));
  }
  refreshMenu();

  // Reopen the last project (its journal replays on open).
  const last = settings.lastProject;
  if (settings.settings.reopenLast && last && existsSync(last)) {
    try {
      projectSession.open(last);
      settings.opened(last);
    } catch (e) {
      startupErrors.push({ type: 'error', error: { ...toIpcError(e), message: `The last project could not be reopened: ${toIpcError(e).message}` } });
    }
  }

  win = createWindow(settings);
  win.on('closed', () => { win = null; });

  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  app.on('activate', () => { if (!win) { win = createWindow(settings); win.on('closed', () => { win = null; }); } });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.on('before-quit', (e) => {
    if (quitting) return;
    e.preventDefault();
    quitting = true;
    watcher.stop();
    try {
      projectSession.close();
    } catch (err) {
      console.error('[ussp] closing the project failed (pending edits stay in the journal):', err);
    }
    void engine.close().finally(() => app.quit());
  });
}

void main();
