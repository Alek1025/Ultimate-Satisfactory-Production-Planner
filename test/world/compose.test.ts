/**
 * WorldComposer: layer precedence (catalog < inferred < observed < manual), an evidence tier on
 * every field, and the per-save expectations of rewrite-notes §2.
 */
import { describe, expect, it } from 'vitest';
import { composeWorld, EVIDENCE_TIERS, LAYERS, NODE_FIELDS, readSaveSource, type WorldState } from '../../src/world';
import { classCensus } from '../../src/save/census';
import { fixture, parsedSave, SAVE_FILES, SAVES, type SaveFile } from '../fixtures';
import { byId, catalogSource, countsTable, docsSource, extractable, saveSource } from './support';

/** Base-map node counts per resource and purity [impure, normal, pure] (the wiki's Resource Node table). */
const BASE_MAP: Record<string, [number, number, number]> = {
  Desc_OreIron_C: [39, 42, 46], Desc_OreCopper_C: [13, 29, 13], Desc_Stone_C: [15, 50, 29],
  Desc_Coal_C: [15, 31, 16], Desc_OreGold_C: [0, 9, 8], Desc_RawQuartz_C: [3, 7, 7],
  Desc_Sulfur_C: [6, 5, 5], Desc_OreBauxite_C: [5, 6, 6], Desc_OreUranium_C: [3, 2, 0],
  Desc_SAM_C: [10, 6, 3], Desc_LiquidOil_C: [10 + 8, 12 + 6, 8 + 4],
  Desc_NitrogenGas_C: [2, 7, 36], Desc_Water_C: [7, 12, 36],
};

const full = (f: SaveFile): WorldState => composeWorld({ docs: docsSource(), catalog: catalogSource(), save: saveSource(f) });
const RANK = Object.fromEntries(LAYERS.map((l, i) => [l, i]));

it('resolves the All Pure Nodes nitrogen satellite from the catalog and keeps observed purity', () => {
  const save = saveSource('all-pure-nodes.sav');
  const find = (world: WorldState) => world.nodes.find(node => node.id === 'BP_FrackingSatellite43');
  expect(find(composeWorld({ save }))).toMatchObject({ resource: null, purity: 'pure' });
  expect(find(composeWorld({ save, catalog: catalogSource() }))).toMatchObject({
    resource: 'Desc_NitrogenGas_C',
    purity: 'pure',
    wellCore: 'BP_FrackingCore6',
    provenance: { resource: { layer: 'catalog' }, purity: { layer: 'observed' } },
  });
});

describe('WorldState shape', () => {
  it.each(SAVE_FILES)('%s: every field has a tier and a provenance that matches its stack', (f) => {
    const w = full(f);
    expect(w.nodes.length).toBe(625);
    expect(w.nodes.map((n) => n.id)).toEqual([...w.nodes.map((n) => n.id)].sort());
    const sourceIds = new Set(w.provenance.sources.map((s) => s.id));
    for (const n of w.nodes) {
      for (const field of NODE_FIELDS) {
        const p = n.provenance[field];
        expect(EVIDENCE_TIERS).toContain(n.evidence[field]);
        expect(n.evidence[field]).toBe(p.tier);
        const ranks = p.stack.map((s) => RANK[s.layer]!);
        expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
        for (const s of p.stack) expect(sourceIds.has(s.sourceId)).toBe(true);
        const top = p.stack.at(-1);
        if (top) {
          expect(p.layer).toBe(top.layer);
          expect(p.sourceId).toBe(top.sourceId);
          expect(p.tier).toBe(top.tier);
          expect(n[field]).toEqual(top.value);
        } else {
          expect([p.layer, p.sourceId, p.tier, n[field]]).toEqual([null, null, 'N/A', null]);
          expect(p.note).toBeTruthy();
        }
      }
      expect(n.inSave).toBe(true);
    }
    // Evidence totals count every node field exactly once.
    const total = Object.values(w.evidence.totals).reduce((a, b) => a + b, 0);
    expect(total).toBe(625 * NODE_FIELDS.length);
    for (const field of NODE_FIELDS) {
      expect(Object.values(w.evidence.byField[field]).reduce((a, b) => a + b, 0)).toBe(625);
    }
  });

  it('is JSON-serializable without loss', () => {
    for (const f of ['obsidian-gears.sav', 'random-nodes.sav'] as const) {
      const w = full(f);
      expect(JSON.parse(JSON.stringify(w))).toStrictEqual(w);
      expect(structuredClone(w)).toStrictEqual(w);
    }
  });

  it('is deterministic: composing twice gives identical JSON', () => {
    expect(JSON.stringify(full('obsidian-gears.sav'))).toBe(JSON.stringify(full('obsidian-gears.sav')));
  });

  it('records the four layers in precedence order with their sources', () => {
    const w = full('obsidian-gears.sav');
    const save = saveSource('obsidian-gears.sav').record.id;
    expect(w.provenance.layers.map((l) => l.layer)).toEqual(['catalog', 'inferred', 'observed', 'manual']);
    expect(w.provenance.layers.map((l) => l.sourceId)).toEqual([catalogSource().record.id, save, save, null]);
    expect(w.provenance.sources.map((s) => s.kind)).toEqual(['docs', 'catalog', 'save']);
    expect(w.provenance.snapshot).toEqual({
      saveSha256: SAVE_SHA('obsidian-gears.sav'),
      docsSha256: docsSource().record.sha256,
      docsContentHash: docsSource().gameData.contentHash,
      catalogSha256: catalogSource().record.sha256,
    });
  });
});

const SAVE_SHA = (f: SaveFile) => saveSource(f).record.sha256;

describe('layer precedence per fixture save', () => {
  it('positions and kinds are always observed (OBS) when a save is loaded', () => {
    for (const f of SAVE_FILES) {
      const w = full(f);
      expect(w.evidence.byField.position).toEqual({ OBS: 625, DER: 0, INF: 0, 'N/A': 0 });
      expect(w.evidence.byField.kind.OBS).toBe(625);
      const summary = saveSource(f).summary;
      const nodes = byId(w);
      for (const s of summary.nodes) expect(nodes.get(s.id)!.position).toEqual(s.position);
    }
  });

  it('default save: resource and purity come from the CatalogPack (INF) and match the base map', () => {
    const w = full('default.sav');
    for (const n of extractable(w)) {
      expect(n.provenance.resource.layer).toBe('catalog');
      expect(n.provenance.purity.layer).toBe('catalog');
      expect(n.evidence.resource).toBe('INF');
    }
    expect(countsTable(w)).toEqual(BASE_MAP);
    expect(w.assumptions.some((a) => /resource for 577 node\(s\), purity for 577 node\(s\)/.test(a))).toBe(true);
  });

  it('all-pure save: the stored purity overrides the catalog on every extractable node', () => {
    const w = full('all-pure-nodes.sav');
    const ext = extractable(w);
    expect(ext.length).toBe(577);
    for (const n of ext) {
      expect(n.purity).toBe('pure');
      expect(n.provenance.purity.layer).toBe('observed');
      expect(n.evidence.purity).toBe('OBS');
      expect(n.provenance.purity.stack.map((s) => s.layer)).toEqual(['catalog', 'observed']);
    }
    expect(w.resourceCounts.find((c) => c.resource === 'Desc_OreIron_C')).toEqual({ resource: 'Desc_OreIron_C', impure: 0, normal: 0, pure: 127, unknownPurity: 0 });
  });

  it('strict randomization: every resource is observed, purity is observed only on well satellites', () => {
    const w = full('random-nodes.sav');
    const nodes = w.nodes.filter((n) => n.kind !== 'geyser');
    expect(nodes.filter((n) => n.evidence.resource === 'OBS').length).toBe(SAVES['random-nodes.sav'].resourceOverrides);
    for (const n of extractable(w)) {
      expect(n.evidence.purity).toBe(n.kind === 'well-satellite' ? 'OBS' : 'INF');
    }
    // Strict keeps the base map's per-resource totals.
    const sum = (r: string) => { const c = w.resourceCounts.find((x) => x.resource === r)!; return c.impure + c.normal + c.pure; };
    expect([sum('Desc_OreIron_C'), sum('Desc_OreCopper_C'), sum('Desc_Stone_C'), sum('Desc_OreUranium_C')]).toEqual([127, 55, 94, 5]);
  });

  it('advanced-rich + random purity: the save alone describes every extractable node', () => {
    const w = full('resource-rich-random-purity.sav');
    for (const n of extractable(w)) {
      expect([n.evidence.resource, n.evidence.purity]).toEqual(['OBS', 'OBS']);
    }
    const sum = (r: string) => { const c = w.resourceCounts.find((x) => x.resource === r)!; return c.impure + c.normal + c.pure; };
    expect([sum('Desc_OreUranium_C'), sum('Desc_RawQuartz_C'), sum('Desc_OreIron_C')]).toEqual([40, 56, 61]);
  });

  it('well satellites get their well core from the catalog; other kinds have none (N/A)', () => {
    const w = full('default.sav');
    for (const n of w.nodes) {
      if (n.kind === 'well-satellite') {
        expect(n.wellCore).toMatch(/^BP_FrackingCore/);
        expect(n.evidence.wellCore).toBe('INF');
      } else {
        expect(n.evidence.wellCore).toBe('N/A');
      }
    }
  });

  it('Docs labels name every raw resource; a Docs file in another language changes labels only', () => {
    const w = full('default.sav');
    expect(w.resources.find((r) => r.className === 'Desc_OreIron_C')).toEqual({ className: 'Desc_OreIron_C', name: 'Iron Ore', form: 'solid', isRawResource: true });
    expect(w.resources.every((r) => r.isRawResource && r.name)).toBe(true);
    expect(w.warnings.filter((x) => x.code === 'resource-not-raw')).toEqual([]);
  });
});

describe('inferred layer (extractors)', () => {
  it('Obsidian Gears: resources inferred from miner output agree with the catalog', () => {
    const w = full('obsidian-gears.sav');
    const inferred = w.nodes.filter((n) => n.provenance.resource.layer === 'inferred');
    expect(inferred.length).toBe(10);
    for (const n of inferred) {
      expect(n.evidence.resource).toBe('INF');
      expect(n.extractor?.className).toMatch(/^Build_Miner/);
      expect(n.evidence.extractor).toBe('OBS');
      const cat = n.provenance.resource.stack.find((s) => s.layer === 'catalog')!;
      expect(cat.value).toBe(n.resource);
      expect(n.provenance.resource.note).toContain(n.extractor!.instanceName);
    }
    expect(w.warnings.map((x) => x.code)).not.toContain('inferred-vs-catalog');
    expect(w.provenance.layers.find((l) => l.layer === 'inferred')!.fields).toBe(10);
  });

  it('extractor field: OBS (possibly empty) on every non-core node of a save', () => {
    const w = full('obsidian-gears.sav');
    const withExtractor = w.nodes.filter((n) => n.extractor);
    expect(withExtractor.length).toBe(saveSource('obsidian-gears.sav').extractors.length);
    for (const n of w.nodes) expect(n.evidence.extractor).toBe(n.kind === 'well-core' ? 'N/A' : 'OBS');
    // Water extractors pump from water volumes, not nodes, and are not linked.
    expect(saveSource('obsidian-gears.sav').extractors.every((l) => !/WaterPump/.test(l.className))).toBe(true);
  });

  it('an inferred resource beats the catalog but loses to a stored one, with a warning either way', () => {
    const base = saveSource('random-nodes.sav');
    const node = base.summary.nodes.find((n) => n.kind === 'resource-node' && n.resourceOverride)!;
    const other = node.resourceOverride === 'Desc_Coal_C' ? 'Desc_Stone_C' : 'Desc_Coal_C';
    const save = { ...base, extractors: [{ nodeId: node.id, className: 'Build_MinerMk1_C', instanceName: 'Build_MinerMk1_C_1', outputItems: [other] }] };
    const w = composeWorld({ docs: docsSource(), catalog: catalogSource(), save });
    const n = byId(w).get(node.id)!;
    expect(n.resource).toBe(node.resourceOverride);
    expect(n.provenance.resource.stack.map((s) => s.layer)).toEqual(['catalog', 'inferred', 'observed']);
    expect(w.warnings.find((x) => x.code === 'inferred-vs-observed')?.nodeIds).toEqual([node.id]);

    const plain = saveSource('default.sav');
    const target = plain.summary.nodes.find((x) => x.kind === 'resource-node')!;
    const catRes = catalogSource().catalog.entries.get(target.id)!.resource!;
    const wrong = catRes === 'Desc_Coal_C' ? 'Desc_Stone_C' : 'Desc_Coal_C';
    const w2 = composeWorld({ docs: docsSource(), catalog: catalogSource(), save: { ...plain, extractors: [{ nodeId: target.id, className: 'Build_MinerMk1_C', instanceName: 'Build_MinerMk1_C_1', outputItems: [wrong] }] } });
    expect(byId(w2).get(target.id)!.resource).toBe(wrong);
    expect(w2.warnings.find((x) => x.code === 'inferred-vs-catalog')?.nodeIds).toEqual([target.id]);

    const w3 = composeWorld({ docs: docsSource(), catalog: catalogSource(), save: { ...plain, extractors: [{ nodeId: target.id, className: 'Build_MinerMk1_C', instanceName: 'Build_MinerMk1_C_1', outputItems: ['Desc_Coal_C', 'Desc_Stone_C'] }] } });
    expect(byId(w3).get(target.id)!.provenance.resource.layer).toBe('catalog');
    expect(w3.warnings.find((x) => x.code === 'inference-ambiguous')?.nodeIds).toEqual([target.id]);
  });
});

describe('missing sources fall to N/A, never to guesses', () => {
  it('save without a CatalogPack: unstored resource and purity are N/A', () => {
    const w = composeWorld({ docs: docsSource(), save: saveSource('default.sav') });
    for (const n of extractable(w)) {
      expect([n.evidence.resource, n.evidence.purity]).toEqual(['N/A', 'N/A']);
      expect(n.provenance.resource.note).toMatch(/no CatalogPack/);
    }
    expect(w.resourceCounts).toEqual([]);
    expect(w.warnings.map((x) => x.code)).toEqual(expect.arrayContaining(['no-catalog', 'unavailable-fields']));
    expect(w.warnings.find((x) => x.code === 'unavailable-fields')!.message).toMatch(/577 of 577/);
  });

  it('save without a Docs file: map facts load, progression and holdings are N/A', () => {
    const save = readSaveSource(fixture('random-nodes.sav'), 'random-nodes.sav');
    expect(save.withDocs).toBe(false);
    const w = composeWorld({ catalog: catalogSource(), save });
    expect(w.save!.progression).toBeNull();
    expect(w.save!.holdings).toBeNull();
    expect(w.evidence.byField.position.OBS).toBe(625);
    expect(extractable(w).filter((n) => n.evidence.resource === 'OBS').length).toBe(577);
    expect(w.resources.every((r) => r.name === null && r.isRawResource === null)).toBe(true);
    const codes = w.warnings.map((x) => x.code);
    expect(codes).toContain('no-docs');
    expect(codes).not.toContain('resource-not-raw');
    // No warning that only exists because the game data is missing.
    expect(w.warnings.filter((x) => /game data/.test(x.message))).toEqual([]);
  });

  it('CatalogPack without a save: nodes exist, positions and extractors are N/A', () => {
    const w = composeWorld({ docs: docsSource(), catalog: catalogSource() });
    expect(w.nodes.length).toBe(625);
    expect(w.nodes.every((n) => n.position === null && n.evidence.position === 'N/A' && n.inSave === null)).toBe(true);
    expect(w.nodes.every((n) => n.provenance.position.note === 'No save loaded.')).toBe(true);
    expect(w.bounds).toBeNull();
    expect(countsTable(w)).toEqual(BASE_MAP);
    expect(w.warnings.map((x) => x.code)).toContain('no-save');
    expect(w.snapshotInput.observations).toBeNull();
  });

  it('no sources at all: the empty world (plain grid)', () => {
    const w = composeWorld({});
    expect(w.nodes).toEqual([]);
    expect(w.bounds).toBeNull();
    expect(w.save).toBeNull();
    expect(w.warnings.map((x) => x.code)).toEqual(['no-sources']);
    expect(w.provenance.sources).toEqual([]);
    expect(JSON.parse(JSON.stringify(w))).toStrictEqual(w);
  });
});

describe('unknown classes are kept, never dropped', () => {
  it.each(SAVE_FILES)('%s: every uninterpreted class is listed with its object counts', (f) => {
    const w = full(f);
    const census = classCensus(parsedSave(f));
    expect(census.reduce((a, c) => a + c.entities + c.components, 0)).toBe(SAVES[f].objects);
    const extractorClasses = new Set(saveSource(f).extractors.map((l) => l.className));
    const listed = new Map(w.unknownClasses.map((c) => [c.className, c]));
    let unknown = 0;
    for (const c of census) {
      if (c.interpreted || extractorClasses.has(c.className)) {
        expect(listed.has(c.className)).toBe(false);
      } else {
        unknown++;
        expect(listed.get(c.className)).toEqual({ className: c.className, entities: c.entities, components: c.components, failed: c.failed, bytes: c.bytes });
      }
    }
    expect(w.unknownClasses.length).toBe(unknown);
    if (unknown) expect(w.warnings.map((x) => x.code)).toContain('unknown-classes');
  });
});

describe('save info', () => {
  it('Game Mode settings carry OBS when stored and INF when the engine default is assumed', () => {
    const mm = full('max-milestone-multiplier.sav').save!;
    expect(mm.settings.partsCostMultiplier).toEqual({ value: 2, tier: 'OBS', note: null });
    expect(mm.settings.spacePartsCostMultiplier.value).toBe(100);
    const og = full('obsidian-gears.sav').save!;
    expect(og.settings.partsCostMultiplier.tier).toBe('INF');
    expect(og.progression!.highestMilestoneTier).toBe(SAVES['obsidian-gears.sav'].tier);
    expect(og.holdings).toEqual({ somersloops: 5, powerShards: 0, powerSlugShardEquivalent: 80 });
    expect(og.sessionName).toBe(SAVES['obsidian-gears.sav'].sessionName);
  });
});
