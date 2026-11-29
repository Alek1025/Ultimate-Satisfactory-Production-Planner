/**
 * Manual layer: player-entered node values, pinned to the save they were made against.
 * Entries are validated as untrusted input (they arrive over IPC and from `.ussp` files).
 */
import { z } from 'zod';
import { canonicalJson } from '../project/canonical';
import { sha256Hex } from '../util/hash';
import { WorldImportError } from './sources';
import type { FieldValue, ManualEntry, ManualField, Position, SourceRecord, WorldState } from './types';

// z.number() rejects NaN and ±Infinity.
const position = z.tuple([z.number(), z.number(), z.number()]);
const extractor = z.strictObject({ className: z.string(), instanceName: z.string() });
const fieldValue = z.union([z.string(), position, extractor, z.null()]);

const common = {
  nodeId: z.string().min(1),
  pinnedSave: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  observedAtPin: fieldValue.default(null),
  note: z.string().nullable().default(null),
};

const entrySchema = z.discriminatedUnion('field', [
  z.strictObject({ ...common, field: z.literal('resource'), value: z.string().min(1) }),
  z.strictObject({ ...common, field: z.literal('purity'), value: z.enum(['impure', 'normal', 'pure']) }),
  z.strictObject({ ...common, field: z.literal('position'), value: position }),
  z.strictObject({ ...common, field: z.literal('wellCore'), value: z.string().min(1) }),
]);

const listSchema = z.array(entrySchema);

/** Validate and canonicalize manual entries (sorted by node, then field; one entry per pair). */
export function parseManualEntries(input: unknown): ManualEntry[] {
  const parsed = listSchema.safeParse(input);
  if (!parsed.success) {
    throw new WorldImportError(`Invalid manual entries: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`, 'manual-invalid', 'manual');
  }
  const entries = parsed.data as ManualEntry[];
  const seen = new Set<string>();
  for (const e of entries) {
    const key = `${e.nodeId}\u0000${e.field}`;
    if (seen.has(key)) throw new WorldImportError(`Two manual entries for ${e.nodeId}.${e.field}`, 'manual-invalid', 'manual');
    seen.add(key);
  }
  return entries
    .map((e) => ({ nodeId: e.nodeId, field: e.field, value: e.value, pinnedSave: e.pinnedSave, observedAtPin: e.observedAtPin, note: e.note }))
    .sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : a.field < b.field ? -1 : a.field > b.field ? 1 : 0));
}

export function manualSourceRecord(entries: ManualEntry[]): SourceRecord {
  const text = canonicalJson(entries);
  return {
    id: 'manual', kind: 'manual', fileName: null, sha256: sha256Hex(text), byteLength: Buffer.byteLength(text),
    label: `Manual entries (${entries.length})`, details: { entries: entries.length },
  };
}

/**
 * Make a manual entry against `world`: pins the world's save and records the value the save
 * currently shows, so a later save that changes it is flagged as a conflict.
 */
export function makeManualEntry(world: WorldState, nodeId: string, field: ManualField, value: string | Position, note: string | null = null): ManualEntry {
  const node = world.nodes.find((n) => n.id === nodeId);
  const observed: FieldValue = node?.provenance[field].stack.find((s) => s.layer === 'observed')?.value ?? null;
  const [entry] = parseManualEntries([{ nodeId, field, value, pinnedSave: world.provenance.snapshot.saveSha256, observedAtPin: observed, note }]);
  return entry!;
}
