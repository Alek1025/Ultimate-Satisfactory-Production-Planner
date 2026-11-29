import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SnapshotInfo } from '../../src/desktop/contract';
import {
  asWorldState, classStem, formatFieldValue, mapPoints, resourceNames, shortHash, snapshotLabel, tierClass,
} from '../../desktop/src/model';

const prov = (tier: string, layer: string | null = null) => ({ layer, sourceId: null, tier, note: null, stack: [], conflict: null });
const node = (id: string, position: [number, number, number] | null, resource: string | null, purity: string | null, kind = 'resource-node') => ({
  id, kind, position, resource, purity, wellCore: null, extractor: null, inSave: true,
  evidence: {}, provenance: { kind: prov('OBS'), position: prov('OBS'), resource: prov('INF', 'catalog'), purity: prov('INF', 'catalog'), wellCore: prov('N/A'), extractor: prov('N/A') },
});

const world = {
  schemaVersion: 1,
  id: 'w1',
  nodes: [
    node('BP_ResourceNode1', [100, -200, 300], 'Desc_OreIron_C', 'pure'),
    node('BP_ResourceNode2', null, 'Desc_Coal_C', 'normal'),
    node('BP_Core', [5, 5, 5], null, null, 'well-core'),
    node('BP_Odd', [1, 1, 1], 'Desc_Coal_C', null, 'mystery'),
  ],
  evidence: { byField: {}, totals: {} },
  provenance: { sources: [], layers: [], snapshot: {} },
  resources: [{ className: 'Desc_OreIron_C', name: 'Iron Ore', form: 'solid', isRawResource: true }, { className: 'Desc_Coal_C', name: null, form: null, isRawResource: null }],
};

describe('renderer view-models', () => {
  it('accepts a schema-1 World State and rejects anything else', () => {
    expect(asWorldState(world)).toBe(world);
    expect(asWorldState({ ...world, schemaVersion: 2 })).toBeNull();
    expect(asWorldState(null)).toBeNull();
    expect(asWorldState({ schemaVersion: 1 })).toBeNull();
  });

  it('maps only placed nodes, keeps unknown kinds as "other", and filters by resource', () => {
    const w = asWorldState(world)!;
    const pts = mapPoints(w);
    expect(pts.map((p) => p.id)).toEqual(['BP_ResourceNode1', 'BP_Core', 'BP_Odd']);
    expect(pts.find((p) => p.id === 'BP_Odd')!.kind).toBe('other');
    expect(pts[0]).toMatchObject({ x: 100, y: -200, purity: 'pure', kind: 'resource-node' });
    expect(mapPoints(w, 'Desc_Coal_C').map((p) => p.id)).toEqual(['BP_Odd']);
    expect(mapPoints(null)).toEqual([]);
  });

  it('names resources from the Docs file, falling back to the class stem', () => {
    const names = resourceNames(asWorldState(world));
    expect(names.get('Desc_OreIron_C')).toBe('Iron Ore');
    expect(names.get('Desc_Coal_C')).toBe('Coal');
    expect(classStem('Build_MinerMk2_C')).toBe('MinerMk2');
  });

  it('formats field values', () => {
    const names = resourceNames(asWorldState(world));
    expect(formatFieldValue('resource', 'Desc_OreIron_C', names)).toBe('Iron Ore');
    expect(formatFieldValue('purity', 'impure')).toBe('Impure');
    expect(formatFieldValue('kind', 'well-satellite')).toBe('Well satellite');
    expect(formatFieldValue('position', [-110_400, 241_600, 1_250])).toBe('−1,104 / +2,416 m · Z +13 m');
    expect(formatFieldValue('extractor', { className: 'Build_MinerMk1_C', instanceName: 'Build_MinerMk1_C_1' })).toBe('MinerMk1 · Build_MinerMk1_C_1');
    expect(formatFieldValue('wellCore', null)).toBe('—');
  });

  it('labels hashes, tiers and snapshots', () => {
    expect(shortHash('2f48aaaaaaaa1d9c')).toBe('2f48…1d9c');
    expect(shortHash(null)).toBe('—');
    expect(tierClass('N/A')).toBe('na');
    expect(tierClass('OBS')).toBe('obs');
    const snap: SnapshotInfo = {
      id: 's', parent: null, sourceKind: 'save', saveHash: null, docsHash: null, catalogHash: null, createdAt: '2026-11-27T21:40:00Z',
      sources: { save: 'autosave_2.sav', docs: null, catalog: null }, sessionName: 'Northern Works',
    };
    expect(snapshotLabel(snap)).toMatch(/^autosave_2\.sav · .+ · Observed$/);
    expect(snapshotLabel({ ...snap, sourceKind: 'manual', sources: { save: null, docs: null, catalog: null }, sessionName: null })).toMatch(/^Manual survey · .+ · Manual$/);
  });
});

// ---------------------------------------------------------------- renderer bundle rules

const DESKTOP = join(__dirname, '..', '..', 'desktop');
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

describe('renderer sources', () => {
  const all = files(DESKTOP);

  it('contain no bundled assets (no images, fonts, data or map files)', () => {
    const allowed = new Set(['.ts', '.tsx', '.css', '.html']);
    expect(all.filter((f) => !allowed.has(extname(f)))).toEqual([]);
  });

  it('reach no network origin', () => {
    const offenders = all.filter((f) => /https?:\/\/(?!localhost)/.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('carry no recommendation wording in UI copy', () => {
    // String literals and JSX text only: comments and identifiers may say anything.
    const words = /\b(should|recommend(ed|s|ation)?|best|upgrade)\b/i;
    const hits: string[] = [];
    for (const f of all.filter((x) => x.endsWith('.tsx'))) {
      const src = readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '');
      const texts = [...src.matchAll(/'([^'\n]*)'|`([^`\n]*)`|>([^<>{}\n]+)</g)].map((m) => m[1] ?? m[2] ?? m[3] ?? '');
      for (const t of texts) if (words.test(t)) hits.push(`${f}: ${t.trim()}`);
    }
    expect(hits).toEqual([]);
  });
});
