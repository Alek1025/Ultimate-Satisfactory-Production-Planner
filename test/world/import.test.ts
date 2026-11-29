/**
 * importWorld: file imports, CatalogPack pinning, input errors, the empty world, and the M1
 * "zero game-derived assets" invariant for the world module.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { importWorld, importWorldFromBytes, WorldImportError, type WorldState } from '../../src/world';
import { ProjectStore } from '../../src/project';
import { FIXTURE_SHA256, fixture, fixturePath } from '../fixtures';

const tmp = mkdtempSync(path.join(tmpdir(), 'ussp-world-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

async function rejection(p: Promise<unknown>): Promise<WorldImportError> {
  try { await p; } catch (e) {
    expect(e).toBeInstanceOf(WorldImportError);
    return e as WorldImportError;
  }
  throw new Error('expected a WorldImportError');
}

describe('importWorld from paths', () => {
  // fixture() first, so a missing file fails with MissingFixtureError instead of a world error.
  const paths = () => {
    fixture('en-US.json'); fixture('default.sav'); fixture('node-catalog-1.2.json');
    return { docsPath: fixturePath('en-US.json'), savePath: fixturePath('default.sav'), catalogPath: fixturePath('node-catalog-1.2.json') };
  };

  it('imports Docs, a save and a pinned CatalogPack into a serializable world', async () => {
    const w = await importWorld({ ...paths(), expectedCatalogHash: FIXTURE_SHA256['node-catalog-1.2.json'] });
    expect(w.schemaVersion).toBe(1);
    expect(w.nodes.length).toBe(625);
    expect(w.provenance.sources.map((s) => [s.kind, s.fileName, s.sha256])).toEqual([
      ['docs', 'en-US.json', FIXTURE_SHA256['en-US.json']],
      ['catalog', 'node-catalog-1.2.json', FIXTURE_SHA256['node-catalog-1.2.json']],
      ['save', 'default.sav', FIXTURE_SHA256['default.sav']],
    ]);
    expect(w.provenance.sources[0]!.details.language).toBe('en-US');
    expect(w.bounds).not.toBeNull();
    expect(JSON.parse(JSON.stringify(w))).toStrictEqual(w);
    // Byte input gives the very same world.
    const fromBytes = importWorldFromBytes({
      docs: { bytes: fixture('en-US.json'), name: 'en-US.json' },
      save: { bytes: fixture('default.sav'), name: 'default.sav' },
      catalog: { bytes: fixture('node-catalog-1.2.json'), name: 'node-catalog-1.2.json' },
    });
    expect(fromBytes).toStrictEqual(w);
  });

  it('a pinned hash is compared case-insensitively', async () => {
    const w = await importWorld({ catalogPath: paths().catalogPath, expectedCatalogHash: FIXTURE_SHA256['node-catalog-1.2.json'].toUpperCase() });
    expect(w.nodes.length).toBe(625);
  });

  it('rejects a CatalogPack whose hash differs from the pinned one', async () => {
    const edited = new Uint8Array(fixture('node-catalog-1.2.json'));
    edited[edited.length - 2] = 0x20; // still valid JSON, different bytes
    const file = path.join(tmp, 'edited-catalog.json');
    writeFileSync(file, edited);
    const e = await rejection(importWorld({ ...paths(), catalogPath: file, expectedCatalogHash: FIXTURE_SHA256['node-catalog-1.2.json'] }));
    expect(e.code).toBe('catalog-hash-mismatch');
    expect(e.source).toBe('catalog');
    // Without a pin the same file loads, and its own hash is recorded.
    const w = await importWorld({ catalogPath: file });
    expect(w.provenance.snapshot.catalogSha256).not.toBe(FIXTURE_SHA256['node-catalog-1.2.json']);
  });

  it('reports a missing file and malformed inputs as WorldImportError', async () => {
    const missing = path.join(tmp, 'nope.sav');
    expect((await rejection(importWorld({ savePath: missing }))).code).toBe('file-not-found');
    const junk = path.join(tmp, 'junk.json');
    writeFileSync(junk, '{"not": "docs"}');
    expect(await rejection(importWorld({ docsPath: junk }))).toMatchObject({ code: 'docs-invalid', source: 'docs' });
    expect(await rejection(importWorld({ catalogPath: junk }))).toMatchObject({ code: 'catalog-invalid', source: 'catalog' });
    const badSave = path.join(tmp, 'bad.sav');
    writeFileSync(badSave, new Uint8Array(64));
    expect(await rejection(importWorld({ savePath: badSave }))).toMatchObject({ code: 'save-invalid', source: 'save' });
    expect(await rejection(importWorld({ manual: [{ nodeId: 'X', field: 'purity', value: 'ultra', pinnedSave: null }] }))).toMatchObject({ code: 'manual-invalid' });
  });

  it('with no inputs, returns the empty world (an offline clean install opens the grid)', async () => {
    const w = await importWorld({});
    expect(w.nodes).toEqual([]);
    expect(w.warnings.map((x) => x.code)).toEqual(['no-sources']);
    expect(w.snapshotInput).toEqual({ sourceKind: 'manual', saveHash: null, docsHash: null, catalogHash: null, observations: null });
  });

  it('a Docs file in another language changes labels only', () => {
    const save = { bytes: fixture('random-nodes.sav'), name: 'random-nodes.sav' };
    const catalog = { bytes: fixture('node-catalog-1.2.json'), name: 'node-catalog-1.2.json' };
    const en = importWorldFromBytes({ docs: { bytes: fixture('en-US.json'), name: 'en-US.json' }, save, catalog });
    const he = importWorldFromBytes({ docs: { bytes: fixture('he.json'), name: 'he.json' }, save, catalog });
    expect(he.provenance.snapshot.docsContentHash).toBe(en.provenance.snapshot.docsContentHash);
    const strip = (w: WorldState) => JSON.stringify(w.nodes.map((n) => ({ ...n, provenance: Object.fromEntries(Object.entries(n.provenance).map(([k, p]) => [k, { ...p, sourceId: p.sourceId?.split(':')[0], stack: p.stack.map((s) => ({ ...s, sourceId: s.sourceId.split(':')[0] })) }])) })));
    expect(strip(he)).toBe(strip(en));
    expect(he.resources.map((r) => r.className)).toEqual(en.resources.map((r) => r.className));
    expect(he.resources.find((r) => r.className === 'Desc_OreIron_C')!.name).not.toBe('Iron Ore');
    expect(he.provenance.sources[0]!.details.language).toBe('he');
  });
});

describe('snapshot persistence', () => {
  it('snapshotInput goes straight into ProjectStore.addSnapshot', () => {
    const w = importWorldFromBytes({
      docs: { bytes: fixture('en-US.json'), name: 'en-US.json' },
      save: { bytes: fixture('all-pure-nodes.sav'), name: 'all-pure-nodes.sav' },
      catalog: { bytes: fixture('node-catalog-1.2.json'), name: 'node-catalog-1.2.json' },
    });
    const store = ProjectStore.create(path.join(tmp, 'world.ussp'));
    try {
      const id = store.addSnapshot(w.snapshotInput);
      expect(store.addSnapshot(w.snapshotInput)).toBe(id); // content-addressed
      const snap = store.getSnapshot(id);
      expect([snap.sourceKind, snap.saveHash, snap.docsHash, snap.catalogHash]).toEqual(['save', FIXTURE_SHA256['all-pure-nodes.sav'], FIXTURE_SHA256['en-US.json'], FIXTURE_SHA256['node-catalog-1.2.json']]);
      const obs = store.getBlob(snap.observationsBlob!) as { nodes: { id: string; purity: string | null }[] };
      expect(obs.nodes.length).toBe(625);
      expect(obs.nodes.filter((n) => n.purity === 'pure').length).toBe(577);
    } finally {
      store.close();
    }
  });
});

describe('zero game-derived assets in the world module', () => {
  const dir = fileURLToPath(new URL('../../src/world/', import.meta.url));
  const files = readdirSync(dir);

  it('ships only TypeScript sources', () => {
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((f) => !f.endsWith('.ts'))).toEqual([]);
  });

  it('embeds no game class names or map data outside comments', () => {
    for (const f of files) {
      const code = readFileSync(path.join(dir, f), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
      expect(code, f).not.toMatch(/['"`](Desc_|BP_|Build_|Recipe_|Schematic_)/);
      expect(code, f).not.toMatch(/-?\d{5,}\.\d+/); // no map coordinates
    }
  });
});
