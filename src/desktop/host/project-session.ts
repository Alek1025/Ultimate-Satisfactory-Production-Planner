/**
 * The open project in Main (the sole `.ussp` writer): lifecycle (new, open, save, export,
 * close), journaled edits with idle folding, and world snapshots imported through the Engine.
 *
 * Snapshots: each import stores the whole composed WorldState in the snapshot's observations
 * blob, together with the source files' paths, names and SHA-256s. So a snapshot's provenance is
 * kept byte-for-byte when the plan switches between snapshots, and a manual-layer edit can
 * recompose from the same files (refused if any of them changed since).
 */
import path from 'node:path';
import { canonicalJson, hashCanonical, type Json, type JsonObject } from '../../project/canonical';
import { ProjectError } from '../../project/errors';
import { AutoFolder } from '../../project/autofold';
import type { PlanEdit } from '../../project/edits';
import { ProjectStore, type Snapshot, type SourceKind, type WorkingState } from '../../project/store';
import type { WorldState } from '../../world/types';
import type { ErrorCode, ForkInfo, ImportOutcome, ImportRequest, ManualRequest, PlanView, ProjectSummary, RevisionInfo, SnapshotInfo, WorldView } from '../contract';
import type { ImportWorldArgs, SnapshotSources, SourceRef } from '../engine/protocol';

export class DesktopError extends Error {
  constructor(readonly code: ErrorCode, message: string, readonly detail?: Record<string, unknown>) {
    super(message);
    this.name = 'DesktopError';
  }
}

export interface WorldImporter {
  importWorld(args: ImportWorldArgs): Promise<WorldState>;
}

export interface ProjectSessionOptions {
  importer: WorldImporter;
  /** Whether the renderer may name this file (see FileAccess). */
  allows(file: string): boolean;
  onChange?: (project: ProjectSummary | null) => void;
  onFoldError?: (error: unknown) => void;
  idleFoldMs?: number;
  /**
   * Content hash of a working plan: {worldBase, charter, network}. Defaults to the SHA-256 of
   * its canonical JSON; Main passes src/planning's planContentHash so both sides agree.
   */
  planHash?: (content: { worldBase: string | null; charter: JsonObject; network: JsonObject }) => string;
}

/** A ref's working plan, captured at one instant (Draft allocation dispatch). */
export interface PlanSnapshot {
  /** Identity of the open project; compared with ProjectSession.token before writing results. */
  token: object;
  working: WorkingState;
  planHash: string;
}

export const defaultPlanHash = (c: { worldBase: string | null; charter: JsonObject; network: JsonObject }): string =>
  hashCanonical({ worldBase: c.worldBase, charter: c.charter, network: c.network });

export const OBSERVATIONS_FORMAT = 'ussp.desktop/world-snapshot@1';

interface StoredObservations {
  format: typeof OBSERVATIONS_FORMAT;
  sources: { docs: SourceRef | null; save: SourceRef | null; catalog: SourceRef | null };
  world: WorldState;
}

interface SnapshotMeta { sources: SnapshotInfo['sources']; sessionName: string | null }

export class ProjectSession {
  private store: ProjectStore | null = null;
  private folder: AutoFolder | null = null;
  private importing = false;
  private readonly meta = new Map<string, SnapshotMeta>();
  private readonly worlds = new Map<string, StoredObservations>();
  private readonly closeListeners = new Set<() => void>();
  private readonly hashPlan: NonNullable<ProjectSessionOptions['planHash']>;

  constructor(private readonly o: ProjectSessionOptions) {
    this.hashPlan = o.planHash ?? defaultPlanHash;
  }

  /** Identity of the open project (null when none). Changes on every open, create and close. */
  get token(): object | null {
    return this.store;
  }

  /** Called before the project closes (also when another project is opened over it). */
  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  get isOpen(): boolean {
    return this.store !== null;
  }

  get file(): string | null {
    return this.store?.file ?? null;
  }

  // ------------------------------------------------------------------ lifecycle

  create(file: string): ProjectSummary {
    const target = withExtension(file);
    const store = wrapProject(() => ProjectStore.create(target));
    return this.adopt(store);
  }

  open(file: string): ProjectSummary {
    const target = path.resolve(file);
    if (this.store && samePath(this.store.file, target)) return this.summary()!;
    const store = wrapProject(() => ProjectStore.open(target));
    return this.adopt(store);
  }

  /** Fold pending edits and close. Pending edits are durable either way (replayed on open). */
  close(): void {
    const store = this.store;
    if (!store) return;
    for (const l of [...this.closeListeners]) {
      try { l(); } catch { /* a failing listener must not keep the project open */ }
    }
    try {
      this.folder?.flush();
    } catch (e) {
      this.o.onFoldError?.(e);
    }
    this.folder?.dispose();
    this.folder = null;
    this.store = null;
    this.meta.clear();
    this.worlds.clear();
    store.close();
    this.o.onChange?.(null);
  }

  save(message?: string): ProjectSummary {
    const store = this.need();
    this.folder?.dispose();
    wrapProject(() => store.foldAll(message === undefined ? {} : { message }));
    return this.changed();
  }

  exportTo(file: string): string {
    const store = this.need();
    const target = withExtension(file);
    if (samePath(target, store.file)) throw new DesktopError('PROJECT', 'A project cannot be exported onto itself.', { code: 'INVALID' });
    return wrapProject(() => store.exportTo(target, { overwrite: true }));
  }

  summary(): ProjectSummary | null {
    const store = this.store;
    if (!store) return null;
    const w = store.working();
    return {
      path: store.file,
      name: path.basename(store.file).replace(/\.ussp$/i, ''),
      ref: w.ref,
      revision: w.base,
      pending: w.pending,
      worldBase: w.worldBase,
      snapshotCount: store.counts().world_snapshots ?? store.listSnapshots().length,
      recovery: { pendingReplayed: store.recovery.pendingTotal, migratedFrom: store.recovery.migratedFrom },
    };
  }

  // ------------------------------------------------------------------ plan edits

  edit(edit: PlanEdit, opId?: string, ref?: string): ProjectSummary {
    const store = this.need();
    wrapProject(() => store.journal(edit, { ...(opId === undefined ? {} : { opId }), ...(ref === undefined ? {} : { ref }) }));
    this.folder?.touch();
    return this.changed();
  }

  /** The working plan of a ref (default HEAD's). */
  plan(ref?: string): PlanView {
    const store = this.need();
    const w = wrapProject(() => store.working(ref));
    return { ref: w.ref, base: w.base, pending: w.pending, worldBase: w.worldBase, planHash: this.hashPlan(w), charter: w.charter, network: w.network };
  }

  /** Capture a ref's working plan now (a deep copy; later edits do not reach it). */
  capturePlan(ref?: string): PlanSnapshot {
    const store = this.need();
    const working = wrapProject(() => store.working(ref));
    return { token: store, working, planHash: this.hashPlan(working) };
  }

  /** Content hash of a ref's working plan, or null if the ref (or the project) is gone. */
  planHashOf(ref: string): string | null {
    const store = this.store;
    if (!store || store.ref(ref) === null) return null;
    return this.hashPlan(store.working(ref));
  }

  /** A snapshot's stored World State and the source files it was composed from. */
  snapshotForCompile(snapshotId: string): { world: WorldState; sources: SnapshotSources } {
    const store = this.need();
    const o = this.observations(wrapProject(() => store.getSnapshot(snapshotId)));
    return { world: o.world, sources: o.sources };
  }

  // ------------------------------------------------------------------ solve results

  /** Write a result into the project identified by token. False if that project is no longer open. */
  putSolveResult(token: object, fingerprint: string, value: Json, solverVersion: string): boolean {
    const store = this.store;
    if (!store || store !== token) return false;
    wrapProject(() => store.putSolveResult(fingerprint, value, solverVersion));
    return true;
  }

  getSolveResult(fingerprint: string): Json | null {
    const store = this.need();
    return wrapProject(() => store.getSolveResult(fingerprint))?.value ?? null;
  }

  listSolveResults(limit: number): { fingerprint: string; value: Json; createdAt: string }[] {
    const store = this.need();
    return wrapProject(() => store.listSolveResults(limit));
  }

  // ------------------------------------------------------------------ forks

  forks(): ForkInfo[] {
    const store = this.need();
    const head = store.head().ref;
    return store.listRefs().filter((r) => r.revision !== null).map((r) => {
      const w = store.working(r.name);
      const rev = store.getRevision(w.base);
      return {
        name: r.name, revision: w.base, pending: w.pending, head: r.name === head, worldBase: w.worldBase,
        planHash: this.hashPlan(w), message: rev.message, createdAt: rev.createdAt,
      };
    });
  }

  /** A new ref at from's head with from's pending edits copied; checked out unless checkout is false. */
  createFork(name: string, from?: string, checkout = true): ProjectSummary {
    const store = this.need();
    wrapProject(() => store.forkRef(name, from));
    if (checkout) wrapProject(() => store.checkout(name));
    this.folder?.touch();
    return this.changed();
  }

  checkout(name: string): ProjectSummary {
    const store = this.need();
    wrapProject(() => store.checkout(name));
    return this.changed();
  }

  deleteFork(name: string, discardPending = false): ProjectSummary {
    const store = this.need();
    wrapProject(() => store.deleteRef(name, { discardPending }));
    return this.changed();
  }

  log(ref?: string, limit = 50): RevisionInfo[] {
    const store = this.need();
    return wrapProject(() => store.log(ref ?? 'HEAD', limit)).map((r) => ({
      id: r.id, parents: r.parents, worldBase: r.worldBase, message: r.message, createdAt: r.createdAt,
    }));
  }

  // ------------------------------------------------------------------ world snapshots

  snapshots(): SnapshotInfo[] {
    const store = this.need();
    return store.listSnapshots().reverse().map((s) => this.info(s));
  }

  world(snapshotId?: string): WorldView {
    const store = this.need();
    const id = snapshotId ?? store.working().worldBase;
    if (!id) throw new DesktopError('NO_WORLD', 'The plan has no world snapshot yet.');
    const snap = wrapProject(() => store.getSnapshot(id));
    return { snapshot: this.info(snap), world: this.observations(snap).world };
  }

  select(snapshotId: string | null): ProjectSummary {
    const store = this.need();
    if (store.working().worldBase === snapshotId) return this.summary()!;
    wrapProject(() => store.journal({ kind: 'setWorldBase', snapshot: snapshotId }));
    this.folder?.touch();
    return this.changed();
  }

  async importWorld(req: ImportRequest): Promise<ImportOutcome> {
    this.need();
    for (const p of [req.docsPath, req.savePath, req.catalogPath]) {
      if (p !== undefined && !this.o.allows(p)) throw new DesktopError('NOT_ALLOWED', `${path.basename(p)} was not chosen in this session. Pick it again.`);
    }
    const args: ImportWorldArgs = {
      ...(req.docsPath !== undefined ? { docsPath: path.resolve(req.docsPath) } : {}),
      ...(req.savePath !== undefined ? { savePath: path.resolve(req.savePath) } : {}),
      ...(req.catalogPath !== undefined ? { catalogPath: path.resolve(req.catalogPath) } : {}),
      ...(req.expectedCatalogHash !== undefined ? { expectedCatalogHash: req.expectedCatalogHash.toLowerCase() } : {}),
    };
    return this.runImport(args, null, req.savePath !== undefined ? 'save' : 'preset', req.select !== false);
  }

  /** Recompose a snapshot from its own source files with a new manual layer. */
  async setManual(req: ManualRequest): Promise<ImportOutcome> {
    const store = this.need();
    const baseId = req.baseSnapshotId ?? store.working().worldBase;
    if (!baseId) throw new DesktopError('NO_WORLD', 'The plan has no world snapshot to add manual entries to.');
    const base = this.observations(wrapProject(() => store.getSnapshot(baseId)));
    const s = base.sources;
    const args: ImportWorldArgs = {
      ...(s.docs ? { docsPath: s.docs.path } : {}),
      ...(s.save ? { savePath: s.save.path } : {}),
      ...(s.catalog ? { catalogPath: s.catalog.path } : {}),
      ...(s.catalog?.sha256 ? { expectedCatalogHash: s.catalog.sha256 } : {}),
      manual: req.entries,
    };
    const expect = base.world.provenance.snapshot;
    return this.runImport(args, baseId, 'manual', req.select !== false, (w) => {
      const now = w.provenance.snapshot;
      const changed = [
        now.saveSha256 !== expect.saveSha256 ? s.save?.name ?? 'the save' : null,
        now.docsSha256 !== expect.docsSha256 ? s.docs?.name ?? 'the Docs file' : null,
      ].filter((x): x is string => x !== null);
      if (changed.length > 0) {
        throw new DesktopError('FILE', `${changed.join(' and ')} changed since this snapshot was imported, so it cannot be recomposed. Import the files again instead.`);
      }
    });
  }

  // ------------------------------------------------------------------ internals

  private async runImport(
    args: ImportWorldArgs, parent: string | null, kind: SourceKind, select: boolean, verify?: (w: WorldState) => void,
  ): Promise<ImportOutcome> {
    if (this.importing) throw new DesktopError('BUSY', 'Another import is running.');
    const store = this.need();
    this.importing = true;
    let world: WorldState;
    try {
      world = await this.o.importer.importWorld(args);
    } finally {
      this.importing = false;
    }
    if (this.store !== store) throw new DesktopError('NO_PROJECT', 'The project was closed while the import ran; nothing was stored.');
    verify?.(world);
    const sha = (k: 'docs' | 'save' | 'catalog') => world.provenance.sources.find((r) => r.kind === k)?.sha256 ?? null;
    const ref = (p: string | undefined, k: 'docs' | 'save' | 'catalog'): SourceRef | null =>
      p === undefined ? null : { path: p, name: path.basename(p), sha256: sha(k) };
    const observations: StoredObservations = {
      format: OBSERVATIONS_FORMAT,
      sources: { docs: ref(args.docsPath, 'docs'), save: ref(args.savePath, 'save'), catalog: ref(args.catalogPath, 'catalog') },
      world,
    };
    let stored: StoredObservations;
    try {
      // What is stored (and what every later read returns): canonical JSON, keys sorted.
      stored = JSON.parse(canonicalJson(observations)) as StoredObservations;
    } catch (e) {
      throw new DesktopError('INTERNAL', `The composed world is not storable JSON: ${(e as Error).message}`);
    }
    const before = new Set(store.listSnapshots().map((s) => s.id));
    const id = wrapProject(() => store.addSnapshot({
      parent,
      sourceKind: kind,
      saveHash: world.snapshotInput.saveHash,
      docsHash: world.snapshotInput.docsHash,
      catalogHash: world.snapshotInput.catalogHash,
      observations: stored as unknown as Json,
    }));
    this.worlds.set(id, stored);
    if (select && store.working().worldBase !== id) {
      wrapProject(() => store.journal({ kind: 'setWorldBase', snapshot: id }));
      this.folder?.touch();
    }
    const project = this.changed();
    return {
      snapshot: this.info(store.getSnapshot(id)),
      project,
      duplicate: before.has(id),
      notes: world.warnings.map((w) => w.message),
    };
  }

  private adopt(store: ProjectStore): ProjectSummary {
    if (this.store) this.close();
    this.store = store;
    this.folder = new AutoFolder(store, {
      ...(this.o.idleFoldMs !== undefined ? { idleMs: this.o.idleFoldMs } : {}),
      onFold: () => this.changed(),
      onError: (e) => this.o.onFoldError?.(e),
    });
    return this.changed();
  }

  private changed(): ProjectSummary {
    const s = this.summary()!;
    this.o.onChange?.(s);
    return s;
  }

  private need(): ProjectStore {
    if (!this.store) throw new DesktopError('NO_PROJECT', 'No project is open.');
    return this.store;
  }

  private observations(snap: Snapshot): StoredObservations {
    const cached = this.worlds.get(snap.id);
    if (cached) return cached;
    if (!snap.observationsBlob) throw new DesktopError('PROJECT', `Snapshot ${snap.id.slice(0, 12)} has no stored world.`, { code: 'CORRUPT' });
    const store = this.need();
    const v = wrapProject(() => store.getBlob(snap.observationsBlob!)) as unknown as StoredObservations;
    if (!v || typeof v !== 'object' || v.format !== OBSERVATIONS_FORMAT) {
      throw new DesktopError('PROJECT', `Snapshot ${snap.id.slice(0, 12)} was not written by this app version.`, { code: 'INVALID' });
    }
    // Keep a couple of decoded worlds; they can be large.
    if (this.worlds.size >= 3) this.worlds.delete(this.worlds.keys().next().value!);
    this.worlds.set(snap.id, v);
    return v;
  }

  private info(s: Snapshot): SnapshotInfo {
    let m = this.meta.get(s.id);
    if (!m) {
      try {
        const o = this.observations(s);
        m = {
          sources: { save: o.sources.save?.name ?? null, docs: o.sources.docs?.name ?? null, catalog: o.sources.catalog?.name ?? null },
          sessionName: o.world.save?.sessionName ?? null,
        };
      } catch {
        m = { sources: { save: null, docs: null, catalog: null }, sessionName: null };
      }
      this.meta.set(s.id, m);
    }
    return {
      id: s.id, parent: s.parent, sourceKind: s.sourceKind, saveHash: s.saveHash, docsHash: s.docsHash, catalogHash: s.catalogHash,
      createdAt: s.createdAt, sources: m.sources, sessionName: m.sessionName,
    };
  }
}

function wrapProject<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof ProjectError) throw new DesktopError('PROJECT', e.message, { code: e.code });
    throw e;
  }
}

function withExtension(file: string): string {
  const abs = path.resolve(file);
  return /\.ussp$/i.test(abs) ? abs : `${abs}.ussp`;
}

function samePath(a: string, b: string): boolean {
  const n = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  return n(a) === n(b);
}
