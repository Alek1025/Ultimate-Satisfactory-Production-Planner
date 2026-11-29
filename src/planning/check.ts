/**
 * Check plan (Checker.check): caps, claims, circuits and elevation flags, with no LP. And the
 * Atlas overlay data for one phase. Pure; safe for the renderer.
 */
import { analyze } from './analyze';
import { elevationFlag } from './geometry';
import type { CheckInput, CircuitView, CorridorView, Finding, NetworkView, NodeView } from './types';

const SEVERITY = { bad: 0, warn: 1, info: 2 } as const;

/** Findings for one phase, most severe first. Never throws on bad documents: they become findings. */
export function checkPlan(input: CheckInput): Finding[] {
  return sortFindings(analyze(input).findings);
}

export function sortFindings(findings: Finding[]): Finding[] {
  return findings.map((f, i) => ({ f, i })).sort((a, b) => SEVERITY[a.f.severity] - SEVERITY[b.f.severity] || a.i - b.i).map(({ f }) => f);
}

/** Everything the Atlas draws for the network in one phase: corridors, circuits, contended and flagged nodes. */
export function describeNetwork(input: CheckInput): NetworkView {
  const a = analyze(input);
  if (!a.network) return { phase: null, sites: [], corridors: [], circuits: [], nodes: [], findings: sortFindings(a.findings) };
  const net = a.network;
  const circuitOf = new Map<string, string>();
  for (const c of a.circuits) for (const s of c.sites) circuitOf.set(s, c.id);

  const corridors: CorridorView[] = a.corridors.map(({ doc: c, hardware: h, lengthM, excluded }) => ({
    id: c.id, from: c.from, to: c.to, medium: c.medium,
    lengthM, lengthTier: lengthM === null ? 'N/A' : 'DER',
    transport: h.transport, lines: c.lines, capPerMin: h.capPerMin, budgetPerMin: c.budgetPerMin,
    detents: h.detents,
    overCap: h.capPerMin !== null && c.budgetPerMin !== null && c.budgetPerMin > h.capPerMin + 1e-9,
    excluded,
  }));

  const rated = new Map((input.problem?.generators ?? []).map((g) => [g.id, g.powerMW]));
  const circuits: CircuitView[] = a.circuits.map((c) => {
    let ratedMW: number | null = 0;
    for (const g of c.generators) {
      const mw = rated.get(g.generator);
      if (g.maxCount === null || mw === undefined) { ratedMW = null; break; }
      ratedMW += g.maxCount * mw;
    }
    return {
      id: c.id, sites: c.sites,
      generators: c.generators.map((g) => ({ site: g.site, generator: g.generator, fuel: g.fuel, maxCount: g.maxCount, pinnedCount: g.minCount })),
      ratedMW: c.generators.length ? ratedMW : 0, externalMW: c.externalMW, fuelBound: c.generators.length > 0,
    };
  });

  const nodes: NodeView[] = [];
  for (const n of input.world.nodes) {
    if (n.kind !== 'resource-node' && n.kind !== 'well-satellite') continue;
    const candidates = a.candidates.get(n.id) ?? [];
    const elevation = elevationFlag(n.position?.[2] ?? null, net.elevation, n.evidence.position);
    const excluded = a.excluded.nodes.has(n.id);
    if (!candidates.length && !elevation.flag && !excluded) continue;
    nodes.push({ id: n.id, resource: n.resource, candidates, contended: candidates.length > 1, excluded, elevation });
  }

  return {
    phase: a.phase?.id ?? null,
    sites: [...a.allSites.values()].map((s) => ({
      id: s.id, name: s.name || s.id, position: s.position, excluded: a.excluded.sites.has(s.id), circuit: circuitOf.get(s.id) ?? null,
    })),
    corridors, circuits, nodes,
    findings: sortFindings(a.findings),
  };
}
