// The renderer's only door to Main: `window.ussp` from the preload (src/desktop/contract.ts).
// Nothing rejects across the bridge; every call resolves to an IpcResult.
import type { AppEvent, IpcResult, RequestName, RequestOf, ResponseOf, UsspApi } from '../../src/desktop/contract';
import { CONTRACT_VERSION } from '../../src/desktop/contract';

export function getApi(): UsspApi | null {
  const api = (globalThis as { ussp?: UsspApi }).ussp;
  return api && typeof api.invoke === 'function' ? api : null;
}

export function contractMismatch(api: UsspApi): string | null {
  return api.contractVersion === CONTRACT_VERSION
    ? null
    : `The desktop bridge speaks contract v${api.contractVersion}; this renderer was built for v${CONTRACT_VERSION}.`;
}

type Args<K extends RequestName> = undefined extends RequestOf<K> ? [req?: RequestOf<K>] : [req: RequestOf<K>];

export async function call<K extends RequestName>(name: K, ...req: Args<K>): Promise<IpcResult<ResponseOf<K>>> {
  const api = getApi();
  if (!api) return { ok: false, error: { code: 'ENGINE_UNAVAILABLE', message: 'The desktop bridge is not available in this window.' } };
  try {
    return await (api.invoke as (n: K, ...r: Args<K>) => Promise<IpcResult<ResponseOf<K>>>)(name, ...req);
  } catch (e) {
    // The contract says nothing rejects; treat a rejection as an internal fault rather than crash the UI.
    return { ok: false, error: { code: 'INTERNAL', message: (e as Error)?.message ?? String(e) } };
  }
}

export function onEvent(listener: (e: AppEvent) => void): () => void {
  return getApi()?.onEvent(listener) ?? (() => {});
}
