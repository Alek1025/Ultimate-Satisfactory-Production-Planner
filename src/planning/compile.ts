/**
 * Compiler.compile (architecture.md, Key interfaces): charter + network + world + problem ->
 * the solver's spec and the dispatch fingerprint.
 *
 * - Draft allocation only runs on goals the player entered: a phase without one compiles to
 *   `{ok: false}` with a 'no-goals' finding, and nothing is sent to the solver.
 * - Every list in the network spec is put in canonical order, so reordering equivalent documents
 *   gives the same fingerprint.
 * - The fingerprint is taken here, at dispatch. The spec and fingerprint are deep copies, so edits
 *   made while a solve runs can't reach either.
 *
 * Uses node:crypto (via the fingerprint), so it is not part of the renderer entry point.
 */
import pkg from '../../package.json';
import { captureDispatch, type SolveInputs } from '../dispatch';
import { hashCanonical } from '../project/canonical';
import { SOLVER_VERSION } from '../solver/solve';
import type { NetworkSpec, PlanRequest, SolveOptions } from '../solver/types';
import { analyze, isBlocking, type Analysis } from './analyze';
import { sortFindings } from './check';
import type { CompileInput, CompileOutcome, CompiledPlan, Finding, PlanIndex } from './types';
import { elevationFlag } from './geometry';

/** Solver identity recorded in every fingerprint and receipt. */
export const PLANNER_SOLVER_VERSION = `${SOLVER_VERSION}/highs-${pkg.dependencies.highs}`;

/**
 * The plan's content hash for the fingerprint's `planRevision`: canonical SHA-256 of the charter,
 * network and world base. Not the revision id (which also covers parents and message), so commit
 * then reopen gives the same fingerprint.
 */
export function planContentHash(content: { charter: unknown; network: unknown; worldBase: string | null }): string {
  return hashCanonical({ type: 'ussp/plan-content@1', charter: content.charter, network: content.network, worldBase: content.worldBase });
}

const byId = <T extends { id: string }>(a: T, b: T) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const sorted = (xs: readonly string[]) => [...new Set(xs)].sort();

export function compilePlan(input: CompileInput): CompileOutcome {
  const a = analyze({ charter: input.charter, network: input.network, world: input.world, problem: input.problem, ...(input.phase !== undefined ? { phase: input.phase } : {}) });
  const findings = [...a.findings];
  const charter = a.charter;
  const network = a.network;
  if (!charter || !network || !a.phase || findings.some(isBlocking)) return { ok: false, findings: sortFindings(findings) };

  const mode: PlanIndex['mode'] = network.sites.length ? 'network' : 'aggregate';
  if (mode === 'network' && !a.sites.size) {
    findings.push({ code: 'unknown-ref', severity: 'bad', message: `Every site is excluded in phase ${a.phase.name}.`, refs: [{ kind: 'phase', id: a.phase.id }], tier: 'INF' });
    return { ok: false, findings: sortFindings(findings) };
  }

  const goals: PlanIndex['goals'] = a.goals.map(({ goal, cell }) => ({
    id: goal.id, item: goal.item, site: goal.site, kind: 'rate' in cell ? 'rate' : 'maximize', ratePerMin: 'rate' in cell ? cell.rate : null,
  }));
  const site = (s: string | null) => (s === null ? {} : { site: s });
  const request: PlanRequest = {
    targets: a.goals.flatMap(({ goal, cell }) => ('rate' in cell && cell.rate > 0 ? [{ item: goal.item, ratePerMin: cell.rate, ...site(goal.site) }] : [])),
    maximize: a.goals.flatMap(({ goal, cell }) => ('maximize' in cell ? [{ item: goal.item, ...site(goal.site) }] : [])),
    manualInputs: charter.manualInputs.map((m) => ({ item: m.item, ratePerMin: m.ratePerMin, ...site(m.site) })),
    excludedNodes: mode === 'aggregate' ? sorted([...a.excluded.nodes]) : [],
    rawCaps: charter.rawCaps.map((c) => ({ item: c.item, maxPerMin: c.maxPerMin })),
    disabledRecipes: sorted([...a.excluded.recipes]),
    objectiveOrder: [...charter.objectiveOrder],
    budgets: { ...charter.budgets },
    ...(mode === 'network' ? { network: networkSpec(a) } : {}),
  };
  const options: SolveOptions = { ...charter.options };

  const dispatchInputs: SolveInputs = {
    docsModel: input.context.docsModel,
    catalog: input.context.catalog,
    worldSnapshot: input.context.worldSnapshot,
    planRevision: input.context.planRevision,
    constants: input.context.constants,
    solverVersion: PLANNER_SOLVER_VERSION,
    request,
    options,
  };
  const captured = captureDispatch(dispatchInputs);
  const dispatch: SolveInputs = structuredClone({ ...dispatchInputs, request: captured.request, options: captured.options });

  const provisional = [...a.provisional];
  for (const c of a.corridors) {
    if (c.excluded) continue;
    if (c.hardware.capPerMin === null) provisional.push(`Corridor ${c.doc.name || c.doc.id}: hardware cap N/A.`);
  }

  const index = planIndex(a, mode, goals);
  const plan: CompiledPlan = {
    spec: { problem: structuredClone(input.problem), request: structuredClone(captured.request), options: structuredClone(captured.options) },
    fingerprint: captured.fingerprint,
    dispatch,
    index,
    findings: sortFindings(findings),
    provisional,
  };
  return { ok: true, plan };
}

function networkSpec(a: Analysis): NetworkSpec {
  const sites = [...a.sites.values()].sort(byId).map((s) => ({
    id: s.id,
    allowedRecipes: s.allowedRecipes ? sorted(s.allowedRecipes) : null,
    deniedRecipes: sorted([...a.deniedAt].filter(([, at]) => at.has(s.id)).map(([r]) => r)),
    water: s.water,
  }));
  const nodes: NetworkSpec['nodes'] = [];
  for (const [id, candidates] of a.candidates) {
    const n = a.worldNodes.get(id)!;
    if (!n.resource || !n.purity || (n.kind !== 'resource-node' && n.kind !== 'well-satellite')) continue;
    nodes.push({ id, kind: n.kind, resource: n.resource, purity: n.purity, wellCore: n.wellCore, sites: [...candidates] });
  }
  nodes.sort(byId);
  const corridors: NetworkSpec['corridors'] = a.corridors
    .filter((c) => !c.excluded && c.doc.from !== c.doc.to && a.sites.has(c.doc.from) && a.sites.has(c.doc.to))
    .map(({ doc: c, hardware }) => ({
      id: c.id, from: c.from, to: c.to, medium: c.medium, budgetPerMin: c.budgetPerMin, capPerMin: hardware.capPerMin,
      items: c.items ? sorted(c.items) : null, bidirectional: c.bidirectional,
    }))
    .sort(byId);
  const circuits: NetworkSpec['circuits'] = a.circuits.map((c) => ({
    id: c.id, sites: [...c.sites], externalMW: c.externalMW,
    generators: [...c.generators].sort((x, y) => `${x.site}|${x.generator}|${x.fuel ?? ''}`.localeCompare(`${y.site}|${y.generator}|${y.fuel ?? ''}`)),
  })).sort(byId);
  return { sites, nodes, corridors, circuits };
}

function planIndex(a: Analysis, mode: PlanIndex['mode'], goals: PlanIndex['goals']): PlanIndex {
  const net = a.network!;
  return {
    phase: a.phase!,
    mode,
    sites: [...a.sites.values()].sort(byId).map((s) => ({ id: s.id, name: s.name || s.id })),
    corridors: a.corridors.filter((c) => !c.excluded).map(({ doc: c, hardware, lengthM }) => ({
      id: c.id, name: c.name || c.id, from: c.from, to: c.to, medium: c.medium, budgetPerMin: c.budgetPerMin, capPerMin: hardware.capPerMin, lengthM,
    })),
    circuits: a.circuits.map((c) => ({ id: c.id, name: c.name, sites: c.sites, externalMW: c.externalMW })),
    nodes: [...a.candidates].flatMap(([id, candidates]) => {
      const n = a.worldNodes.get(id)!;
      if (!n.resource || !n.purity) return [];
      return [{
        id, resource: n.resource, purity: n.purity, candidates,
        elevation: elevationFlag(n.position?.[2] ?? null, net.elevation, n.evidence.position).flag,
        positionTier: n.evidence.position, resourceTier: n.evidence.resource, purityTier: n.evidence.purity,
      }];
    }),
    goals,
  };
}

export type { Finding };
