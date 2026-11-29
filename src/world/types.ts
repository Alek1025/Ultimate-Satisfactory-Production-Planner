/**
 * World State: the composed, JSON-serializable view of the player's world that every screen
 * reads (architecture.md, "World State").
 *
 * - Layers, lowest to highest precedence: catalog < inferred < observed < manual.
 * - Every node field carries an evidence tier (OBS, DER, INF, N/A) and its provenance: the
 *   winning layer and source, plus every layer that offered a value ("fall-through").
 * - Nothing here holds a Map, class instance, bigint or undefined value, so a WorldState
 *   survives `JSON.stringify` / `structuredClone` / IPC unchanged.
 */
import type { NodePurity } from '../gamedata/types';
import type { NodeKind, VersionCheck } from '../save/summary-types';

export const WORLD_SCHEMA_VERSION = 1;

/** Layers, lowest to highest precedence. */
export const LAYERS = ['catalog', 'inferred', 'observed', 'manual'] as const;
export type Layer = (typeof LAYERS)[number];

/**
 * Evidence tiers, separate from layers:
 * - OBS: read from the save (a value the game stored);
 * - DER: computed from other values (counts, bounds);
 * - INF: assumed or asserted, not observed: catalog map defaults, values inferred from
 *   buildings, and player-entered (manual) values;
 * - N/A: unavailable. Anything that depends on an N/A value is itself N/A.
 */
export const EVIDENCE_TIERS = ['OBS', 'DER', 'INF', 'N/A'] as const;
export type EvidenceTier = (typeof EVIDENCE_TIERS)[number];

export type SourceKind = 'docs' | 'save' | 'catalog' | 'manual';

/** One input file (or the manual-entry set) that contributed to the world. */
export interface SourceRecord {
  /** Stable id: `<kind>:<sha256>` for files, `manual` for the manual layer. */
  id: string;
  kind: SourceKind;
  /** File name as supplied (no directory), or null for the manual layer. */
  fileName: string | null;
  /** Lower-case hex SHA-256 of the file bytes, or of the canonical manual-entry list. */
  sha256: string;
  byteLength: number;
  /** Short human label, e.g. "Docs en-US", "Save: 1.2 Default". */
  label: string;
  /** Kind-specific facts (all JSON scalars). */
  details: Record<string, string | number | boolean | null>;
}

export const NODE_FIELDS = ['kind', 'position', 'resource', 'purity', 'wellCore', 'extractor'] as const;
export type NodeField = (typeof NODE_FIELDS)[number];

export type Position = [number, number, number];

/** A building observed in the save that extracts from this node. */
export interface NodeExtractor {
  className: string;
  /** Short instance name, e.g. "Build_MinerMk1_C_2147398775". */
  instanceName: string;
}

export type FieldValue = string | Position | NodeExtractor | null;

/** One layer's offer for one field. */
export interface LayerValue {
  layer: Layer;
  sourceId: string;
  value: FieldValue;
  tier: EvidenceTier;
  note: string | null;
}

/** A manual value that a newer save contradicts. Shown as "Manual vs Observed" (uses --warn). */
export interface ManualConflict {
  nodeId: string;
  field: ManualField;
  manual: { value: FieldValue; pinnedSave: string | null };
  observed: { value: FieldValue; sourceId: string };
}

export interface FieldProvenance {
  /** The winning layer, or null when no layer offered a value (tier N/A). */
  layer: Layer | null;
  sourceId: string | null;
  tier: EvidenceTier;
  note: string | null;
  /** Every layer that offered a value, lowest to highest precedence. */
  stack: LayerValue[];
  conflict: ManualConflict | null;
}

export interface WorldNode {
  /** Stable map instance name, e.g. "BP_ResourceNode620". */
  id: string;
  kind: NodeKind | null;
  /** World position in cm (save frame), or null when no save placed it. */
  position: Position | null;
  /** Item ClassName, e.g. "Desc_OreIron_C". */
  resource: string | null;
  purity: NodePurity | null;
  /** Well satellites: the id of their well core. */
  wellCore: string | null;
  extractor: NodeExtractor | null;
  /** True/false when a save is loaded (is the node in it?), null without a save. */
  inSave: boolean | null;
  /** Evidence chip per field (same as `provenance[field].tier`). */
  evidence: Record<NodeField, EvidenceTier>;
  provenance: Record<NodeField, FieldProvenance>;
}

export interface ResourceInfo {
  className: string;
  /** Display name from the Docs file, or null when no Docs file is loaded or it has none. */
  name: string | null;
  form: 'solid' | 'liquid' | 'gas' | 'invalid' | null;
  /** True when the Docs file lists it as a raw resource; null without a Docs file. */
  isRawResource: boolean | null;
}

/** Extractable nodes (resource nodes and well satellites) per resource and purity. Tier DER. */
export interface ResourceCount {
  resource: string;
  impure: number;
  normal: number;
  pure: number;
  /** Nodes of this resource whose purity is N/A. */
  unknownPurity: number;
}

export type WarningCode =
  | 'no-sources'
  | 'no-docs'
  | 'no-catalog'
  | 'no-save'
  | 'save-version'
  | 'save-modded'
  | 'save-warning'
  | 'catalog-kind-mismatch'
  | 'catalog-missing-node'
  | 'catalog-extra-node'
  | 'resource-not-raw'
  | 'inferred-vs-catalog'
  | 'inferred-vs-observed'
  | 'inference-ambiguous'
  | 'manual-unknown-node'
  | 'manual-conflict'
  | 'unknown-classes'
  | 'unavailable-fields';

export interface WorldWarning {
  code: WarningCode;
  message: string;
  sourceId: string | null;
  /** Up to 20 affected node ids (the message gives the full count). */
  nodeIds: string[];
}

export interface SettingInfo {
  value: string | number | null;
  /** OBS when the save stores it, INF when the save omits it and the engine default is assumed. */
  tier: EvidenceTier;
  note: string | null;
}

export interface SaveInfo {
  sourceId: string;
  sessionName: string;
  saveName: string;
  savedAt: string;
  playDurationSeconds: number;
  version: VersionCheck;
  isModded: boolean;
  creativeMode: boolean;
  settings: {
    partsCostMultiplier: SettingInfo;
    spacePartsCostMultiplier: SettingInfo;
    nodePurity: SettingInfo;
    nodeRandomization: SettingInfo;
    nodeRandomizationSeed: SettingInfo;
  };
  /** Game-State properties that look like Game Mode settings but are not interpreted. */
  unrecognizedSettings: string[];
  /** Needs the Docs file to classify schematics; null (N/A) without one. */
  progression: {
    highestMilestoneTier: number;
    milestones: number;
    mamResearch: number;
    alternateSchematics: number;
    unlockedRecipes: number;
    overclockUnlocked: boolean;
    productionBoostUnlocked: boolean;
    phase: number | null;
  } | null;
  /** Needs the Docs file for item classes; null (N/A) without one. */
  holdings: {
    somersloops: number;
    powerShards: number;
    powerSlugShardEquivalent: number;
  } | null;
}

/** A save class the world does not interpret. Kept (never dropped); dependents are N/A. */
export interface UnknownClass {
  className: string;
  entities: number;
  components: number;
  failed: number;
  bytes: number;
}

export interface LayerRecord {
  layer: Layer;
  /** The source feeding this layer, or null when the layer is empty. */
  sourceId: string | null;
  /** Number of node fields this layer offered a value for. */
  fields: number;
}

/** Hashes of the inputs that define this world snapshot. */
export interface SnapshotInfo {
  saveSha256: string | null;
  docsSha256: string | null;
  /** GameData.contentHash: the language-independent Docs model. */
  docsContentHash: string | null;
  catalogSha256: string | null;
}

/** Ready-made input for `ProjectStore.addSnapshot`. */
export interface SnapshotInputShape {
  sourceKind: 'save' | 'manual';
  saveHash: string | null;
  docsHash: string | null;
  catalogHash: string | null;
  observations: {
    nodes: { id: string; kind: NodeKind; position: Position; resource: string | null; purity: NodePurity | null }[];
  } | null;
}

export interface WorldEvidence {
  /** Field -> tier -> number of nodes. */
  byField: Record<NodeField, Record<EvidenceTier, number>>;
  totals: Record<EvidenceTier, number>;
}

export interface WorldProvenance {
  sources: SourceRecord[];
  layers: LayerRecord[];
  snapshot: SnapshotInfo;
}

export interface WorldBounds {
  /** Min/max of node positions in cm. Tier DER. */
  min: Position;
  max: Position;
}

export interface WorldState {
  schemaVersion: typeof WORLD_SCHEMA_VERSION;
  /** SHA-256 over the input hashes and manual entries: same inputs, same id. */
  id: string;
  /** Sorted by id. */
  nodes: WorldNode[];
  evidence: WorldEvidence;
  provenance: WorldProvenance;
  warnings: WorldWarning[];
  /** Plain-language notes on values that were assumed rather than read. */
  assumptions: string[];
  conflicts: ManualConflict[];
  /** Raw resources referenced by nodes, sorted by className. */
  resources: ResourceInfo[];
  resourceCounts: ResourceCount[];
  /** Null when no node has a position (the grid shows the empty world). */
  bounds: WorldBounds | null;
  save: SaveInfo | null;
  unknownClasses: UnknownClass[];
  /** The manual entries this world was composed with (canonical order). */
  manual: ManualEntry[];
  snapshotInput: SnapshotInputShape;
}

export const MANUAL_FIELDS = ['resource', 'purity', 'position', 'wellCore'] as const;
export type ManualField = (typeof MANUAL_FIELDS)[number];

/**
 * A player-entered value. It pins the save it was made against (`pinnedSave`, the save's
 * SHA-256, or null for a world without a save) and the observed value it saw then, so a newer
 * save that contradicts it raises a Manual vs Observed conflict instead of silently winning.
 */
export interface ManualEntry {
  nodeId: string;
  field: ManualField;
  value: string | Position;
  pinnedSave: string | null;
  /** The observed value when the entry was made (null when the save stored none). */
  observedAtPin: FieldValue;
  note: string | null;
}
