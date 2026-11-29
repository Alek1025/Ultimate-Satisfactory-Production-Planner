/**
 * Preload (bundled as out/preload/preload.cjs; the renderer is sandboxed and context-isolated).
 * Exposes exactly `window.ussp` (contract.ts's UsspApi): `invoke` for the listed requests and
 * `onEvent` for Main's push events. No Node, no raw ipcRenderer, no other channels.
 *
 * Imports here must stay dependency-free at runtime: a sandboxed preload cannot load
 * node_modules, so only `electron` and channels.ts are imported as values.
 */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { API_GLOBAL, CONTRACT_VERSION, EVENT_CHANNEL, INVOKE_PREFIX, REQUEST_NAMES } from './channels';
import type { AppEvent, IpcResult, UsspApi } from './contract';

const allowed = new Set<string>(REQUEST_NAMES);

const api: UsspApi = {
  contractVersion: CONTRACT_VERSION,
  invoke: (async (name: string, req?: unknown): Promise<IpcResult<unknown>> => {
    if (!allowed.has(name)) return { ok: false, error: { code: 'BAD_REQUEST', message: `Unknown request "${String(name)}".` } };
    try {
      return (await ipcRenderer.invoke(`${INVOKE_PREFIX}${name}`, req)) as IpcResult<unknown>;
    } catch (e) {
      return { ok: false, error: { code: 'INTERNAL', message: (e as Error)?.message ?? String(e) } };
    }
  }) as UsspApi['invoke'],
  onEvent(listener) {
    const handler = (_e: IpcRendererEvent, event: AppEvent) => listener(event);
    ipcRenderer.on(EVENT_CHANNEL, handler);
    return () => { ipcRenderer.removeListener(EVENT_CHANNEL, handler); };
  },
};

contextBridge.exposeInMainWorld(API_GLOBAL, api);
