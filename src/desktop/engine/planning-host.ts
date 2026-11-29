/**
 * The Engine's side of Draft allocation, Check plan, the Atlas overlay and the Charter catalog.
 * Main sends a plan captured at dispatch (`PlanCapture`); this host re-reads the world base's
 * source files, refuses any whose SHA-256 differs from the one stored with the snapshot, and runs
 * the planning API on the parsed sources.
 *
 * Parsed sources are cached by SHA-256 (one Docs, save and catalog each), so dispatching again on
 * the same world base parses nothing.
 */
import { readFile } from 'node:fs/promises';
import { sha256Hex } from '../../util/hash';
import { readCatalogSource, readDocsSource, readSaveSource, type CatalogSource, type DocsSource, type SaveSource } from '../../world/sources';
import type { DispatchReceipt, PlanCatalog } from '../contract';
import { PlanningError, type PlanningApi, type PlanningInputs } from './planning-adapter';
import type { CheckReply, CompileReply, PlanCapture, SnapshotCapture, SnapshotSources, SourceRef } from './protocol';
import type { NetworkView } from '../../planning/types';

/** An error the Engine reports with a contract ErrorCode (service.ts passes `code` through). */
export class EngineFault extends Error {
  constructor(readonly code: string, message: string, readonly detail?: Record<string, unknown>) {
    super(message);
    this.name = 'EngineFault';
  }
}

export interface PlanningHost {
  compile(capture: PlanCapture): Promise<CompileReply>;
  check(capture: PlanCapture): Promise<CheckReply>;
  describe(capture: PlanCapture): Promise<NetworkView>;
  catalog(capture: SnapshotCapture): Promise<PlanCatalog>;
}

export interface PlanningHostOptions {
  readFile?: (path: string) => Promise<Uint8Array>;
}

type Kind = 'docs' | 'save' | 'catalog';
interface Parsed { docs: DocsSource | null; save: SaveSource | null; catalog: CatalogSource | null }

export function createPlanningHost(api: PlanningApi, o: PlanningHostOptions = {}): PlanningHost {
  const read = o.readFile ?? (async (p: string) => new Uint8Array(await readFile(p)));
  const cache: { docs?: [string, DocsSource]; save?: [string, SaveSource]; catalog?: [string, CatalogSource] } = {};

  const bytesOf = async (kind: Kind, ref: SourceRef): Promise<{ bytes: Uint8Array; sha: string }> => {
    let bytes: Uint8Array;
    try {
      bytes = await read(ref.path);
    } catch (e) {
      throw new EngineFault('FILE', `${ref.name} could not be read (${(e as Error).message}). This world snapshot's ${kind} file is needed to compile the plan.`, { source: kind });
    }
    const sha = sha256Hex(bytes);
    if (ref.sha256 !== null && sha !== ref.sha256) {
      throw new EngineFault('FILE', `${ref.name} changed since this world snapshot was imported, so the plan cannot be compiled against it. Importing the files again makes a new snapshot.`, { source: kind, expected: ref.sha256, actual: sha });
    }
    return { bytes, sha };
  };

  const loadSources = async (s: SnapshotSources): Promise<Parsed> => {
    let docs: DocsSource | null = null;
    let save: SaveSource | null = null;
    let catalog: CatalogSource | null = null;
    if (s.docs) {
      if (s.docs.sha256 && cache.docs?.[0] === s.docs.sha256) docs = cache.docs[1];
      else {
        const { bytes, sha } = await bytesOf('docs', s.docs);
        docs = readDocsSource(bytes, s.docs.name);
        cache.docs = [sha, docs];
      }
    }
    if (s.save) {
      // The save is read against the Docs file (class names, unlocks), so key on both.
      const key = `${s.save.sha256 ?? ''}|${docs?.record.sha256 ?? ''}`;
      if (s.save.sha256 && cache.save?.[0] === key) save = cache.save[1];
      else {
        const { bytes, sha } = await bytesOf('save', s.save);
        save = readSaveSource(bytes, s.save.name, docs ?? undefined);
        cache.save = [`${sha}|${docs?.record.sha256 ?? ''}`, save];
      }
    }
    if (s.catalog) {
      if (s.catalog.sha256 && cache.catalog?.[0] === s.catalog.sha256) catalog = cache.catalog[1];
      else {
        const { bytes, sha } = await bytesOf('catalog', s.catalog);
        catalog = readCatalogSource(bytes, s.catalog.name, s.catalog.sha256 ?? undefined);
        cache.catalog = [sha, catalog];
      }
    }
    return { docs, save, catalog };
  };

  const load = async (c: PlanCapture): Promise<PlanningInputs> => ({
    charter: c.charter, network: c.network, world: c.world, worldBase: c.worldBase, planHash: c.planHash, phase: c.phase,
    ...(await loadSources(c.sources)),
  });

  const guard = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (e) {
      if (e instanceof PlanningError) throw new EngineFault(e.code, e.message, e.detail);
      throw e;
    }
  };

  return {
    async compile(capture) {
      const inputs = await load(capture);
      const compiled = guard(() => api.compile(inputs));
      const snap = capture.world.snapshotInput;
      const receipt: DispatchReceipt = {
        fingerprint: compiled.fingerprint,
        ref: capture.ref,
        baseRevision: capture.baseRevision,
        pendingAtDispatch: capture.pendingAtDispatch,
        planHash: capture.planHash,
        worldBase: capture.worldBase,
        inputs: { docsHash: snap.docsHash, catalogHash: snap.catalogHash, saveHash: snap.saveHash },
        solverVersion: compiled.solverVersion,
        dispatchedAt: capture.dispatchedAt,
        phase: compiled.phase,
        findings: compiled.findings,
        provisional: compiled.provisional,
      };
      const labels = inputs.docs ? Object.fromEntries(inputs.docs.labels.names) : {};
      return { receipt, compiled, labels };
    },
    async check(capture) {
      const inputs = await load(capture);
      return { findings: guard(() => api.check(inputs)) };
    },
    async describe(capture) {
      const inputs = await load(capture);
      return guard(() => api.describe(inputs));
    },
    async catalog(capture) {
      const parsed = await loadSources(capture.sources);
      return guard(() => api.catalog({
        charter: {}, network: {}, world: capture.world, worldBase: capture.snapshotId, planHash: '', phase: null, ...parsed,
      }));
    },
  };
}
