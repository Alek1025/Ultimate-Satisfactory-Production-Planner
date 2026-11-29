/** Hand-made worlds and problems for the planning tests (numbers checkable by hand). */
import type { NodePurity } from '../../src/gamedata/types';
import type { PlanningProblem } from '../../src/solver/types';
import { WORLD_SCHEMA_VERSION, NODE_FIELDS, type EvidenceTier, type FieldProvenance, type Position, type WorldNode, type WorldState } from '../../src/world/types';
import type { FingerprintContext } from '../../src/planning';
import { toyProblem } from '../solver/helpers';

export interface ToyNode {
  id: string;
  kind?: 'resource-node' | 'well-satellite' | 'well-core';
  resource: string | null;
  purity: NodePurity | null;
  /** Metres (converted to cm). Null: no position (N/A). */
  at?: [number, number, number] | null;
  wellCore?: string | null;
}

const prov = (tier: EvidenceTier): FieldProvenance => ({ layer: tier === 'N/A' ? null : 'observed', sourceId: null, tier, note: null, stack: [], conflict: null });

export function toyWorld(nodes: ToyNode[]): WorldState {
  const world: WorldNode[] = nodes.map((n) => {
    const position: Position | null = n.at === null ? null : n.at ? [n.at[0] * 100, n.at[1] * 100, n.at[2] * 100] : [0, 0, 0];
    const evidence = Object.fromEntries(NODE_FIELDS.map((f) => [f, 'OBS'])) as WorldNode['evidence'];
    evidence.position = position ? 'OBS' : 'N/A';
    evidence.resource = n.resource ? 'INF' : 'N/A';
    evidence.purity = n.purity ? 'INF' : 'N/A';
    return {
      id: n.id, kind: n.kind ?? 'resource-node', position, resource: n.resource, purity: n.purity, wellCore: n.wellCore ?? null,
      extractor: null, inSave: true, evidence,
      provenance: Object.fromEntries(NODE_FIELDS.map((f) => [f, prov(evidence[f])])) as WorldNode['provenance'],
    };
  });
  return {
    schemaVersion: WORLD_SCHEMA_VERSION, id: 'toy-world', nodes: world,
    evidence: { byField: {} as WorldState['evidence']['byField'], totals: { OBS: 0, DER: 0, INF: 0, 'N/A': 0 } },
    provenance: { sources: [], layers: [], snapshot: { saveSha256: null, docsSha256: null, docsContentHash: null, catalogSha256: null } },
    warnings: [], assumptions: [], conflicts: [], resources: [], resourceCounts: [], bounds: null, save: null, unknownClasses: [], manual: [],
    snapshotInput: { sourceKind: 'manual', saveHash: null, docsHash: null, catalogHash: null, observations: null },
  };
}

/**
 * The solver's toy problem plus Coal (raw, two normal nodes c1/c2) and a Burner generator
 * (30 MW, 6 Coal/min). Belt 120/min, pipe 300 m³/min; tiers Belt1 60, Belt 120, Pipe 300.
 */
export function planningProblem(over: Partial<PlanningProblem> = {}): PlanningProblem {
  const base = toyProblem();
  return toyProblem({
    items: { ...base.items, Coal: { id: 'Coal', form: 'solid', fluid: false, isRaw: true } },
    nodeGroups: [...base.nodeGroups, { id: 'Coal:normal', resource: 'Coal', purity: 'normal', nodeIds: ['c1', 'c2'] }],
    mapAvailability: { ...base.mapAvailability, Coal: 120 },
    transportTiers: [
      { id: 'Belt1', kind: 'belt', ratePerMin: 60 },
      { id: 'Belt', kind: 'belt', ratePerMin: 120 },
      { id: 'Pipe', kind: 'pipe', ratePerMin: 300 },
    ],
    generators: [{ id: 'Burner', powerMW: 30, fuels: [{ item: 'Coal', fuelPerMin: 6, supplemental: null, byproduct: null }] }],
    ...over,
  });
}

/** Ore nodes p1/p2 pure, n1/n2 normal; Coal c1/c2 normal. Mine near (0,0), Works near (1000,0) metres. */
export function toyWorldDefault(): WorldState {
  return toyWorld([
    { id: 'p1', resource: 'Ore', purity: 'pure', at: [10, 0, 0] },
    { id: 'p2', resource: 'Ore', purity: 'pure', at: [20, 0, -80] },
    { id: 'n1', resource: 'Ore', purity: 'normal', at: [990, 0, 0] },
    { id: 'n2', resource: 'Ore', purity: 'normal', at: [500, 0, 300] },
    { id: 'c1', resource: 'Coal', purity: 'normal', at: [0, 15, 0] },
    { id: 'c2', resource: 'Coal', purity: 'normal', at: null },
  ]);
}

export const context = (over: Partial<FingerprintContext> = {}): FingerprintContext => ({
  docsModel: 'toy', catalog: null, worldSnapshot: 'snap-1', planRevision: 'rev-1',
  constants: {
    purityMultiplier: { value: { impure: 0.5, normal: 1, pure: 2 }, note: '' },
    powerShardSlots: { value: 3, note: '' },
    defaultSloopSlots: { value: 1, note: '' },
  },
  ...over,
});

export const site = (id: string, at: [number, number] | null, extra: Record<string, unknown> = {}) => ({
  id, name: id, position: at ? [at[0] * 100, at[1] * 100, 0] : null, ...extra,
});
