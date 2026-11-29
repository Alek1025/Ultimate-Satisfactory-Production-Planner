/**
 * The renderer <-> main IPC contract (architecture.md, "Processes": contextBridge + Zod-typed IPC).
 *
 * This file is shared: Main validates every request with these schemas, the preload exposes
 * `window.ussp` typed from them, and the renderer imports the types (and may import the schemas).
 * It must stay free of Node and Electron imports so the renderer bundle can use it.
 *
 * Shape of the API the preload exposes as `window.ussp` (see `UsspApi`):
 *
 *   const r = await window.ussp.invoke('project:open', {});      // -> IpcResult<ProjectSummary | null>
 *   if (r.ok) ... else r.error.code / r.error.message
 *   const off = window.ussp.onEvent((e) => { if (e.type === 'project') ... });
 *
 * Every call resolves to an `IpcResult`; nothing rejects across the bridge. `null` results mean the
 * player cancelled a dialog. Paths are plain strings, but Main only reads files the player picked in
 * a dialog, that the save watcher or install locator reported, or that belong to a project the
 * player opened (`NOT_ALLOWED` otherwise).
 *
 * UI copy rule (CLAUDE.md): nothing here is a recommendation. Status values state facts.
 */
import { z } from 'zod';
import type { JsonObject } from '../project/canonical';
import type { PlanEdit } from '../project/edits';
import type { AllocationReceipt, Finding, NetworkView, TradeoffReceipt } from '../planning/types';
import type { SolveEvent } from '../solver/port';
import type { PlanResult } from '../solver/types';
import type { ManualEntry, WorldState } from '../world/types';

export { API_GLOBAL, CONTRACT_VERSION, EVENT_CHANNEL, INVOKE_PREFIX, REQUEST_NAMES } from './channels';

// ------------------------------------------------------------------ shared value schemas

export const ThemePref = z.enum(['system', 'dark', 'light']);
export type ThemePref = z.infer<typeof ThemePref>;

export const Settings = z.object({
  theme: ThemePref,
  railCollapsed: z.boolean(),
  /** SaveGames folder the watcher follows; null = the platform default. */
  saveFolder: z.string().nullable(),
  /** Reopen the last project on launch. */
  reopenLast: z.boolean(),
});
export type Settings = z.infer<typeof Settings>;
export const SettingsPatch = Settings.partial().strict();
export type SettingsPatch = z.infer<typeof SettingsPatch>;

export const AppInfo = z.object({
  contractVersion: z.number().int(),
  appVersion: z.string(),
  electron: z.string(),
  node: z.string(),
  platform: z.string(),
  /** Theme the OS currently prefers, for resolving `theme: 'system'`. */
  systemTheme: z.enum(['dark', 'light']),
  /** True when running from `electron-vite dev`. */
  dev: z.boolean(),
});
export type AppInfo = z.infer<typeof AppInfo>;

export const SourceKind = z.enum(['save', 'preset', 'manual', 'telemetry']);
export type SourceKind = z.infer<typeof SourceKind>;

/** A row of `world_snapshots` plus the labels stored with its observations. */
export const SnapshotInfo = z.object({
  id: z.string(),
  parent: z.string().nullable(),
  sourceKind: SourceKind,
  saveHash: z.string().nullable(),
  docsHash: z.string().nullable(),
  catalogHash: z.string().nullable(),
  createdAt: z.string(),
  /** File names the snapshot was imported from (display only; never used as identity). */
  sources: z.object({
    save: z.string().nullable(),
    docs: z.string().nullable(),
    catalog: z.string().nullable(),
  }),
  /** Session name from the save header, when the world reports one. */
  sessionName: z.string().nullable(),
});
export type SnapshotInfo = z.infer<typeof SnapshotInfo>;

export const ProjectSummary = z.object({
  path: z.string(),
  /** File name without `.ussp`. */
  name: z.string(),
  /** Ref HEAD points at (`main` or a fork). */
  ref: z.string(),
  /** Head revision id of that ref. */
  revision: z.string(),
  /** Journal entries not yet folded into a revision. They are durable already. */
  pending: z.number().int(),
  /** World snapshot the working plan is based on. */
  worldBase: z.string().nullable(),
  snapshotCount: z.number().int(),
  /** What opening the file replayed (crash recovery facts). */
  recovery: z.object({
    pendingReplayed: z.number().int(),
    migratedFrom: z.number().int().nullable(),
  }),
});
export type ProjectSummary = z.infer<typeof ProjectSummary>;

export const RecentProject = z.object({
  path: z.string(),
  name: z.string(),
  openedAt: z.string(),
  exists: z.boolean(),
});
export type RecentProject = z.infer<typeof RecentProject>;

export const FileKind = z.enum(['docs', 'save', 'catalog']);
export type FileKind = z.infer<typeof FileKind>;

export const PickedFile = z.object({
  kind: FileKind,
  path: z.string(),
  name: z.string(),
  sizeBytes: z.number(),
  modifiedAt: z.string(),
});
export type PickedFile = z.infer<typeof PickedFile>;

/** Files found in known install locations (Steam libraries, Epic) and the default save folder. */
export const InstallCandidates = z.object({
  docs: z.array(PickedFile),
  saveFolder: z.string().nullable(),
});
export type InstallCandidates = z.infer<typeof InstallCandidates>;

export const DetectedSave = z.object({
  path: z.string(),
  name: z.string(),
  /** Sub-folder under SaveGames (the platform account id), if any. */
  folder: z.string().nullable(),
  sizeBytes: z.number(),
  modifiedAt: z.string(),
});
export type DetectedSave = z.infer<typeof DetectedSave>;

export const WatcherStatus = z.object({
  folder: z.string().nullable(),
  /** watching: folder exists and is followed; missing: folder not there (rechecked); off: no folder known. */
  state: z.enum(['watching', 'missing', 'off', 'error']),
  message: z.string().nullable(),
  /** Newest first. */
  saves: z.array(DetectedSave),
});
export type WatcherStatus = z.infer<typeof WatcherStatus>;

export const EngineState = z.enum(['starting', 'ready', 'busy', 'restarting', 'failed']);
export const SolverState = z.enum(['starting', 'ready', 'failed', 'stopped']);
export const ProcessStatus = z.object({
  engine: z.object({
    state: EngineState,
    restarts: z.number().int(),
    message: z.string().nullable(),
  }),
  solver: z.object({
    state: SolverState,
    /** Live solver processes (running solves + the warm spare). */
    processes: z.number().int(),
    spareReady: z.boolean(),
  }),
});
export type ProcessStatus = z.infer<typeof ProcessStatus>;

const isJsonObject = (v: unknown) => typeof v === 'object' && v !== null && !Array.isArray(v);
/** A JSON object whose schema another module owns (src/planning validates charter and network). */
export const JsonObjectValue = z.custom<JsonObject>(isJsonObject);

/**
 * Working plan of a ref: head revision + pending journal edits. The charter and network
 * documents' schemas are owned by src/planning; Main validates them before journaling.
 */
export const PlanView = z.object({
  ref: z.string(),
  base: z.string(),
  pending: z.number().int(),
  worldBase: z.string().nullable(),
  /**
   * SHA-256 of the canonical JSON of {worldBase, charter, network}. The identity of the plan's
   * content: it does not change when pending edits are committed, and two forks with the same
   * content have the same hash. Receipts record it at dispatch.
   */
  planHash: z.string(),
  charter: JsonObjectValue,
  network: JsonObjectValue,
});
export type PlanView = z.infer<typeof PlanView>;

/** Shape-checked here; Main re-validates strictly with `parsePlanEdit`. */
export const PlanEditInput = z.custom<PlanEdit>((v) => typeof v === 'object' && v !== null && typeof (v as { kind?: unknown }).kind === 'string');

export const ImportRequest = z.object({
  docsPath: z.string().optional(),
  savePath: z.string().optional(),
  catalogPath: z.string().optional(),
  /** Reject the CatalogPack unless its SHA-256 matches (hex). */
  expectedCatalogHash: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  /** Make the new snapshot the plan's world base (default true). */
  select: z.boolean().optional(),
}).strict();
export type ImportRequest = z.infer<typeof ImportRequest>;

export const ImportOutcome = z.object({
  snapshot: SnapshotInfo,
  project: ProjectSummary,
  /** The same inputs were imported before; the existing snapshot was reused. */
  duplicate: z.boolean(),
  /** Facts the importer reported (unknown classes kept, fields unavailable, ...). */
  notes: z.array(z.string()),
});
export type ImportOutcome = z.infer<typeof ImportOutcome>;

/**
 * The composed World State of a snapshot as produced by `src/world` (`importWorld`). Main stores
 * it whole in the snapshot's observations blob, so provenance survives switching snapshots, and
 * returns it unchanged. Its type is owned by the world module.
 */
export const WorldPayload = z.custom<WorldState>((v) => typeof v === 'object' && v !== null);
export type WorldPayload = WorldState;

/** Shape-checked here; the Engine validates strictly with `parseManualEntries`. */
export const ManualEntryInput = z.custom<ManualEntry>((v) => typeof v === 'object' && v !== null && typeof (v as { nodeId?: unknown }).nodeId === 'string');

export const ManualRequest = z.object({
  /** The full manual layer (replaces the base snapshot's entries). */
  entries: z.array(ManualEntryInput).max(10_000),
  /** Snapshot to recompose from; default the plan's world base. */
  baseSnapshotId: z.string().optional(),
  /** Make the new snapshot the plan's world base (default true). */
  select: z.boolean().optional(),
}).strict();
export type ManualRequest = z.infer<typeof ManualRequest>;

export const WorldView = z.object({
  snapshot: SnapshotInfo,
  world: WorldPayload,
});
export type WorldView = z.infer<typeof WorldView>;

// ------------------------------------------------------------------ M2: plan documents, Check plan, Draft allocation, forks, Options

export const PlanDocName = z.enum(['charter', 'network']);
export type PlanDocName = z.infer<typeof PlanDocName>;

/** Ref names as the store accepts them (`main`, forks). */
export const RefName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/, 'letters, digits, . _ / - (up to 100)');

const OpId = z.string().min(1).max(200);
const Sha = z.string().regex(/^[0-9a-f]{64}$/);

/** A Checker or Compiler finding (src/planning/types.ts `Finding`): code, severity, factual message, refs, tier. */
export const CheckFinding = z.custom<Finding>((v) => isJsonObject(v) && typeof (v as { code?: unknown }).code === 'string' && typeof (v as { message?: unknown }).message === 'string');
export type CheckFinding = Finding;

export const CheckReport = z.object({
  ref: z.string(),
  planHash: z.string(),
  worldBase: z.string(),
  /** Phase checked (null: the charter's active phase). */
  phase: z.string().nullable(),
  findings: z.array(CheckFinding),
  /** Findings by severity. */
  counts: z.object({ bad: z.number().int(), warn: z.number().int(), info: z.number().int() }),
  checkedAt: z.string(),
});
export type CheckReport = z.infer<typeof CheckReport>;

/**
 * Everything fixed when Draft allocation is dispatched. The fingerprint is taken here and never
 * changes afterwards: edits made while the solve runs do not touch it, and the result is stored
 * under it.
 */
export const DispatchReceipt = z.object({
  fingerprint: Sha,
  ref: z.string(),
  /** Head revision of the ref at dispatch, and how many pending edits were on top of it. */
  baseRevision: z.string(),
  pendingAtDispatch: z.number().int(),
  planHash: z.string(),
  worldBase: z.string(),
  inputs: z.object({
    docsHash: z.string().nullable(),
    catalogHash: z.string().nullable(),
    saveHash: z.string().nullable(),
  }),
  solverVersion: z.string(),
  dispatchedAt: z.string(),
  /** Phase the allocation was compiled for. */
  phase: z.object({ id: z.string(), name: z.string() }).nullable(),
  /**
   * Compiler findings at dispatch (none blocking, but a non-blocking `bad` such as a corridor over
   * its cap can appear), and facts that make the receipt Provisional.
   */
  findings: z.array(CheckFinding),
  provisional: z.array(z.string()),
});
export type DispatchReceipt = z.infer<typeof DispatchReceipt>;

/** One solver event (src/solver/port.ts): `stage`, `final` or `engine-error`. */
export const SolveEventValue = z.custom<SolveEvent>((v) => isJsonObject(v) && ['stage', 'final', 'engine-error'].includes((v as { type?: unknown }).type as string));
export const PlanResultValue = z.custom<PlanResult>((v) => isJsonObject(v) && (v as { schemaVersion?: unknown }).schemaVersion === 1);
/** src/planning `summarizeAllocation`: goals met, whole-building recheck, standing, metrics, sensitivity. */
export const AllocationReceiptValue = z.custom<AllocationReceipt>((v) => isJsonObject(v) && (v as { schema?: unknown }).schema === 'ussp/allocation-receipt@1');
/** src/planning `compareOptions`. Never ranks. */
export const TradeoffReceiptValue = z.custom<TradeoffReceipt>((v) => isJsonObject(v) && (v as { schema?: unknown }).schema === 'ussp/tradeoff-receipt@1');
/** src/planning `describeNetwork`: Atlas overlay data for one phase. */
export const NetworkViewValue = z.custom<NetworkView>((v) => isJsonObject(v) && Array.isArray((v as { corridors?: unknown }).corridors));

/**
 * A finished allocation as stored in the project (`solve_results`, keyed by fingerprint). Only
 * complete solves are stored; a partial or failed solve is reported but never cached.
 */
export const StoredAllocation = z.object({
  format: z.literal('ussp.desktop/allocation@1'),
  fingerprint: Sha,
  receipt: DispatchReceipt,
  outcome: z.literal('complete'),
  stage: z.object({ done: z.number().int(), total: z.number().int() }),
  result: PlanResultValue,
  allocation: AllocationReceiptValue,
  finishedAt: z.string(),
});
export type StoredAllocation = z.infer<typeof StoredAllocation>;

/**
 * Names and unlock facts for the Charter pickers, from the world base's Docs file and save.
 * `unlocked` is null when the snapshot has no save (unlocks unknown). Names are null when the Docs
 * file has no label for a class.
 */
export const PlanCatalog = z.object({
  snapshotId: z.string(),
  language: z.string(),
  items: z.array(z.object({ id: z.string(), name: z.string().nullable(), form: z.enum(['solid', 'liquid', 'gas', 'invalid']), raw: z.boolean(), unit: z.enum(['items', 'm³']) })),
  recipes: z.array(z.object({ id: z.string(), name: z.string().nullable(), building: z.string(), buildingName: z.string().nullable(), alternate: z.boolean(), unlocked: z.boolean().nullable() })),
  generators: z.array(z.object({ id: z.string(), name: z.string().nullable(), kind: z.enum(['fuel', 'nuclear', 'geothermal']), powerMW: z.number(), fuels: z.array(z.string()), unlocked: z.boolean().nullable() })),
  transports: z.array(z.object({ id: z.string(), name: z.string().nullable(), medium: z.enum(['belt', 'pipe', 'lift']), ratePerMin: z.number(), unlocked: z.boolean().nullable() })),
});
export type PlanCatalog = z.infer<typeof PlanCatalog>;

export const AllocationState = z.enum(['running', 'complete', 'partial', 'engine-error', 'cancelled']);
export type AllocationState = z.infer<typeof AllocationState>;

/** A Draft allocation run in this session. */
export const AllocationJob = z.object({
  solveId: z.string(),
  receipt: DispatchReceipt,
  state: AllocationState,
  stage: z.object({ done: z.number().int(), total: z.number().int() }),
  /** Plan after the last finished stage (or the final result). */
  latest: PlanResultValue.nullable(),
  /** The terminal event, once there is one. */
  terminal: SolveEventValue.nullable(),
  /** Summary of a complete or partial final (null while running and after an engine error). */
  allocation: AllocationReceiptValue.nullable(),
  /** The result was written to the project under `receipt.fingerprint`. */
  stored: z.boolean(),
  /** The ref's plan content differs from what was dispatched (a fact; the result keeps its fingerprint). */
  planChangedSinceDispatch: z.boolean(),
});
export type AllocationJob = z.infer<typeof AllocationJob>;

export const DraftRequest = z.object({
  /** Ref to allocate; default HEAD's ref. */
  ref: RefName.optional(),
  /** Wall-clock limit; reaching it gives "Partial · stage k of n". */
  timeoutMs: z.number().int().min(100).max(3_600_000).optional(),
  /** Serve a stored result with the same fingerprint instead of solving (default true). */
  reuse: z.boolean().optional(),
  /** Phase to allocate; default the charter's active phase. */
  phase: z.string().min(1).max(200).optional(),
}).strict();
export type DraftRequest = z.infer<typeof DraftRequest>;

export const DraftTicket = z.object({
  receipt: DispatchReceipt,
  /** Null when a stored result was served (`cached`); otherwise follow `allocation` events with this id. */
  solveId: z.string().nullable(),
  cached: StoredAllocation.nullable(),
});
export type DraftTicket = z.infer<typeof DraftTicket>;

/** What a ref's current plan compiles to, and the stored result for that fingerprint, without solving. */
export const AllocationLookup = z.object({
  ref: z.string(),
  planHash: z.string(),
  receipt: DispatchReceipt,
  result: StoredAllocation.nullable(),
});
export type AllocationLookup = z.infer<typeof AllocationLookup>;

export const AllocationSummary = z.object({
  fingerprint: Sha,
  receipt: DispatchReceipt,
  /** PlanResult status. */
  status: z.string(),
  standing: z.string(),
  finishedAt: z.string(),
});
export type AllocationSummary = z.infer<typeof AllocationSummary>;

export const ForkInfo = z.object({
  name: z.string(),
  revision: z.string(),
  pending: z.number().int(),
  /** HEAD points at this ref. */
  head: z.boolean(),
  worldBase: z.string().nullable(),
  planHash: z.string(),
  message: z.string(),
  createdAt: z.string(),
});
export type ForkInfo = z.infer<typeof ForkInfo>;

export const RevisionInfo = z.object({
  id: z.string(),
  parents: z.array(z.string()),
  worldBase: z.string().nullable(),
  message: z.string(),
  createdAt: z.string(),
});
export type RevisionInfo = z.infer<typeof RevisionInfo>;

/** One side of an Options comparison. `error` says why it has no receipt (e.g. NO_TARGETS). */
export const OptionSide = z.object({
  ref: z.string(),
  revision: z.string(),
  pending: z.number().int(),
  planHash: z.string(),
  worldBase: z.string().nullable(),
  receipt: DispatchReceipt.nullable(),
  result: StoredAllocation.nullable(),
  error: z.lazy(() => IpcError).nullable(),
});
export type OptionSide = z.infer<typeof OptionSide>;

/**
 * Two forks side by side. Facts only: there is no ranking, score or preferred side, and the
 * sides come back in the order asked.
 */
export const OptionsComparison = z.object({
  sides: z.tuple([OptionSide, OptionSide]),
  sameWorldBase: z.boolean(),
  /** src/planning `compareOptions` on both stored allocations; null unless both sides have one. */
  tradeoff: TradeoffReceiptValue.nullable(),
});
export type OptionsComparison = z.infer<typeof OptionsComparison>;

// ------------------------------------------------------------------ requests

const Empty = z.object({}).strict().optional();
const OptionalPath = z.object({ path: z.string().optional() }).strict().optional();

/**
 * Every request: `req` validates the renderer's payload, `res` describes the success value.
 * Keep names `area:verb`.
 */
export const requests = {
  'app:info': { req: Empty, res: AppInfo },
  'settings:get': { req: Empty, res: Settings },
  'settings:update': { req: SettingsPatch, res: Settings },

  /** The open project, or null. */
  'project:current': { req: Empty, res: ProjectSummary.nullable() },
  'project:recent': { req: Empty, res: z.array(RecentProject) },
  /** Create a project. No path: Main shows a save dialog (null if cancelled). */
  'project:new': { req: OptionalPath, res: ProjectSummary.nullable() },
  /** Open a project. No path: Main shows an open dialog (null if cancelled). */
  'project:open': { req: OptionalPath, res: ProjectSummary.nullable() },
  /** Fold pending journal edits into a revision ("Save"). */
  'project:save': { req: z.object({ message: z.string().max(500).optional() }).strict().optional(), res: ProjectSummary },
  /** Write a standalone copy (VACUUM INTO). No path: save dialog (null if cancelled). */
  'project:export': { req: OptionalPath, res: z.object({ path: z.string() }).nullable() },
  'project:close': { req: Empty, res: z.null() },
  /** Journal one edit against HEAD. `opId` makes retries idempotent. */
  'project:edit': { req: z.object({ edit: PlanEditInput, opId: z.string().min(1).max(200).optional() }).strict(), res: ProjectSummary },
  'project:plan': { req: Empty, res: PlanView },

  /** Show an open dialog for one input file. */
  'files:pick': { req: z.object({ kind: FileKind }).strict(), res: PickedFile.nullable() },
  /** Look for the Docs file in known install folders, and the default SaveGames folder. */
  'files:locate': { req: Empty, res: InstallCandidates },

  /** Parse and compose in the Engine, store a world snapshot, and (by default) select it. */
  'world:import': { req: ImportRequest, res: ImportOutcome },
  /** All snapshots in the project, newest first. */
  'world:snapshots': { req: Empty, res: z.array(SnapshotInfo) },
  /** A snapshot's World State. No id: the plan's world base (error NO_WORLD if none). */
  'world:get': { req: z.object({ snapshotId: z.string().optional() }).strict().optional(), res: WorldView },
  /**
   * Recompose a snapshot with a new manual layer: Main re-reads the base snapshot's source files
   * (refusing with FILE if any changed since), stores a new snapshot (parent = base,
   * sourceKind 'manual') and by default selects it.
   */
  'world:manual': { req: ManualRequest, res: ImportOutcome },
  /** Point the plan at another snapshot (journaled `setWorldBase`), or none. */
  'world:select': { req: z.object({ snapshotId: z.string().nullable() }).strict(), res: ProjectSummary },

  'saves:status': { req: Empty, res: WatcherStatus },
  /** Follow another SaveGames folder. `path` omitted: folder dialog; null: back to the default. */
  'saves:setFolder': { req: z.object({ path: z.string().nullable().optional() }).strict().optional(), res: WatcherStatus.nullable() },

  'status:get': { req: Empty, res: ProcessStatus },

  // ---------------------------------------------------------------- M2

  /**
   * Replace a whole plan document (charter or network) on HEAD's ref, or `ref`. Main validates it
   * with src/planning first (BAD_REQUEST with the issues otherwise) and journals one `set` edit.
   */
  'plan:replace': { req: z.object({ doc: PlanDocName, value: JsonObjectValue, ref: RefName.optional(), opId: OpId.optional() }).strict(), res: PlanView },
  /** The working plan of any ref (project:plan is HEAD's). */
  'plan:get': { req: z.object({ ref: RefName.optional() }).strict().optional(), res: PlanView },
  /** Check plan: caps and circuits against the world base, no LP. Errors: NO_WORLD, COMPILE. */
  'plan:check': { req: z.object({ ref: RefName.optional(), phase: z.string().min(1).max(200).optional() }).strict().optional(), res: CheckReport },
  /** Item, recipe, generator and transport names and unlocks of the world base. Errors: NO_WORLD, COMPILE (no Docs file). */
  'plan:catalog': { req: z.object({ snapshotId: z.string().optional() }).strict().optional(), res: PlanCatalog },
  /** Atlas overlay data (corridor caps and detents, contended nodes, elevation flags, circuits) for a phase. No LP. */
  'plan:describe': { req: z.object({ ref: RefName.optional(), phase: z.string().min(1).max(200).optional() }).strict().optional(), res: NetworkViewValue },

  /**
   * Draft allocation. Main captures the working plan, the Engine compiles it and takes the
   * fingerprint, and (unless a stored result with that fingerprint is reused) the solve starts and
   * streams `allocation` events. Errors: NO_WORLD, NO_TARGETS (the charter has no player-entered
   * target or maximize item), COMPILE, FILE (a source file changed since the snapshot), BUSY
   * (this ref already has a solve running).
   */
  'allocation:draft': { req: DraftRequest, res: DraftTicket },
  /** Stop a running solve. It ends with `final / partial` (reason cancelled). False if it had already ended. */
  'allocation:cancel': { req: z.object({ solveId: z.string() }).strict(), res: z.object({ cancelled: z.boolean() }) },
  /** Solves started in this session (running first, then newest first). */
  'allocation:jobs': { req: Empty, res: z.array(AllocationJob) },
  /** A stored result by fingerprint, or null. */
  'allocation:get': { req: z.object({ fingerprint: Sha }).strict(), res: StoredAllocation.nullable() },
  /** Compile a ref's current plan (no solve) and return its receipt and any stored result. */
  'allocation:lookup': { req: z.object({ ref: RefName.optional(), phase: z.string().min(1).max(200).optional() }).strict().optional(), res: AllocationLookup },
  /** Stored results, newest first. */
  'allocation:history': { req: z.object({ limit: z.number().int().min(1).max(500).optional() }).strict().optional(), res: z.array(AllocationSummary) },

  'fork:list': { req: Empty, res: z.array(ForkInfo) },
  /** New ref at `from`'s head (default HEAD), carrying over `from`'s pending edits. Checks it out unless `checkout: false`. */
  'fork:create': { req: z.object({ name: RefName, from: RefName.optional(), checkout: z.boolean().optional() }).strict(), res: ProjectSummary },
  'fork:checkout': { req: z.object({ name: RefName }).strict(), res: ProjectSummary },
  /** Delete a fork (not HEAD's ref). Refused with PROJECT/PENDING_EDITS unless `discardPending`. */
  'fork:delete': { req: z.object({ name: RefName, discardPending: z.boolean().optional() }).strict(), res: ProjectSummary },
  /** First-parent history of a ref, newest first. */
  'fork:log': { req: z.object({ ref: RefName.optional(), limit: z.number().int().min(1).max(500).optional() }).strict().optional(), res: z.array(RevisionInfo) },

  /** Two refs side by side with their receipts and stored results. Retrieval only; nothing is solved or ranked. */
  'options:compare': { req: z.object({ refs: z.tuple([RefName, RefName]), phase: z.string().min(1).max(200).optional() }).strict(), res: OptionsComparison },
} as const;

export type RequestName = keyof typeof requests;
export type RequestOf<K extends RequestName> = z.input<(typeof requests)[K]['req']>;
export type ResponseOf<K extends RequestName> = z.output<(typeof requests)[K]['res']>;

export function isRequestName(name: unknown): name is RequestName {
  return typeof name === 'string' && Object.prototype.hasOwnProperty.call(requests, name);
}

// ------------------------------------------------------------------ results and errors

export const ERROR_CODES = [
  /** The payload failed validation. */
  'BAD_REQUEST',
  /** The request needs an open project. */
  'NO_PROJECT',
  /** The plan has no world base, and no snapshot id was given. */
  'NO_WORLD',
  /** A path the player did not pick or open in this session. */
  'NOT_ALLOWED',
  /** A file is missing or unreadable. */
  'FILE',
  /** The .ussp store refused (detail.code is the ProjectError code: EXISTS, NOT_A_PROJECT, ...). */
  'PROJECT',
  /** The CatalogPack's SHA-256 did not match `expectedCatalogHash`. */
  'CATALOG_HASH_MISMATCH',
  /** The importer rejected an input (detail.code carries the importer's code if it has one). */
  'IMPORT',
  /** The Engine process crashed or restarted during the call. */
  'ENGINE_CRASHED',
  /** The Engine process is not available. */
  'ENGINE_UNAVAILABLE',
  /** Another call of the same kind is running. */
  'BUSY',
  /** Draft allocation needs at least one player-entered target rate or maximize item. */
  'NO_TARGETS',
  /** The compiler rejected the plan (detail.issues lists why). */
  'COMPILE',
  /** No such solve, fork or stored result. */
  'NOT_FOUND',
  'INTERNAL',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export const IpcError = z.object({
  code: z.enum(ERROR_CODES),
  message: z.string(),
  detail: z.record(z.string(), z.unknown()).optional(),
});
export type IpcError = z.infer<typeof IpcError>;

export type IpcResult<T> = { ok: true; value: T } | { ok: false; error: IpcError };

// ------------------------------------------------------------------ events (main -> renderer)

/** Menu items that the renderer acts on (Main handles New/Open/Save/Export/Close itself). */
export const MenuCommand = z.enum(['toggle-theme', 'toggle-rail', 'import-world', 'show-world', 'show-atlas']);
export type MenuCommand = z.infer<typeof MenuCommand>;

export const AppEvent = z.discriminatedUnion('type', [
  /** The open project changed (opened, closed, edited, saved, imported, recovered). */
  z.object({ type: z.literal('project'), project: ProjectSummary.nullable() }),
  /** Settings changed (from any window or the menu). */
  z.object({ type: z.literal('settings'), settings: Settings }),
  /** Watcher state or the save list changed. */
  z.object({ type: z.literal('saves'), status: WatcherStatus }),
  /** A save file appeared or was rewritten and has stopped changing. A fact; nothing is imported. */
  z.object({ type: z.literal('save-detected'), save: DetectedSave }),
  z.object({ type: z.literal('status'), status: ProcessStatus }),
  z.object({ type: z.literal('command'), command: MenuCommand }),
  /**
   * A Draft allocation solve moved: one `stage`, then exactly one `final` or `engine-error`.
   * `fingerprint` is the one taken at dispatch. `stored` is true on the terminal event once the
   * result was written to the project.
   */
  z.object({
    type: z.literal('allocation'), solveId: z.string(), ref: z.string(), fingerprint: z.string(), event: SolveEventValue, stored: z.boolean(),
    /** On a complete or partial `final`: the summarized receipt. Otherwise null. */
    allocation: AllocationReceiptValue.nullable(),
  }),
  /** A background failure the renderer may show (e.g. an idle fold failed; edits stay pending). */
  z.object({ type: z.literal('error'), error: IpcError }),
]);
export type AppEvent = z.infer<typeof AppEvent>;

// ------------------------------------------------------------------ the preload API

export interface UsspApi {
  readonly contractVersion: number;
  invoke<K extends RequestName>(name: K, ...req: undefined extends RequestOf<K> ? [req?: RequestOf<K>] : [req: RequestOf<K>]): Promise<IpcResult<ResponseOf<K>>>;
  /** Subscribe to Main's events; returns an unsubscribe function. */
  onEvent(listener: (event: AppEvent) => void): () => void;
}
