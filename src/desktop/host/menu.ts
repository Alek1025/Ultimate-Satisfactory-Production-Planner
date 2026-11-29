// The application menu (Electron only). Project lifecycle runs through the same handlers as IPC.
import { Menu, type MenuItemConstructorOptions } from 'electron';
import type { MenuCommand, RecentProject } from '../contract';

export interface MenuActions {
  newProject(): void;
  openProject(): void;
  openRecent(path: string): void;
  save(): void;
  exportCopy(): void;
  closeProject(): void;
  command(c: MenuCommand): void;
  quit(): void;
}

export function buildMenu(a: MenuActions, o: { recent: RecentProject[]; projectOpen: boolean; dev: boolean; mac: boolean }): Menu {
  const recent: MenuItemConstructorOptions[] = o.recent.length === 0
    ? [{ label: 'No recent projects', enabled: false }]
    : o.recent.map((r) => ({ label: r.exists ? r.name : `${r.name} (missing)`, enabled: r.exists, click: () => a.openRecent(r.path) }));
  const template: MenuItemConstructorOptions[] = [
    ...(o.mac ? [{ role: 'appMenu' as const }] : []),
    {
      label: '&File',
      submenu: [
        { label: 'New Project…', accelerator: 'CmdOrCtrl+N', click: a.newProject },
        { label: 'Open Project…', accelerator: 'CmdOrCtrl+O', click: a.openProject },
        { label: 'Open Recent', submenu: recent },
        { type: 'separator' },
        { label: 'Save', accelerator: 'CmdOrCtrl+S', enabled: o.projectOpen, click: a.save },
        { label: 'Export a Copy…', accelerator: 'CmdOrCtrl+Shift+E', enabled: o.projectOpen, click: a.exportCopy },
        { label: 'Import World…', accelerator: 'CmdOrCtrl+I', enabled: o.projectOpen, click: () => a.command('import-world') },
        { type: 'separator' },
        { label: 'Close Project', accelerator: 'CmdOrCtrl+Shift+W', enabled: o.projectOpen, click: a.closeProject },
        ...(o.mac ? [] : [{ type: 'separator' as const }, { label: 'Exit', click: a.quit }]),
      ],
    },
    { role: 'editMenu' },
    {
      label: '&View',
      submenu: [
        { label: 'Atlas', accelerator: 'CmdOrCtrl+1', click: () => a.command('show-atlas') },
        { label: 'World && Library', accelerator: 'CmdOrCtrl+2', click: () => a.command('show-world') },
        { type: 'separator' },
        { label: 'Toggle Theme', accelerator: 'CmdOrCtrl+Shift+L', click: () => a.command('toggle-theme') },
        { label: 'Collapse Rail', accelerator: 'CmdOrCtrl+B', click: () => a.command('toggle-rail') },
        { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(o.dev ? [{ type: 'separator' as const }, { role: 'reload' as const }, { role: 'toggleDevTools' as const }] : []),
      ],
    },
    { role: 'windowMenu' },
  ];
  return Menu.buildFromTemplate(template);
}
