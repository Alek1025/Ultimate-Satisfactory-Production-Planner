/**
 * Pure geometry and hardware facts for the network: elevation flags, corridor lengths, hardware
 * caps and tier detents. No Node APIs; safe for the renderer.
 *
 * Coordinates are raw save coordinates in cm (X east, Y south, Z up); every distance this module
 * returns is in metres.
 */
import type { EvidenceTier } from '../world/types';
import type { PlanningProblem } from '../solver/types';
import type { Corridor, Network, Site } from './schema';
import type { ElevationFlag } from './types';

const CM_PER_M = 100;

/**
 * Elevation flag from a node's own Z (owner decision 3: no terrain sampling). The flag is DER
 * from the position; with no position it is N/A.
 */
export function elevationFlag(
  zCm: number | null | undefined, thresholds: Network['elevation'], positionTier: EvidenceTier = 'OBS',
): { flag: ElevationFlag | null; zM: number | null; tier: EvidenceTier } {
  if (zCm === null || zCm === undefined || !Number.isFinite(zCm) || positionTier === 'N/A') return { flag: null, zM: null, tier: 'N/A' };
  const zM = zCm / CM_PER_M;
  const flag = zM < thresholds.undergroundBelowM ? 'underground' : zM > thresholds.highAboveM ? 'high' : null;
  return { flag, zM, tier: 'DER' };
}

/** Horizontal distance in metres between two save positions (cm). */
export function horizontalDistanceM(a: readonly number[], b: readonly number[]): number {
  return Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!) / CM_PER_M;
}

/** Route length in metres through the corridor's waypoints; null (N/A) when an end site has no position. */
export function corridorLengthM(corridor: Pick<Corridor, 'from' | 'to' | 'waypoints'>, sites: Map<string, Pick<Site, 'position'>>): number | null {
  const a = sites.get(corridor.from)?.position;
  const b = sites.get(corridor.to)?.position;
  if (!a || !b) return null;
  const pts: (readonly number[])[] = [a, ...corridor.waypoints, b];
  let d = 0;
  for (let i = 1; i < pts.length; i++) d += horizontalDistanceM(pts[i - 1]!, pts[i]!);
  return d;
}

export interface CorridorHardware {
  transport: { id: string; ratePerMin: number } | null;
  /** The corridor names a tier the save has not unlocked (its rate is then unknown). */
  locked: boolean;
  capPerMin: number | null;
  detents: { transport: string; lines: number; ratePerMin: number }[];
}

/**
 * Hardware tier, cap (tier rate × lines) and budget detents (k lines of each unlocked tier of the
 * corridor's medium, k = 1..lines, ascending, one per distinct rate). Needs the problem's unlocked
 * tiers; without it everything is unknown.
 */
export function corridorHardware(corridor: Pick<Corridor, 'medium' | 'transport' | 'lines'>, problem: Pick<PlanningProblem, 'transport' | 'transportTiers'> | null | undefined): CorridorHardware {
  if (!problem) return { transport: null, locked: false, capPerMin: null, detents: [] };
  const tiers = (problem.transportTiers ?? [problem.transport.belt && { ...problem.transport.belt, kind: 'belt' as const }, problem.transport.pipe && { ...problem.transport.pipe, kind: 'pipe' as const }]
    .filter((t): t is { id: string; ratePerMin: number; kind: 'belt' | 'pipe' } => !!t))
    .filter((t) => t.kind === corridor.medium)
    .sort((a, b) => a.ratePerMin - b.ratePerMin);
  let transport: { id: string; ratePerMin: number } | null;
  let locked = false;
  if (corridor.transport !== null) {
    const t = tiers.find((x) => x.id === corridor.transport);
    transport = t ? { id: t.id, ratePerMin: t.ratePerMin } : null;
    locked = !t;
  } else {
    const t = tiers.at(-1);
    transport = t ? { id: t.id, ratePerMin: t.ratePerMin } : null;
  }
  const detents: CorridorHardware['detents'] = [];
  for (const t of tiers) {
    for (let k = 1; k <= corridor.lines; k++) {
      const ratePerMin = t.ratePerMin * k;
      if (detents.some((d) => Math.abs(d.ratePerMin - ratePerMin) < 1e-9)) continue;
      detents.push({ transport: t.id, lines: k, ratePerMin });
    }
  }
  detents.sort((a, b) => a.ratePerMin - b.ratePerMin || a.lines - b.lines);
  return { transport, locked, capPerMin: transport ? transport.ratePerMin * corridor.lines : null, detents };
}
