/**
 * Sources: read each input file once into an immutable observation set with its provenance
 * record (`Source.read() -> Observations {kind, provenance, hashes}` in architecture.md).
 *
 * The engine can keep these and recompose cheaply, e.g. when the player switches snapshots it
 * reads only the new save and reuses the parsed Docs file and CatalogPack.
 */
import { readDocsFile, parseGameData, parseLabels, GameDataError } from '../gamedata/docs-parser';
import { readCatalogPack, NodeCatalogError, type NodeCatalog } from '../gamedata/node-catalog';
import type { GameData, Labels } from '../gamedata/types';
import { readSave, type ParsedSave, type SaveObject } from '../save/save-reader';
import { summarizeSave, classOfPath, INTERPRETED_CLASSES } from '../save/extract';
import { classCensus, type ClassCensusEntry } from '../save/census';
import type { SaveSummary } from '../save/summary-types';
import { SaveFormatError } from '../save/binary-reader';
import { sha256Hex } from '../util/hash';
import type { SourceRecord } from './types';

export type WorldImportErrorCode =
  | 'file-not-found'
  | 'read-failed'
  | 'docs-invalid'
  | 'save-invalid'
  | 'catalog-invalid'
  | 'catalog-hash-mismatch'
  | 'manual-invalid';

export class WorldImportError extends Error {
  constructor(
    message: string,
    public readonly code: WorldImportErrorCode,
    /** Which input failed. */
    public readonly source: 'docs' | 'save' | 'catalog' | 'manual',
  ) {
    super(message);
    this.name = 'WorldImportError';
  }
}

export interface DocsSource {
  record: SourceRecord;
  gameData: GameData;
  labels: Labels;
}

export interface CatalogSource {
  record: SourceRecord;
  catalog: NodeCatalog;
}

/** A building in the save that extracts from a node, with what its output holds. */
export interface ExtractorLink {
  nodeId: string;
  className: string;
  instanceName: string;
  /** Distinct item classes in its output inventory (empty when it holds nothing). */
  outputItems: string[];
}

export interface SaveSource {
  record: SourceRecord;
  summary: SaveSummary;
  census: ClassCensusEntry[];
  extractors: ExtractorLink[];
  /** False when the save was read without a Docs file: progression and holdings are N/A. */
  withDocs: boolean;
}

const baseName = (name: string): string => name.replace(/^.*[\\/]/, '');

function fileRecord(kind: 'docs' | 'save' | 'catalog', bytes: Uint8Array, fileName: string, label: string,
  details: SourceRecord['details']): SourceRecord {
  const sha256 = sha256Hex(bytes);
  return { id: `${kind}:${sha256}`, kind, fileName: baseName(fileName), sha256, byteLength: bytes.byteLength, label, details };
}

/** Docs file (`CommunityResources/Docs/<locale>.json`). The locale is taken from the file name. */
export function readDocsSource(bytes: Uint8Array, fileName: string): DocsSource {
  let gameData: GameData, labels: Labels;
  const language = baseName(fileName).replace(/\.json$/i, '') || 'unknown';
  try {
    const groups = readDocsFile(bytes);
    gameData = parseGameData(groups);
    labels = parseLabels(groups, language);
  } catch (e) {
    if (e instanceof GameDataError) throw new WorldImportError(e.message, 'docs-invalid', 'docs');
    throw new WorldImportError(`Docs file could not be read: ${(e as Error).message}`, 'docs-invalid', 'docs');
  }
  const record = fileRecord('docs', bytes, fileName, `Docs ${language}`, {
    language,
    contentHash: gameData.contentHash,
    items: gameData.items.size,
    recipes: gameData.recipes.size,
  });
  return { record, gameData, labels };
}

/** CatalogPack. With `expectedSha256` (the hash a project pinned), a different file is rejected. */
export function readCatalogSource(bytes: Uint8Array, fileName: string, expectedSha256?: string): CatalogSource {
  try {
    const pack = readCatalogPack(bytes, expectedSha256 !== undefined ? { expectedSha256 } : {});
    const record = fileRecord('catalog', bytes, fileName, `CatalogPack ${pack.catalog.gameVersion || '?'}`, {
      source: pack.catalog.source,
      gameVersion: pack.catalog.gameVersion,
      entries: pack.catalog.entries.size,
    });
    return { record, catalog: pack.catalog };
  } catch (e) {
    if (e instanceof NodeCatalogError) {
      throw new WorldImportError(e.message, e.code === 'hash-mismatch' ? 'catalog-hash-mismatch' : 'catalog-invalid', 'catalog');
    }
    throw e;
  }
}

/** Warnings `summarizeSave` emits only because the stub game data is empty. */
const DOCS_DEPENDENT_WARNING = /not a raw resource in the game data|not in the loaded game data|into Power Shards in the game data/;

/** Empty game data, used to read a save's map facts when no Docs file is loaded. */
function emptyGameData(): GameData {
  const none = { value: 0, note: 'No Docs file loaded.' };
  return {
    items: new Map(), recipes: new Map(), buildings: new Map(), extractors: new Map(), pressurizers: new Map(), generators: new Map(),
    transports: new Map(), schematics: new Map(), buildRecipes: new Map(),
    shards: { overclockPerShard: 0, sloopExtraBoost: 0, powerShardItem: '', somersloopItem: '' },
    constants: {
      purityMultiplier: { value: { impure: 0, normal: 0, pure: 0 }, note: none.note },
      powerShardSlots: none,
      defaultSloopSlots: none,
    },
    contentHash: '',
    warnings: [],
  };
}

const shortName = (instanceName: string): string => instanceName.replace(/^.*\./, '');

interface StackShape { value?: { Item?: { value?: { value?: { item?: { pathName?: string } } } }; NumItems?: { value?: unknown } } }

/** Item classes held in an inventory component's stacks. */
function inventoryItems(o: SaveObject | undefined): string[] {
  const stacks = o?.properties['mInventoryStacks']?.value;
  if (!Array.isArray(stacks)) return [];
  const out = new Set<string>();
  for (const s of stacks as StackShape[]) {
    const path = s?.value?.Item?.value?.value?.item?.pathName;
    const n = s?.value?.NumItems?.value;
    const count = typeof n === 'number' ? n : typeof n === 'bigint' ? Number(n) : 0;
    if (path && count > 0) out.add(classOfPath(path));
  }
  return [...out].sort();
}

/**
 * Buildings whose `mExtractableResource` points at a node (miners, oil pumps, well
 * extractors). Targets that are not nodes (water volumes) are ignored.
 */
function extractorLinks(save: ParsedSave, nodeIds: ReadonlySet<string>): { links: ExtractorLink[]; classes: Set<string> } {
  const byInstance = new Map<string, SaveObject>();
  for (const l of save.levels) for (const o of l.objects) byInstance.set(o.instanceName, o);
  const links: ExtractorLink[] = [];
  const classes = new Set<string>();
  for (const o of byInstance.values()) {
    if (o.kind !== 'entity') continue;
    const ref = o.properties['mExtractableResource']?.value as { pathName?: string } | undefined;
    const target = ref?.pathName ? shortName(ref.pathName) : '';
    if (!target || !nodeIds.has(target)) continue;
    classes.add(o.className);
    links.push({
      nodeId: target,
      className: o.className,
      instanceName: shortName(o.instanceName),
      outputItems: inventoryItems(byInstance.get(`${o.instanceName}.OutputInventory`)),
    });
  }
  links.sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : a.instanceName < b.instanceName ? -1 : a.instanceName > b.instanceName ? 1 : 0));
  return { links, classes };
}

/** A save file. Without `docs`, map facts are read but progression and holdings are N/A. */
export function readSaveSource(bytes: Uint8Array, fileName: string, docs?: DocsSource): SaveSource {
  let save: ParsedSave;
  try {
    save = readSave(bytes);
  } catch (e) {
    const why = e instanceof SaveFormatError ? e.message : `could not be read: ${(e as Error).message}`;
    throw new WorldImportError(`Save ${baseName(fileName)}: ${why}`, 'save-invalid', 'save');
  }
  let summary: SaveSummary;
  try {
    summary = summarizeSave(save, docs?.gameData ?? emptyGameData());
  } catch (e) {
    throw new WorldImportError(`Save ${baseName(fileName)} could not be interpreted: ${(e as Error).message}`, 'save-invalid', 'save');
  }
  if (!docs) summary = { ...summary, warnings: summary.warnings.filter((w) => !DOCS_DEPENDENT_WARNING.test(w)) };
  const nodeIds = new Set(summary.nodes.map((n) => n.id));
  const { links, classes } = extractorLinks(save, nodeIds);
  const census = classCensus(save, new Set([...INTERPRETED_CLASSES, ...classes]));
  const record = fileRecord('save', bytes, fileName, `Save: ${summary.source.sessionName.trim() || baseName(fileName)}`, {
    sessionName: summary.source.sessionName,
    saveVersion: summary.source.saveVersion,
    buildVersion: summary.source.buildVersion,
    savedAt: summary.source.savedAt,
    nodes: summary.nodes.length,
  });
  return { record, summary, census, extractors: links, withDocs: !!docs };
}
