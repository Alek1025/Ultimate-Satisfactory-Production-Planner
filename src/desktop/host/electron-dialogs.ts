// Native dialogs for the handlers (Electron only).
import { dialog, type BrowserWindow } from 'electron';
import type { FileKind } from '../contract';
import type { Dialogs } from './handlers';

const FILTERS: Record<FileKind, { title: string; filters: Electron.FileFilter[] }> = {
  docs: { title: 'Docs file (CommunityResources/Docs)', filters: [{ name: 'Docs JSON', extensions: ['json'] }] },
  save: { title: 'Satisfactory save', filters: [{ name: 'Satisfactory save', extensions: ['sav'] }] },
  catalog: { title: 'CatalogPack', filters: [{ name: 'CatalogPack JSON', extensions: ['json'] }] },
};
const PROJECT_FILTER = [{ name: 'USSP project', extensions: ['ussp'] }];

export function electronDialogs(win: () => BrowserWindow | null, defaults: { saveFolder(): string | null; projects(): string }): Dialogs {
  const open = async (o: Electron.OpenDialogOptions) => {
    const w = win();
    const r = w ? await dialog.showOpenDialog(w, o) : await dialog.showOpenDialog(o);
    return r.canceled || r.filePaths.length === 0 ? null : r.filePaths[0]!;
  };
  const save = async (o: Electron.SaveDialogOptions) => {
    const w = win();
    const r = w ? await dialog.showSaveDialog(w, o) : await dialog.showSaveDialog(o);
    return r.canceled || !r.filePath ? null : r.filePath;
  };
  return {
    pickFile: (kind) => {
      const f = FILTERS[kind];
      const folder = kind === 'save' ? defaults.saveFolder() : null;
      return open({ title: f.title, filters: f.filters, properties: ['openFile'], ...(folder ? { defaultPath: folder } : {}) });
    },
    newProject: () => save({ title: 'New project', filters: PROJECT_FILTER, defaultPath: `${defaults.projects()}/Untitled.ussp`, properties: ['showOverwriteConfirmation'] }),
    openProject: () => open({ title: 'Open project', filters: PROJECT_FILTER, properties: ['openFile'], defaultPath: defaults.projects() }),
    exportProject: (name) => save({ title: 'Export a copy', filters: PROJECT_FILTER, defaultPath: `${defaults.projects()}/${name}`, properties: ['showOverwriteConfirmation'] }),
    pickFolder: (title, defaultPath) => open({ title, properties: ['openDirectory'], ...(defaultPath ? { defaultPath } : {}) }),
  };
}
