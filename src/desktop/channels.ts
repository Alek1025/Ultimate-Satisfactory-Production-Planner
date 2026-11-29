/**
 * IPC constants with no dependencies, so the sandboxed preload can use them without pulling in
 * Zod (a sandboxed preload cannot load node_modules). contract.ts re-exports all of these, and a
 * test checks REQUEST_NAMES against contract.ts's `requests`.
 */
export const CONTRACT_VERSION = 2;

/** ipcMain.handle channel for request `name` is `${INVOKE_PREFIX}${name}`. */
export const INVOKE_PREFIX = 'ussp:';
/** Main -> renderer push channel; payload is an `AppEvent`. */
export const EVENT_CHANNEL = 'ussp:event';
/** Name of the global the preload defines (`window.ussp`). */
export const API_GLOBAL = 'ussp';

export const REQUEST_NAMES = [
  'app:info', 'settings:get', 'settings:update',
  'project:current', 'project:recent', 'project:new', 'project:open', 'project:save', 'project:export', 'project:close',
  'project:edit', 'project:plan',
  'files:pick', 'files:locate',
  'world:import', 'world:manual', 'world:snapshots', 'world:get', 'world:select',
  'saves:status', 'saves:setFolder',
  'status:get',
  'plan:replace', 'plan:get', 'plan:check', 'plan:describe', 'plan:catalog',
  'allocation:draft', 'allocation:cancel', 'allocation:jobs', 'allocation:get', 'allocation:lookup', 'allocation:history',
  'fork:list', 'fork:create', 'fork:checkout', 'fork:delete', 'fork:log',
  'options:compare',
] as const;
