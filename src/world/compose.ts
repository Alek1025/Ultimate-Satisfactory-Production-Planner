/**
 * WorldComposer: `compose(layers) -> WorldState` (architecture.md). Pure and deterministic:
 * the same sources and manual entries always give the same WorldState, byte for byte.
 *
 * Precedence is catalog < inferred < observed < manual. Every node field records the winning
 * layer, its evidence tier and the full stack of offers, so the World & Library screen can show
 * where each value came from and what it overrode.
 */
import type { NodePurity } from '../gamedata/types';
import type { NodeKind } from '../save/summary-types';
import { canonicalJson, hashCanonical } from '../project/canonical';
import type { CatalogSource, DocsSource, SaveSource } from './sources';
import { manualSourceRecord, parseManualEntries } from './manual';
import {
  EVIDENCE_TIERS, LAYERS, NODE_FIELDS, WORLD_SCHEMA_VERSION,
  type EvidenceTier, type FieldProvenance, type FieldValue, type Layer, type LayerRecord, type LayerValue,
  type ManualConflict, type NodeExtractor, type NodeField, type Position, type ResourceCount,
  type ResourceInfo, type SaveInfo, type SettingInfo, type SourceRecord, type WarningCode, type WorldNode,
  type WorldState, type WorldWarning,
} from './types';

export interface ComposeInput {
  docs?: DocsSource | null;
  save?: SaveSource | null;
  catalog?: CatalogSource | null;
  /** Raw or parsed manual entries; validated here. */
  manual?: unknown;
}

const LAYER_RANK: Record<Layer, number> = { catalog: 0, inferred: 1, observed: 2, manual: 3 };
const EXTRACTABLE: ReadonlySet<NodeKind> = new Set<NodeKind>(['resource-node', 'well-satellite']);
const MAX_WARNING_IDS = 20;

type Offers = Partial<Record<NodeField, LayerValue[]>>;

const same = (a: FieldValue, b: FieldValue): boolean => canonicalJson(a) === canonicalJson(b);
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function emptyTierCounts(): Record<EvidenceTier, number> {
  return Object.fromEntries(EVIDENCE_TIERS.map((t) => [t, 0])) as Record<EvidenceTier, number>;
}

export function composeWorld(input: ComposeInput): WorldState {
  const docs = input.docs ?? null;
  const save = input.save ?? null;
  const catalog = input.catalog ?? null;
  const manual = parseManualEntries(input.manual ?? []);
  const manualRecord = manual.length ? manualSourceRecord(manual) : null;

  const warnings: WorldWarning[] = [];
  const warn = (code: WarningCode, message: string, sourceId: string | null = null, nodeIds: string[] = []) => {
    warnings.push({ code, message, sourceId, nodeIds: [...nodeIds].sort(cmp).slice(0, MAX_WARNING_IDS) });
  };
  const assumptions: string[] = [];

  // ------------------------------------------------------------------ offers per layer
  const offers = new Map<string, Offers>();
  const offer = (nodeId: string, field: NodeField, v: LayerValue) => {
    let o = offers.get(nodeId);
    if (!o) { o = {}; offers.set(nodeId, o); }
    (o[field] ??= []).push(v);
  };
  const layerFields: Record<Layer, number> = { catalog: 0, inferred: 0, observed: 0, manual: 0 };
  const add = (nodeId: string, field: NodeField, layer: Layer, sourceId: string, value: FieldValue, tier: EvidenceTier, note: string | null) => {
    offer(nodeId, field, { layer, sourceId, value, tier, note });
    layerFields[layer]++;
  };

  // Catalog: map defaults from the player's CatalogPack.
  if (catalog) {
    const id = catalog.record.id;
    const note = 'Map default from the CatalogPack.';
    for (const e of catalog.catalog.entries.values()) {
      add(e.id, 'kind', 'catalog', id, e.kind, 'INF', note);
      if (e.resource !== undefined) add(e.id, 'resource', 'catalog', id, e.resource, 'INF', note);
      if (e.purity !== undefined) add(e.id, 'purity', 'catalog', id, e.purity, 'INF', note);
      if (e.wellCore !== undefined) add(e.id, 'wellCore', 'catalog', id, e.wellCore, 'INF', note);
    }
  }

  const saveNodeIds = new Set(save?.summary.nodes.map((n) => n.id) ?? []);
  const isRaw = (cls: string): boolean | null => (docs ? !!docs.gameData.items.get(cls)?.isRawResource : null);

  // Inferred: what extractors on a node are outputting.
  if (save) {
    const byNode = new Map<string, typeof save.extractors>();
    for (const l of save.extractors) {
      const list = byNode.get(l.nodeId);
      if (list) list.push(l); else byNode.set(l.nodeId, [l]);
    }
    const ambiguous: string[] = [];
    for (const [nodeId, links] of byNode) {
      const items = [...new Set(links.flatMap((l) => l.outputItems))].filter((i) => isRaw(i) !== false).sort(cmp);
      if (items.length > 1) { ambiguous.push(nodeId); continue; }
      const item = items[0];
      if (!item) continue;
      const by = links.filter((l) => l.outputItems.includes(item)).map((l) => l.instanceName).join(', ');
      add(nodeId, 'resource', 'inferred', save.record.id, item, 'INF', `Inferred from the output of ${by}.`);
    }
    if (ambiguous.length) {
      warn('inference-ambiguous', `${ambiguous.length} node(s) have extractors holding more than one resource, so nothing was inferred for them.`, save.record.id, ambiguous);
    }
  }

  // Observed: what the save stores.
  if (save) {
    const id = save.record.id;
    const extractorsByNode = new Map<string, NodeExtractor[]>();
    for (const l of save.extractors) {
      const list = extractorsByNode.get(l.nodeId) ?? [];
      list.push({ className: l.className, instanceName: l.instanceName });
      extractorsByNode.set(l.nodeId, list);
    }
    for (const n of save.summary.nodes) {
      add(n.id, 'kind', 'observed', id, n.kind, 'OBS', null);
      add(n.id, 'position', 'observed', id, [...n.position] as Position, 'OBS', 'Position stored in the save (cm).');
      if (n.resourceOverride) add(n.id, 'resource', 'observed', id, n.resourceOverride, 'OBS', 'Resource stored in the save (Game Mode node randomization).');
      if (n.purityOverride) add(n.id, 'purity', 'observed', id, n.purityOverride, 'OBS', 'Purity stored in the save (Game Mode node purity).');
      const ex = extractorsByNode.get(n.id) ?? [];
      if (n.kind !== 'well-core') {
        add(n.id, 'extractor', 'observed', id, ex[0] ?? null, 'OBS',
          ex.length === 0 ? 'No extractor on this node in the save.' : ex.length > 1 ? `${ex.length} extractors on this node; showing the first.` : null);
      }
    }
  }

  // Manual: player-entered values (validated against the node set below).
  const nodeIds = [...new Set([...offers.keys()])].sort(cmp);
  const known = new Set(nodeIds);
  const unknownManual = manual.filter((m) => !known.has(m.nodeId));
  if (unknownManual.length) {
    warn('manual-unknown-node', `${unknownManual.length} manual entr${unknownManual.length === 1 ? 'y is' : 'ies are'} for nodes not in this world; they are kept but not applied.`, 'manual', unknownManual.map((m) => m.nodeId));
  }
  for (const m of manual) {
    if (!known.has(m.nodeId)) continue;
    add(m.nodeId, m.field, 'manual', 'manual', m.value, 'INF', m.note ?? 'Entered by the player.');
  }

  // ------------------------------------------------------------------ resolve fields
  const currentSave = save?.record.sha256 ?? null;
  const conflicts: ManualConflict[] = [];
  const naNote = (field: NodeField, kind: NodeKind | null, inSave: boolean | null): string => {
    switch (field) {
      case 'position': return save ? (inSave ? 'The save stores no position.' : 'Not in the loaded save.') : 'No save loaded.';
      case 'extractor': return kind === 'well-core' ? 'Well cores are not extracted directly.' : save ? 'Not in the loaded save.' : 'No save loaded.';
      case 'wellCore': return kind === 'well-satellite' ? (catalog ? 'The CatalogPack gives no well core.' : 'No CatalogPack loaded.') : 'Only well satellites belong to a well core.';
      case 'kind': return 'No source describes this node.';
      case 'purity':
        if (kind === 'well-core') return 'Well cores have no purity.';
        return catalog ? 'Not stored in the save and not in the CatalogPack.' : 'Not stored in the save, and no CatalogPack loaded.';
      case 'resource':
        return catalog ? 'Not stored in the save, not inferred and not in the CatalogPack.' : 'Not stored in the save or inferred, and no CatalogPack loaded.';
    }
  };

  const nodes: WorldNode[] = [];
  const kindMismatch: string[] = [];
  const inferredVsCatalog: string[] = [];
  const inferredVsObserved: string[] = [];
  const notRaw: string[] = [];
  for (const id of nodeIds) {
    const o = offers.get(id) ?? {};
    const inSave = save ? saveNodeIds.has(id) : null;
    const provenance = {} as Record<NodeField, FieldProvenance>;
    const values = {} as Record<NodeField, FieldValue>;
    const kindStack = o.kind ?? [];
    const kind = (kindStack.length ? kindStack[kindStack.length - 1]!.value : null) as NodeKind | null;
    for (const field of NODE_FIELDS) {
      const stack = [...(o[field] ?? [])].sort((a, b) => LAYER_RANK[a.layer] - LAYER_RANK[b.layer]);
      const top = stack[stack.length - 1];
      let conflict: ManualConflict | null = null;
      if (top?.layer === 'manual' && field !== 'kind' && field !== 'extractor') {
        const entry = manual.find((m) => m.nodeId === id && m.field === field)!;
        const obs = stack.find((s) => s.layer === 'observed');
        if (obs && entry.pinnedSave !== currentSave && !same(obs.value, entry.value) && !same(obs.value, entry.observedAtPin)) {
          conflict = { nodeId: id, field, manual: { value: entry.value, pinnedSave: entry.pinnedSave }, observed: { value: obs.value, sourceId: obs.sourceId } };
          conflicts.push(conflict);
        }
      }
      provenance[field] = top
        ? { layer: top.layer, sourceId: top.sourceId, tier: top.tier, note: top.note, stack, conflict }
        : { layer: null, sourceId: null, tier: 'N/A', note: naNote(field, kind, inSave), stack, conflict: null };
      values[field] = top ? top.value : null;
    }
    const at = (field: NodeField, layer: Layer) => o[field]?.find((s) => s.layer === layer)?.value;
    const catKind = at('kind', 'catalog'), obsKind = at('kind', 'observed');
    if (catKind !== undefined && obsKind !== undefined && catKind !== obsKind) kindMismatch.push(id);
    const infRes = at('resource', 'inferred');
    if (infRes !== undefined) {
      const catRes = at('resource', 'catalog'), obsRes = at('resource', 'observed');
      if (obsRes !== undefined && obsRes !== infRes) inferredVsObserved.push(id);
      else if (obsRes === undefined && catRes !== undefined && catRes !== infRes) inferredVsCatalog.push(id);
    }
    const resource = values.resource as string | null;
    if (resource && isRaw(resource) === false) notRaw.push(id);
    const evidence = Object.fromEntries(NODE_FIELDS.map((f) => [f, provenance[f].tier])) as Record<NodeField, EvidenceTier>;
    nodes.push({
      id, kind,
      position: values.position as Position | null,
      resource,
      purity: values.purity as NodePurity | null,
      wellCore: values.wellCore as string | null,
      extractor: values.extractor as NodeExtractor | null,
      inSave, evidence, provenance,
    });
  }

  // ------------------------------------------------------------------ warnings
  const anySource = !!(docs || save || catalog);
  if (!anySource) warn('no-sources', 'No Docs file, save or CatalogPack loaded. The coordinate grid is empty.');
  if (anySource && !docs) warn('no-docs', 'No Docs file loaded: resource names, raw-resource checks, progression and holdings are N/A.');
  if (save && !catalog) warn('no-catalog', 'No CatalogPack loaded: node values the save does not store (default resource, purity, well links) are N/A.');
  if (catalog && !save) warn('no-save', 'No save loaded: node positions and extractors are N/A.', catalog.record.id);
  if (save) {
    const s = save.summary;
    if (s.version.status === 'warning') warn('save-version', s.version.message ?? `Save version: ${s.version.gameVersion}`, save.record.id);
    if (s.source.isModded) warn('save-modded', 'The save is marked as modded. Modded classes are kept, and anything depending on them is N/A.', save.record.id);
    for (const w of s.warnings) warn('save-warning', w, save.record.id);
  }
  if (catalog && save) {
    const missing = [...saveNodeIds].filter((id) => !catalog.catalog.entries.has(id));
    if (missing.length) warn('catalog-missing-node', `${missing.length} save node(s) are missing from the CatalogPack.`, catalog.record.id, missing);
    const extra = [...catalog.catalog.entries.keys()].filter((id) => !saveNodeIds.has(id));
    if (extra.length) warn('catalog-extra-node', `${extra.length} CatalogPack node(s) are not in this save.`, catalog.record.id, extra);
  }
  if (kindMismatch.length) warn('catalog-kind-mismatch', `${kindMismatch.length} node(s) have a different kind in the CatalogPack than in the save; the save's kind is used.`, catalog?.record.id ?? null, kindMismatch);
  if (inferredVsCatalog.length) warn('inferred-vs-catalog', `${inferredVsCatalog.length} node(s) have an extractor outputting a resource other than the CatalogPack's; the inferred resource is used.`, save?.record.id ?? null, inferredVsCatalog);
  if (inferredVsObserved.length) warn('inferred-vs-observed', `${inferredVsObserved.length} node(s) have an extractor outputting a resource other than the one stored in the save; the stored resource is used.`, save?.record.id ?? null, inferredVsObserved);
  if (notRaw.length) warn('resource-not-raw', `${notRaw.length} node(s) have a resource that is not a raw resource in the Docs file.`, docs?.record.id ?? null, notRaw);
  if (conflicts.length) {
    warn('manual-conflict', `${conflicts.length} manual value(s) differ from what the loaded save now shows (Manual vs Observed).`, 'manual', conflicts.map((c) => c.nodeId));
  }
  const unknownClasses = (save?.census ?? []).filter((c) => !c.interpreted)
    .map((c) => ({ className: c.className, entities: c.entities, components: c.components, failed: c.failed, bytes: c.bytes }));
  if (unknownClasses.length) {
    warn('unknown-classes', `${unknownClasses.length} save class(es) are kept but not interpreted; anything that depends on them is N/A.`, save!.record.id);
  }
  const extractable = nodes.filter((n) => n.kind && EXTRACTABLE.has(n.kind));
  const unavailable = extractable.filter((n) => n.evidence.resource === 'N/A' || n.evidence.purity === 'N/A');
  if (unavailable.length) {
    warn('unavailable-fields', `${unavailable.length} of ${extractable.length} extractable node(s) have an N/A resource or purity.`, null, unavailable.map((n) => n.id));
  }

  // ------------------------------------------------------------------ assumptions
  if (save) for (const a of save.summary.assumptions) if (!/node catalog/.test(a)) assumptions.push(a);
  if (catalog) {
    const fromCatalog = (f: NodeField) => extractable.filter((n) => n.provenance[f].layer === 'catalog').length;
    const r = fromCatalog('resource'), p = fromCatalog('purity');
    if (r || p) assumptions.push(`Not stored in the save, so taken from the CatalogPack's map defaults: resource for ${r} node(s), purity for ${p} node(s).`);
  }
  const inferred = nodes.filter((n) => n.provenance.resource.layer === 'inferred').length;
  if (inferred) assumptions.push(`Resource inferred from what the node's extractor is outputting for ${inferred} node(s).`);

  // ------------------------------------------------------------------ derived views
  const evidenceByField = Object.fromEntries(NODE_FIELDS.map((f) => [f, emptyTierCounts()])) as Record<NodeField, Record<EvidenceTier, number>>;
  const totals = emptyTierCounts();
  for (const n of nodes) for (const f of NODE_FIELDS) { evidenceByField[f][n.evidence[f]]++; totals[n.evidence[f]]++; }

  const resourceClasses = new Set<string>();
  for (const n of nodes) for (const s of n.provenance.resource.stack) if (typeof s.value === 'string') resourceClasses.add(s.value);
  const resources: ResourceInfo[] = [...resourceClasses].sort(cmp).map((cls) => {
    const item = docs?.gameData.items.get(cls);
    return { className: cls, name: docs?.labels.names.get(cls) ?? null, form: docs ? (item?.form ?? null) : null, isRawResource: isRaw(cls) };
  });

  const countMap = new Map<string, ResourceCount>();
  for (const n of extractable) {
    if (!n.resource) continue;
    const c = countMap.get(n.resource) ?? { resource: n.resource, impure: 0, normal: 0, pure: 0, unknownPurity: 0 };
    if (n.purity) c[n.purity]++; else c.unknownPurity++;
    countMap.set(n.resource, c);
  }
  const resourceCounts = [...countMap.values()].sort((a, b) => cmp(a.resource, b.resource));

  const placed = nodes.filter((n) => n.position);
  const bounds = placed.length ? {
    min: [0, 1, 2].map((i) => Math.min(...placed.map((n) => n.position![i]!))) as Position,
    max: [0, 1, 2].map((i) => Math.max(...placed.map((n) => n.position![i]!))) as Position,
  } : null;

  // ------------------------------------------------------------------ provenance
  const sources: SourceRecord[] = [docs?.record, catalog?.record, save?.record, manualRecord ?? undefined]
    .filter((r): r is SourceRecord => !!r);
  const layerSource: Record<Layer, string | null> = {
    catalog: catalog?.record.id ?? null,
    inferred: save && layerFields.inferred ? save.record.id : null,
    observed: save?.record.id ?? null,
    manual: manualRecord ? 'manual' : null,
  };
  const layers: LayerRecord[] = LAYERS.map((layer) => ({ layer, sourceId: layerSource[layer], fields: layerFields[layer] }));
  const snapshot = {
    saveSha256: save?.record.sha256 ?? null,
    docsSha256: docs?.record.sha256 ?? null,
    docsContentHash: docs?.gameData.contentHash ?? null,
    catalogSha256: catalog?.record.sha256 ?? null,
  };

  const world: WorldState = {
    schemaVersion: WORLD_SCHEMA_VERSION,
    id: hashCanonical({ schemaVersion: WORLD_SCHEMA_VERSION, snapshot, manual }),
    nodes,
    evidence: { byField: evidenceByField, totals },
    provenance: { sources, layers, snapshot },
    warnings,
    assumptions,
    conflicts,
    resources,
    resourceCounts,
    bounds,
    save: save ? saveInfo(save) : null,
    unknownClasses,
    manual,
    snapshotInput: {
      sourceKind: save ? 'save' : 'manual',
      saveHash: snapshot.saveSha256,
      docsHash: snapshot.docsSha256,
      catalogHash: snapshot.catalogSha256,
      observations: save ? {
        nodes: save.summary.nodes.map((n) => ({
          id: n.id, kind: n.kind, position: [...n.position] as Position,
          resource: n.resourceOverride ?? null, purity: n.purityOverride ?? null,
        })),
      } : null,
    },
  };
  return world;
}

function setting(s: { value: string | number | null; source: 'save' | 'default' }): SettingInfo {
  return s.source === 'save'
    ? { value: s.value, tier: 'OBS', note: null }
    : { value: s.value, tier: 'INF', note: 'Not stored in the save; the engine default is assumed.' };
}

function saveInfo(save: SaveSource): SaveInfo {
  const s = save.summary;
  const p = s.progression;
  return {
    sourceId: save.record.id,
    sessionName: s.source.sessionName,
    saveName: s.source.saveName,
    savedAt: s.source.savedAt,
    playDurationSeconds: s.source.playDurationSeconds,
    version: { ...s.version },
    isModded: s.source.isModded,
    creativeMode: s.source.creativeMode,
    settings: {
      partsCostMultiplier: setting(s.gameMode.partsCostMultiplier),
      spacePartsCostMultiplier: setting(s.gameMode.spacePartsCostMultiplier),
      nodePurity: setting(s.gameMode.nodePurity),
      nodeRandomization: setting(s.gameMode.nodeRandomization),
      nodeRandomizationSeed: setting(s.gameMode.nodeRandomizationSeed),
    },
    unrecognizedSettings: Object.keys(s.gameMode.unrecognized).sort(cmp),
    progression: save.withDocs ? {
      highestMilestoneTier: p.highestMilestoneTier,
      milestones: p.milestones.length,
      mamResearch: p.mamResearch.length,
      alternateSchematics: p.alternateSchematics.length,
      unlockedRecipes: p.unlockedRecipes.length,
      overclockUnlocked: p.overclockUnlocked,
      productionBoostUnlocked: p.productionBoostUnlocked,
      phase: p.phase.currentIndex ?? (p.phase.current ? null : 0),
    } : null,
    holdings: save.withDocs ? {
      somersloops: s.holdings.somersloops.total,
      powerShards: s.holdings.powerShards.total,
      powerSlugShardEquivalent: s.holdings.powerSlugs.shardEquivalent,
    } : null,
  };
}
