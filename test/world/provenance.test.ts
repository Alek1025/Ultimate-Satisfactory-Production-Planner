/**
 * M1 invariant: provenance survives switching snapshots. Manual entries pin the save they were
 * made against; a later save that contradicts one raises a Manual vs Observed conflict instead
 * of silently overriding either value.
 */
import { describe, expect, it } from 'vitest';
import { composeWorld, makeManualEntry, parseManualEntries, WorldImportError, type ManualEntry, type WorldState } from '../../src/world';
import type { SaveFile } from '../fixtures';
import { byId, catalogSource, docsSource, saveSource } from './support';

const compose = (f: SaveFile | null, manual: ManualEntry[] = []): WorldState =>
  composeWorld({ docs: docsSource(), catalog: catalogSource(), save: f ? saveSource(f) : null, manual });

/** A resource node whose map purity is not pure (so all-pure changes it). */
function impureNode(w: WorldState): string {
  return w.nodes.find((n) => n.kind === 'resource-node' && n.purity === 'impure')!.id;
}

describe('switching snapshots', () => {
  it('switching to another save and back restores the exact same world', () => {
    const a1 = compose('default.sav');
    const b = compose('all-pure-nodes.sav');
    const a2 = compose('default.sav');
    expect(a2).toStrictEqual(a1);
    expect(b.id).not.toBe(a1.id);
  });

  it('fields neither save stores keep their catalog provenance across the switch', () => {
    const a = byId(compose('default.sav'));
    const b = byId(compose('all-pure-nodes.sav'));
    const catalogOffer = (p: WorldState['nodes'][number]['provenance']['resource']) => p.stack.find((s) => s.layer === 'catalog');
    let unchanged = 0;
    for (const [id, na] of a) {
      const nb = b.get(id)!;
      expect(nb.provenance.wellCore).toEqual(na.provenance.wellCore);
      // The catalog offer is unchanged; the newer save may add inferred/observed layers on top.
      expect(catalogOffer(nb.provenance.resource)).toEqual(catalogOffer(na.provenance.resource));
      expect(catalogOffer(nb.provenance.purity)).toEqual(catalogOffer(na.provenance.purity));
      if (nb.provenance.resource.layer === 'catalog') { expect(nb.provenance.resource).toEqual(na.provenance.resource); unchanged++; }
    }
    // All Pure Nodes has miners, which add an inferred layer on a few nodes only.
    expect(unchanged).toBeGreaterThan(550);
  });

  it('observed values carry the source of the snapshot they came from', () => {
    const a = compose('default.sav'), b = compose('random-nodes.sav');
    const sa = saveSource('default.sav').record.id, sb = saveSource('random-nodes.sav').record.id;
    expect(a.nodes.every((n) => n.provenance.position.sourceId === sa)).toBe(true);
    expect(b.nodes.every((n) => n.provenance.position.sourceId === sb)).toBe(true);
    expect(b.nodes.filter((n) => n.provenance.resource.layer === 'observed').every((n) => n.provenance.resource.sourceId === sb)).toBe(true);
  });

  it('the world id is stable for the same inputs and changes with any input', () => {
    const base = compose('default.sav');
    expect(compose('default.sav').id).toBe(base.id);
    expect(compose('all-pure-nodes.sav').id).not.toBe(base.id);
    expect(composeWorld({ docs: docsSource(), save: saveSource('default.sav') }).id).not.toBe(base.id);
    expect(composeWorld({ catalog: catalogSource(), save: saveSource('default.sav') }).id).not.toBe(base.id);
    const entry = makeManualEntry(base, impureNode(base), 'purity', 'normal');
    expect(compose('default.sav', [entry]).id).not.toBe(base.id);
  });
});

describe('manual layer', () => {
  it('a manual value wins (INF), keeps its pinned save and shows what it overrode', () => {
    const a = compose('default.sav');
    const id = impureNode(a);
    const entry = makeManualEntry(a, id, 'purity', 'normal', 'Checked in game');
    expect(entry).toEqual({ nodeId: id, field: 'purity', value: 'normal', pinnedSave: saveSource('default.sav').record.sha256, observedAtPin: null, note: 'Checked in game' });
    const w = compose('default.sav', [entry]);
    const n = byId(w).get(id)!;
    expect(n.purity).toBe('normal');
    expect(n.provenance.purity).toMatchObject({ layer: 'manual', sourceId: 'manual', tier: 'INF', note: 'Checked in game', conflict: null });
    expect(n.provenance.purity.stack.map((s) => [s.layer, s.value])).toEqual([['catalog', 'impure'], ['manual', 'normal']]);
    expect(w.provenance.sources.at(-1)).toMatchObject({ id: 'manual', kind: 'manual', details: { entries: 1 } });
    expect(w.provenance.layers.find((l) => l.layer === 'manual')).toEqual({ layer: 'manual', sourceId: 'manual', fields: 1 });
    expect(w.conflicts).toEqual([]);
    expect(w.manual).toEqual([entry]);
  });

  it('a newer save that contradicts a manual value raises Manual vs Observed, both directions visible', () => {
    const a = compose('default.sav');
    const id = impureNode(a);
    const entry = makeManualEntry(a, id, 'purity', 'normal');
    const b = compose('all-pure-nodes.sav', [entry]);
    const n = byId(b).get(id)!;
    expect(n.purity).toBe('normal'); // manual keeps precedence, but it is flagged, not silent
    const conflict = { nodeId: id, field: 'purity', manual: { value: 'normal', pinnedSave: entry.pinnedSave }, observed: { value: 'pure', sourceId: saveSource('all-pure-nodes.sav').record.id } };
    expect(n.provenance.purity.conflict).toEqual(conflict);
    expect(b.conflicts).toEqual([conflict]);
    expect(b.warnings.find((x) => x.code === 'manual-conflict')?.nodeIds).toEqual([id]);
    expect(n.provenance.purity.stack.map((s) => s.layer)).toEqual(['catalog', 'observed', 'manual']);

    // Switching back to the snapshot it was pinned to: no conflict, same provenance as before.
    const back = compose('default.sav', [entry]);
    expect(back.conflicts).toEqual([]);
    expect(back).toStrictEqual(compose('default.sav', [entry]));
    expect(byId(back).get(id)!.provenance.purity.stack.map((s) => s.layer)).toEqual(['catalog', 'manual']);
  });

  it('no conflict when the player overrode a value they could already see, or the save agrees', () => {
    const b = compose('all-pure-nodes.sav');
    const id = impureNode(compose('default.sav'));
    // Made against all-pure (observed 'pure'), so the player knowingly overrode it.
    const knowing = makeManualEntry(b, id, 'purity', 'impure');
    expect(knowing.observedAtPin).toBe('pure');
    expect(compose('all-pure-nodes.sav', [knowing]).conflicts).toEqual([]);
    // Made against default, value 'pure': all-pure agrees with it.
    const agrees = makeManualEntry(compose('default.sav'), id, 'purity', 'pure');
    expect(compose('all-pure-nodes.sav', [agrees]).conflicts).toEqual([]);
    // Manual value on a field the save never stores: no observed value, no conflict.
    const res = makeManualEntry(compose('default.sav'), id, 'resource', 'Desc_Coal_C');
    expect(compose('all-pure-nodes.sav', [res]).conflicts).toEqual([]);
  });

  it('entries for unknown nodes are kept but not applied', () => {
    const entry = parseManualEntries([{ nodeId: 'BP_ResourceNodeNope', field: 'purity', value: 'pure', pinnedSave: null }]);
    const w = compose('default.sav', entry);
    expect(w.manual).toEqual(entry);
    expect(w.nodes.find((n) => n.id === 'BP_ResourceNodeNope')).toBeUndefined();
    expect(w.warnings.find((x) => x.code === 'manual-unknown-node')?.nodeIds).toEqual(['BP_ResourceNodeNope']);
    expect(w.provenance.layers.find((l) => l.layer === 'manual')!.fields).toBe(0);
  });

  it('entry order does not matter; entries are validated as untrusted input', () => {
    const a = compose('default.sav');
    const [n1, n2] = a.nodes.filter((n) => n.kind === 'resource-node').map((n) => n.id);
    const e1 = makeManualEntry(a, n1!, 'purity', 'pure');
    const e2 = makeManualEntry(a, n2!, 'position', [1, 2, 3]);
    expect(compose('default.sav', [e1, e2])).toStrictEqual(compose('default.sav', [e2, e1]));
    const bad = (x: unknown) => expect(() => parseManualEntries(x)).toThrow(WorldImportError);
    bad({});
    bad([{ nodeId: n1, field: 'purity', value: 'ultra', pinnedSave: null }]);
    bad([{ nodeId: n1, field: 'position', value: [1, 2, Number.NaN], pinnedSave: null }]);
    bad([{ nodeId: n1, field: 'kind', value: 'geyser', pinnedSave: null }]);
    bad([{ nodeId: n1, field: 'purity', value: 'pure', pinnedSave: 'not-a-hash' }]);
    bad([{ nodeId: n1, field: 'purity', value: 'pure', pinnedSave: null, extra: true }]);
    bad([e1, { ...e1, value: 'normal' }]);
  });

  it('a manual position places a node a catalog-only world cannot', () => {
    const w0 = compose(null);
    const id = w0.nodes[0]!.id;
    const entry = makeManualEntry(w0, id, 'position', [100, 200, 300]);
    expect(entry.pinnedSave).toBeNull();
    const w = compose(null, [entry]);
    const n = byId(w).get(id)!;
    expect(n.position).toEqual([100, 200, 300]);
    expect(n.evidence.position).toBe('INF');
    expect(w.bounds).toEqual({ min: [100, 200, 300], max: [100, 200, 300] });
    expect(JSON.parse(JSON.stringify(w))).toStrictEqual(w);
  });
});
