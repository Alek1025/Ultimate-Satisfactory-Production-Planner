// Project lifecycle, journaled edits, world snapshots and their provenance, in Main's
// ProjectSession over a real .ussp file and the real world importer (golden fixtures; missing
// fixtures fail).
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canonicalJson } from '../../src/project/canonical';
import { toEngineFailure } from '../../src/desktop/engine/service';
import { EngineCallError } from '../../src/desktop/host/engine-client';
import { DesktopError, ProjectSession, type WorldImporter } from '../../src/desktop/host/project-session';
import type { ProjectSummary } from '../../src/desktop/contract';
import { importWorld, type ManualEntry } from '../../src/world';
import { fixture, fixturePath, FIXTURE_SHA256, type FixtureName } from '../fixtures';
import { tempDir } from './support';

/** The Engine's importer, in this process, with the Engine's error mapping. */
const engineLikeImporter: WorldImporter = {
  importWorld: (a) => importWorld(a).catch((e: unknown) => {
    const f = toEngineFailure(e);
    throw new EngineCallError(f.code, f.message, f.detail);
  }),
};

const need = (name: FixtureName) => { fixture(name); return fixturePath(name); };

let tmp: ReturnType<typeof tempDir>;
let sessions: ProjectSession[];
let events: (ProjectSummary | null)[];
const session = (o: Partial<ConstructorParameters<typeof ProjectSession>[0]> = {}) => {
  const s = new ProjectSession({ importer: engineLikeImporter, allows: () => true, onChange: (p) => events.push(p), ...o });
  sessions.push(s);
  return s;
};
const rejection = async (p: Promise<unknown> | (() => unknown)) => {
  try { await (typeof p === 'function' ? p() : p); } catch (e) { return e as DesktopError & EngineCallError; }
  throw new Error('expected a rejection');
};

beforeEach(() => { tmp = tempDir(); sessions = []; events = []; });
afterEach(() => { for (const s of sessions) s.close(); tmp.cleanup(); });

describe('project lifecycle', () => {
  it('creates a project with an empty plan and no world', () => {
    const s = session();
    const p = s.create(path.join(tmp.dir, 'Factory'));
    expect(p).toMatchObject({ name: 'Factory', ref: 'main', pending: 0, worldBase: null, snapshotCount: 0, recovery: { pendingReplayed: 0, migratedFrom: null } });
    expect(p.path.endsWith('Factory.ussp')).toBe(true);
    expect(events.at(-1)).toEqual(p);
  });

  it('never replaces an existing file', async () => {
    const file = path.join(tmp.dir, 'a.ussp');
    session().create(file);
    const e = await rejection(() => session().create(file));
    expect(e).toBeInstanceOf(DesktopError);
    expect(e).toMatchObject({ code: 'PROJECT', detail: { code: 'EXISTS' } });
  });

  it('journals edits, folds them on save, and keeps them across close and reopen', () => {
    const file = path.join(tmp.dir, 'a.ussp');
    const s = session();
    const created = s.create(file);
    const edited = s.edit({ kind: 'set', doc: 'charter', path: ['goals'], value: [{ item: 'Desc_IronPlate_C', rate: 60 }] }, 'op-1');
    expect(edited.pending).toBe(1);
    expect(s.edit({ kind: 'set', doc: 'charter', path: ['goals'], value: [{ item: 'Desc_IronPlate_C', rate: 60 }] }, 'op-1').pending).toBe(1);
    const saved = s.save('Goals');
    expect(saved.pending).toBe(0);
    expect(saved.revision).not.toBe(created.revision);
    s.close();
    expect(events.at(-1)).toBeNull();
    const again = session();
    again.open(file);
    expect(again.plan().charter).toEqual({ goals: [{ item: 'Desc_IronPlate_C', rate: 60 }] });
  });

  it('replays edits that were never folded (crash recovery)', () => {
    const file = path.join(tmp.dir, 'a.ussp');
    const a = session();
    a.create(file);
    a.edit({ kind: 'set', doc: 'network', path: ['sites'], value: [] });
    // A second opener sees what a restart after a crash would see.
    const b = session();
    const p = b.open(file);
    expect(p.pending).toBe(1);
    expect(p.recovery.pendingReplayed).toBe(1);
    expect(b.plan().network).toEqual({ sites: [] });
  });

  it('rejects a file that is not a project', async () => {
    const junk = path.join(tmp.dir, 'junk.ussp');
    writeFileSync(junk, 'not sqlite');
    expect(await rejection(() => session().open(junk))).toMatchObject({ code: 'PROJECT', detail: { code: 'NOT_A_PROJECT' } });
  });

  it('exports a standalone copy that opens on its own', async () => {
    const s = session();
    s.create(path.join(tmp.dir, 'a.ussp'));
    const imported = await s.importWorld({ catalogPath: need('node-catalog-1.2.json') });
    s.edit({ kind: 'set', doc: 'charter', path: ['x'], value: 1 });
    const out = s.exportTo(path.join(tmp.dir, 'copy'));
    expect(out.endsWith('copy.ussp')).toBe(true);
    const c = session();
    c.open(out);
    expect(c.snapshots().map((x) => x.id)).toEqual([imported.snapshot.id]);
    expect(canonicalJson(c.world(imported.snapshot.id).world)).toBe(canonicalJson(s.world(imported.snapshot.id).world));
    expect(c.plan().charter).toEqual({ x: 1 });
    expect(await rejection(() => s.exportTo(s.file!))).toMatchObject({ code: 'PROJECT' });
  });

  it('needs an open project', async () => {
    const s = session();
    expect(await rejection(() => s.plan())).toMatchObject({ code: 'NO_PROJECT' });
    expect(await rejection(s.importWorld({}))).toMatchObject({ code: 'NO_PROJECT' });
  });
});

describe('world snapshots', () => {
  it('stores an import as a snapshot and selects it; the same inputs reuse the snapshot', async () => {
    const s = session();
    s.create(path.join(tmp.dir, 'a.ussp'));
    const first = await s.importWorld({ catalogPath: need('node-catalog-1.2.json'), expectedCatalogHash: FIXTURE_SHA256['node-catalog-1.2.json'] });
    expect(first.duplicate).toBe(false);
    expect(first.snapshot).toMatchObject({ sourceKind: 'preset', catalogHash: FIXTURE_SHA256['node-catalog-1.2.json'], sources: { catalog: 'node-catalog-1.2.json', save: null, docs: null } });
    expect(first.project.worldBase).toBe(first.snapshot.id);
    expect(first.project.pending).toBe(1);
    const second = await s.importWorld({ catalogPath: need('node-catalog-1.2.json') });
    expect(second.duplicate).toBe(true);
    expect(second.snapshot.id).toBe(first.snapshot.id);
    expect(second.project.snapshotCount).toBe(1);
  });

  it('rejects a CatalogPack whose hash does not match, and stores nothing', async () => {
    const s = session();
    s.create(path.join(tmp.dir, 'a.ussp'));
    const e = await rejection(s.importWorld({ catalogPath: need('node-catalog-1.2.json'), expectedCatalogHash: '0'.repeat(64) }));
    expect(e).toMatchObject({ code: 'CATALOG_HASH_MISMATCH' });
    expect(s.snapshots()).toEqual([]);
    expect(s.summary()!.worldBase).toBeNull();
  });

  it('refuses paths the player did not choose', async () => {
    const s = session({ allows: () => false });
    s.create(path.join(tmp.dir, 'a.ussp'));
    expect(await rejection(s.importWorld({ savePath: 'C:/Windows/win.ini' }))).toMatchObject({ code: 'NOT_ALLOWED' });
  });

  it('imports Docs + save + CatalogPack, and provenance survives switching snapshots and reopening', async () => {
    const file = path.join(tmp.dir, 'a.ussp');
    const s = session();
    s.create(file);
    const full = await s.importWorld({
      docsPath: need('en-US.json'), savePath: need('default.sav'), catalogPath: need('node-catalog-1.2.json'),
      expectedCatalogHash: FIXTURE_SHA256['node-catalog-1.2.json'],
    });
    expect(full.snapshot).toMatchObject({
      sourceKind: 'save', saveHash: FIXTURE_SHA256['default.sav'],
      sources: { docs: 'en-US.json', save: 'default.sav', catalog: 'node-catalog-1.2.json' },
    });
    expect(full.snapshot.sessionName).toBeTruthy();
    const fullWorld = canonicalJson(s.world().world);
    // Byte-identical as served, not just equal after canonicalizing.
    const fullText = JSON.stringify(s.world().world);
    expect(s.world().world.provenance.layers.map((l) => l.layer)).toEqual(['catalog', 'inferred', 'observed', 'manual']);

    const bare = await s.importWorld({ catalogPath: need('node-catalog-1.2.json') });
    expect(s.summary()!.worldBase).toBe(bare.snapshot.id);
    expect(s.world().snapshot.id).toBe(bare.snapshot.id);
    // The other snapshot is untouched while it is not selected...
    expect(canonicalJson(s.world(full.snapshot.id).world)).toBe(fullWorld);
    // ...and identical once selected again.
    s.select(full.snapshot.id);
    expect(canonicalJson(s.world().world)).toBe(fullWorld);
    expect(s.snapshots().map((x) => x.id).sort()).toEqual([bare.snapshot.id, full.snapshot.id].sort());

    s.close();
    const again = session();
    again.open(file);
    expect(again.summary()!.worldBase).toBe(full.snapshot.id);
    expect(canonicalJson(again.world().world)).toBe(fullWorld);
    expect(JSON.stringify(again.world().world)).toBe(fullText);
    expect(again.snapshots().find((x) => x.id === full.snapshot.id)).toEqual(full.snapshot);
  }, 60_000);

  it('allows one import at a time and stores nothing if the project closes mid-import', async () => {
    const s = session();
    const file = path.join(tmp.dir, 'a.ussp');
    s.create(file);
    const slow = s.importWorld({ docsPath: need('en-US.json'), savePath: need('default.sav') });
    expect(await rejection(s.importWorld({}))).toMatchObject({ code: 'BUSY' });
    s.close();
    expect(await rejection(slow)).toMatchObject({ code: 'NO_PROJECT' });
    const again = session();
    expect(again.open(file).snapshotCount).toBe(0);
  }, 60_000);
});

describe('manual layer', () => {
  const entry = (nodeId: string): ManualEntry => ({ nodeId, field: 'purity', value: 'pure', pinnedSave: null, observedAtPin: null, note: 'checked in game' });

  it('recomposes the base snapshot from its own files into a new manual snapshot', async () => {
    const s = session();
    s.create(path.join(tmp.dir, 'a.ussp'));
    const base = await s.importWorld({ catalogPath: need('node-catalog-1.2.json') });
    const nodeId = s.world().world.nodes[0]!.id;
    const out = await s.setManual({ entries: [entry(nodeId)] });
    expect(out.snapshot).toMatchObject({ sourceKind: 'manual', parent: base.snapshot.id });
    expect(out.project.worldBase).toBe(out.snapshot.id);
    const w = s.world().world;
    expect(w.manual).toHaveLength(1);
    expect(w.nodes.find((n) => n.id === nodeId)!.purity).toBe('pure');
    // The base snapshot still says what it said.
    expect(s.world(base.snapshot.id).world.manual).toHaveLength(0);
  });

  it('refuses to recompose when a source file changed since the import', async () => {
    const s = session();
    s.create(path.join(tmp.dir, 'a.ussp'));
    const catalog = path.join(tmp.dir, 'pack.json');
    copyFileSync(need('node-catalog-1.2.json'), catalog);
    await s.importWorld({ catalogPath: catalog });
    const nodeId = s.world().world.nodes[0]!.id;
    writeFileSync(catalog, `${readFileSync(catalog, 'utf8')}\n`);
    expect(await rejection(s.setManual({ entries: [entry(nodeId)] }))).toMatchObject({ code: 'CATALOG_HASH_MISMATCH' });

    const save = path.join(tmp.dir, 'my.sav');
    copyFileSync(need('default.sav'), save);
    await s.importWorld({ savePath: save });
    copyFileSync(need('random-nodes.sav'), save);
    expect(existsSync(save)).toBe(true);
    expect(await rejection(s.setManual({ entries: [] }))).toMatchObject({ code: 'FILE' });
  }, 60_000);

  it('needs a world to add entries to', async () => {
    const s = session();
    s.create(path.join(tmp.dir, 'a.ussp'));
    expect(await rejection(s.setManual({ entries: [] }))).toMatchObject({ code: 'NO_WORLD' });
  });
});
