/**
 * Validates renderer requests against contract.ts and turns every outcome into an IpcResult:
 * nothing throws across the bridge. Responses are checked against the contract as well, so a
 * drift between Main and the contract is reported as INTERNAL instead of reaching the UI.
 */
import { ZodError, type z } from 'zod';
import { ERROR_CODES, isRequestName, requests, type ErrorCode, type IpcError, type IpcResult, type RequestName, type ResponseOf } from '../contract';

export type RequestPayload<K extends RequestName> = z.output<(typeof requests)[K]['req']>;
export type Handlers = { [K in RequestName]: (req: RequestPayload<K>) => Promise<ResponseOf<K>> | ResponseOf<K> };

export type Router = (name: string, payload?: unknown) => Promise<IpcResult<unknown>>;

export function toIpcError(e: unknown): IpcError {
  if (e instanceof ZodError) {
    return { code: 'BAD_REQUEST', message: e.issues.map((i) => `${i.path.join('.') || '(request)'}: ${i.message}`).join('; ') };
  }
  const err = e as { code?: unknown; message?: unknown; detail?: unknown } | null;
  const message = typeof err?.message === 'string' ? err.message : String(e);
  const code = typeof err?.code === 'string' && (ERROR_CODES as readonly string[]).includes(err.code) ? (err.code as ErrorCode) : 'INTERNAL';
  const detail = err?.detail && typeof err.detail === 'object' ? (err.detail as Record<string, unknown>) : undefined;
  return detail ? { code, message, detail } : { code, message };
}

export function createRouter(handlers: Handlers, opts: { onInternalError?: (name: string, e: unknown) => void } = {}): Router {
  return async (name, payload) => {
    if (!isRequestName(name)) return { ok: false, error: { code: 'BAD_REQUEST', message: `Unknown request "${String(name)}".` } };
    const spec = requests[name];
    const parsed = spec.req.safeParse(payload);
    if (!parsed.success) return { ok: false, error: toIpcError(parsed.error) };
    try {
      const handler = handlers[name] as (req: unknown) => unknown;
      const value = await handler(parsed.data);
      const checked = spec.res.safeParse(value);
      if (!checked.success) {
        opts.onInternalError?.(name, checked.error);
        return { ok: false, error: { code: 'INTERNAL', message: `The response to ${name} did not match the contract.` } };
      }
      return { ok: true, value: checked.data };
    } catch (e) {
      const error = toIpcError(e);
      if (error.code === 'INTERNAL') opts.onInternalError?.(name, e);
      return { ok: false, error };
    }
  };
}
