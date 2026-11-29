// View-model helpers: turn the World State and contract records into display values.
// Pure functions only (unit-tested in Node).
import type { SnapshotInfo } from '../../src/desktop/contract';
import type {
  EvidenceTier, FieldValue, Layer, NodeField, NodeExtractor, Position, SourceRecord, WorldNode, WorldState,
} from '../../src/world/types';
import type { MapPoint, MarkerKind } from './atlas/render';

/** Loose shape check of the payload Main returns for `world:get` (its type is owned by src/world). */
export function asWorldState(v: unknown): WorldState | null {
  if (!v || typeof v !== 'object') return null;
  const w = v as Partial<WorldState>;
  if (w.schemaVersion !== 1 || typeof w.id !== 'string' || !Array.isArray(w.nodes) || !w.provenance || !w.evidence) return null;
  return w as WorldState;
}

export const shortHash = (h: string | null | undefined, n = 4): string => (h ? `${h.slice(0, n)}…${h.slice(-n)}` : '—');

export const LAYER_LABEL: Record<Layer, string> = { catalog: 'Catalog', inferred: 'Inferred', observed: 'Observed', manual: 'Manual' };

export const TIER_TITLE: Record<EvidenceTier, string> = {
  OBS: 'Observed: read from the save',
  DER: 'Derived: computed from other values',
  INF: 'Inferred: assumed, a map default or a player entry',
  'N/A': 'Unavailable',
};

export const tierClass = (t: EvidenceTier): string => (t === 'N/A' ? 'na' : t.toLowerCase());

export const FIELD_LABEL: Record<NodeField, string> = {
  kind: 'Kind', position: 'Position', resource: 'Resource', purity: 'Purity', wellCore: 'Well core', extractor: 'Extractor',
};

export const KIND_LABEL: Record<string, string> = {
  'resource-node': 'Resource node', 'well-satellite': 'Well satellite', 'well-core': 'Well core', geyser: 'Geyser',
};

/** "Desc_OreIron_C" -> "OreIron" when the Docs file has no display name. */
export function classStem(className: string): string {
  return className.replace(/^(Desc|BP|Build)_/, '').replace(/_C$/, '');
}

export function resourceNames(world: WorldState | null): Map<string, string> {
  const m = new Map<string, string>();
  for (const r of world?.resources ?? []) m.set(r.className, r.name ?? classStem(r.className));
  return m;
}

export function formatMetres(cm: number): string {
  const m = Math.round(cm / 100);
  return (m > 0 ? '+' : m < 0 ? '−' : '') + Math.abs(m).toLocaleString('en-US');
}

export function formatPositionValue(p: Position): string {
  return `${formatMetres(p[0])} / ${formatMetres(p[1])} m · Z ${formatMetres(p[2])} m`;
}

const isPosition = (v: FieldValue): v is Position => Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number');
const isExtractor = (v: FieldValue): v is NodeExtractor => !!v && typeof v === 'object' && !Array.isArray(v) && 'className' in v;

export function formatFieldValue(field: NodeField, v: FieldValue, names?: Map<string, string>): string {
  if (v === null) return '—';
  if (isPosition(v)) return formatPositionValue(v);
  if (isExtractor(v)) return `${classStem(v.className)} · ${v.instanceName}`;
  if (field === 'resource') return names?.get(v) ?? classStem(v);
  if (field === 'purity') return v.charAt(0).toUpperCase() + v.slice(1);
  if (field === 'kind') return KIND_LABEL[v] ?? v;
  return v;
}

export function nodeTitle(n: WorldNode, names?: Map<string, string>): string {
  const what = n.resource ? names?.get(n.resource) ?? classStem(n.resource) : n.kind === 'well-core' ? 'Well core' : n.kind === 'geyser' ? 'Geyser' : 'Unknown resource';
  return `${what} · ${n.id}`;
}

const MARKER_KINDS: ReadonlySet<string> = new Set(['resource-node', 'well-satellite', 'well-core', 'geyser']);

/** Nodes with a position become map points; filtered by resource when a filter is set. */
export function mapPoints(world: WorldState | null, resource: string | null = null): MapPoint[] {
  const out: MapPoint[] = [];
  for (const n of world?.nodes ?? []) {
    if (!n.position) continue;
    if (resource && n.resource !== resource) continue;
    out.push({
      id: n.id,
      x: n.position[0],
      y: n.position[1],
      kind: (n.kind && MARKER_KINDS.has(n.kind) ? n.kind : 'other') as MarkerKind,
      purity: n.purity,
      resource: n.resource,
    });
  }
  return out;
}

export function sourceById(world: WorldState | null, id: string | null): SourceRecord | null {
  if (!world || !id) return null;
  return world.provenance.sources.find((s) => s.id === id) ?? null;
}

export function formatTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60);
  return h > 0 ? `${h} h ${m} min` : `${m} min`;
}

/**
 * Label of a snapshot: "autosave_2.sav · Nov 27, 21:40 · Observed". The time is when the save was
 * written (`savedAt`, from the World State) when known, else when the snapshot was imported.
 */
export function snapshotLabel(s: SnapshotInfo, savedAt?: string | null): string {
  const name = s.sources.save ?? s.sessionName ?? (s.sourceKind === 'manual' ? 'Manual survey' : 'Snapshot');
  const kind = s.sourceKind === 'save' ? 'Observed' : s.sourceKind === 'manual' ? 'Manual' : s.sourceKind === 'preset' ? 'Preset' : 'Telemetry';
  return `${name} · ${formatTime(savedAt ?? s.createdAt)} · ${kind}`;
}

export function fileName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}
