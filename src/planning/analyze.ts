/**
 * The Checker's core (no LP): parse both documents, resolve one phase (its goals, pins and
 * exclusions), work out which sites may work each node, resolve corridor hardware and circuits,
 * and collect findings. `checkPlan`, `describeNetwork` and `compilePlan` all start here, so the
 * three always agree.
 *
 * Pure: no Node APIs, safe for the renderer.
 */
import type { EvidenceTier, WorldNode } from '../world/types';
import type { PlanningProblem } from '../solver/types';
import { safeParseCharter, safeParseNetwork, type Charter, type Corridor, type Goal, type GoalCell, type Network, type Pin, type Site } from './schema';
import { corridorHardware, corridorLengthM, elevationFlag, horizontalDistanceM, type CorridorHardware } from './geometry';
import type { CheckInput, Finding, FindingCode, FindingSeverity, RefKind } from './types';

export interface ResolvedCorridor {
  doc: Corridor;
  hardware: CorridorHardware;
  lengthM: number | null;
  excluded: boolean;
}

export interface ResolvedCircuit {
  id: string;
  name: string;
  sites: string[];
  externalMW: number;
  /** Generators that may feed it, after dropping locked ones and adding generator pins. */
  generators: { site: string; generator: string; fuel: string | null; minCount: number; maxCount: number | null }[];
}

export interface Analysis {
  charter: Charter | null;
  network: Network | null;
  phase: { id: string; name: string; index: number; count: number } | null;
  /** This phase's goal cells. */
  goals: { goal: Goal; cell: GoalCell }[];
  pins: Pin[];
  excluded: { nodes: Set<string>; recipes: Set<string>; sites: Set<string>; corridors: Set<string> };
  /** Sites in this phase (not excluded), by id. */
  sites: Map<string, Site>;
  allSites: Map<string, Site>;
  corridors: ResolvedCorridor[];
  circuits: ResolvedCircuit[];
  /** Node id -> candidate sites (sorted), for extractable world nodes with at least one. */
  candidates: Map<string, string[]>;
  worldNodes: Map<string, WorldNode>;
  /** Recipe id -> sites it may not run at (recipe pins). */
  deniedAt: Map<string, Set<string>>;
  findings: Finding[];
  provisional: string[];
}

/** Every `bad` finding stops compilation except a budget above its hardware cap (the cap still applies). */
export function isBlocking(f: Finding): boolean {
  return f.severity === 'bad' && f.code !== 'corridor-over-cap';
}

const EXTRACTABLE = new Set(['resource-node', 'well-satellite']);

export function analyze(input: CheckInput): Analysis {
  const findings: Finding[] = [];
  const provisional: string[] = [];
  const add = (code: FindingCode, severity: FindingSeverity, message: string, refs: { kind: RefKind; id: string }[] = [], tier: EvidenceTier = 'INF') => {
    findings.push({ code, severity, message, refs, tier });
  };
  const problem: PlanningProblem | null = input.problem ?? null;
  const empty: Analysis = {
    charter: null, network: null, phase: null, goals: [], pins: [],
    excluded: { nodes: new Set(), recipes: new Set(), sites: new Set(), corridors: new Set() },
    sites: new Map(), allSites: new Map(), corridors: [], circuits: [], candidates: new Map(), worldNodes: new Map(), deniedAt: new Map(),
    findings, provisional,
  };

  const pc = safeParseCharter(input.charter);
  const pn = safeParseNetwork(input.network);
  if (!pc.ok) for (const i of pc.error.issues) add('doc-invalid', 'bad', `Charter ${i.path || '(root)'}: ${i.message}.`);
  if (!pn.ok) for (const i of pn.error.issues) add('doc-invalid', 'bad', `Network ${i.path || '(root)'}: ${i.message}.`);
  if (!pc.ok || !pn.ok) return empty;
  const charter = pc.value;
  const network = pn.value;

  const dupes = (ids: string[], kind: RefKind, what: string) => {
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) add('duplicate-id', 'bad', `Two ${what} share the id ${id}.`, [{ kind, id }]);
      seen.add(id);
    }
  };
  dupes(charter.phases.map((p) => p.id), 'phase', 'phases');
  dupes(charter.goals.map((g) => g.id), 'goal', 'goals');
  dupes(charter.pins.map((p) => p.id), 'pin', 'pins');
  dupes(charter.exclusions.map((e) => e.id), 'exclusion', 'exclusions');
  dupes(network.sites.map((s) => s.id), 'site', 'sites');
  dupes(network.corridors.map((c) => c.id), 'corridor', 'corridors');
  dupes(network.circuits.map((c) => c.id), 'circuit', 'circuits');

  // ---- Phase
  const phaseIds = new Set(charter.phases.map((p) => p.id));
  const wanted = input.phase ?? charter.activePhase ?? charter.phases[0]?.id;
  const index = charter.phases.findIndex((p) => p.id === wanted);
  if (index < 0) {
    add('phase-unknown', 'bad', wanted === undefined ? 'The charter has no phases.' : `The charter has no phase ${wanted}.`, wanted ? [{ kind: 'phase', id: wanted }] : []);
    return { ...empty, charter, network };
  }
  const ph = charter.phases[index]!;
  const phase = { id: ph.id, name: ph.name || ph.id, index, count: charter.phases.length };
  const inPhase = (scope: string | null) => scope === null || scope === phase.id;
  for (const p of charter.pins) if (p.phase !== null && !phaseIds.has(p.phase)) add('phase-unknown', 'warn', `Pin ${p.id} is scoped to phase ${p.phase}, which the charter does not have.`, [{ kind: 'pin', id: p.id }]);
  for (const e of charter.exclusions) if (e.phase !== null && !phaseIds.has(e.phase)) add('phase-unknown', 'warn', `Exclusion ${e.id} is scoped to phase ${e.phase}, which the charter does not have.`, [{ kind: 'exclusion', id: e.id }]);
  for (const g of charter.goals) for (const k of Object.keys(g.cells)) if (!phaseIds.has(k)) add('phase-unknown', 'warn', `Goal ${g.id} has a cell for phase ${k}, which the charter does not have.`, [{ kind: 'goal', id: g.id }]);

  const pins = charter.pins.filter((p) => inPhase(p.phase));
  const exclusions = charter.exclusions.filter((e) => inPhase(e.phase));
  const excluded = { nodes: new Set<string>(), recipes: new Set<string>(), sites: new Set<string>(), corridors: new Set<string>() };
  for (const e of exclusions) ({ node: excluded.nodes, recipe: excluded.recipes, site: excluded.sites, corridor: excluded.corridors })[e.kind].add(e.target);

  // ---- Sites
  const allSites = new Map(network.sites.map((s) => [s.id, s]));
  const sites = new Map([...allSites].filter(([id]) => !excluded.sites.has(id)));
  for (const e of exclusions) {
    if (e.kind === 'site' && !allSites.has(e.target)) add('unknown-ref', 'warn', `Exclusion ${e.id} names site ${e.target}, which the network does not have.`, [{ kind: 'exclusion', id: e.id }]);
    if (e.kind === 'corridor' && !network.corridors.some((c) => c.id === e.target)) add('unknown-ref', 'warn', `Exclusion ${e.id} names corridor ${e.target}, which the network does not have.`, [{ kind: 'exclusion', id: e.id }]);
  }
  const siteRef = (id: string, what: string, refs: { kind: RefKind; id: string }[]) => {
    if (!allSites.has(id)) { add('unknown-ref', 'bad', `${what} names site ${id}, which the network does not have.`, [...refs, { kind: 'site', id }]); return false; }
    if (excluded.sites.has(id)) { add('unknown-ref', 'bad', `${what} names site ${id}, which is excluded in phase ${phase.name}.`, [...refs, { kind: 'site', id }, { kind: 'phase', id: phase.id }]); return false; }
    return true;
  };

  // ---- Corridors
  const corridors: ResolvedCorridor[] = [];
  for (const c of network.corridors) {
    const refs = [{ kind: 'corridor' as const, id: c.id }];
    const known = allSites.has(c.from) && allSites.has(c.to);
    if (!known) add('unknown-ref', 'bad', `Corridor ${c.name || c.id} names site ${allSites.has(c.from) ? c.to : c.from}, which the network does not have.`, refs);
    else if (c.from === c.to) add('corridor-self', 'bad', `Corridor ${c.name || c.id} starts and ends at the same site.`, refs);
    const hardware = corridorHardware(c, problem);
    const lengthM = corridorLengthM(c, allSites);
    const isExcluded = excluded.corridors.has(c.id) || excluded.sites.has(c.from) || excluded.sites.has(c.to);
    corridors.push({ doc: c, hardware, lengthM, excluded: isExcluded });
    if (isExcluded) continue;
    if (problem) {
      if (hardware.locked) add('corridor-transport-locked', 'warn', `Corridor ${c.name || c.id} uses ${c.transport}, which this save has not unlocked; its hardware cap is N/A.`, refs, 'N/A');
      else if (!hardware.transport) add('corridor-no-transport', 'warn', `No ${c.medium === 'belt' ? 'conveyor belt' : 'pipeline'} is unlocked in this save, so corridor ${c.name || c.id} has no hardware cap.`, refs, 'N/A');
      if (hardware.capPerMin !== null && c.budgetPerMin !== null && c.budgetPerMin > hardware.capPerMin + 1e-9) {
        add('corridor-over-cap', 'bad', `Corridor ${c.name || c.id}: budget ${round(c.budgetPerMin)}/min is above its hardware cap of ${round(hardware.capPerMin)}/min (${c.lines} × ${round(hardware.transport!.ratePerMin)}/min).`, refs, 'DER');
      }
      for (const item of c.items ?? []) {
        const it = problem.items[item];
        if (!it) add('unknown-item', 'warn', `Corridor ${c.name || c.id} lists item ${item}, which the Docs file does not have.`, [...refs, { kind: 'item', id: item }]);
        else if (it.fluid !== (c.medium === 'pipe')) add('corridor-medium-item', 'warn', `Corridor ${c.name || c.id} is a ${c.medium} and lists ${item}, a ${it.fluid ? 'fluid' : 'solid'}; it can't carry it.`, [...refs, { kind: 'item', id: item }]);
      }
    }
    if (known && lengthM === null) add('corridor-length-na', 'info', `Corridor ${c.name || c.id}: length N/A (an end site has no position).`, refs, 'N/A');
  }

  // ---- Nodes and claims
  const worldNodes = new Map(input.world.nodes.map((n) => [n.id, n]));
  const nodeRef = (id: string, what: string, refs: { kind: RefKind; id: string }[]) => {
    const n = worldNodes.get(id);
    if (!n) { add('unknown-node', 'warn', `${what} names node ${id}, which the world does not have; it is ignored.`, [...refs, { kind: 'node', id }]); return false; }
    if (n.kind !== null && !EXTRACTABLE.has(n.kind)) { add('unknown-node', 'warn', `${what} names ${id}, a ${n.kind}, which has no extractor slot; it is ignored.`, [...refs, { kind: 'node', id }]); return false; }
    return true;
  };
  for (const e of exclusions) if (e.kind === 'node') nodeRef(e.target, `Exclusion ${e.id}`, [{ kind: 'exclusion', id: e.id }]);
  const candidateSets = new Map<string, Set<string>>();
  const claim = (node: string, site: string) => {
    const s = candidateSets.get(node) ?? new Set<string>();
    s.add(site);
    candidateSets.set(node, s);
  };
  for (const c of network.claims) {
    if (!allSites.has(c.site)) { add('unknown-ref', 'bad', `A claim on node ${c.node} names site ${c.site}, which the network does not have.`, [{ kind: 'node', id: c.node }, { kind: 'site', id: c.site }]); continue; }
    if (!nodeRef(c.node, `A claim by site ${c.site}`, [{ kind: 'site', id: c.site }])) continue;
    if (sites.has(c.site)) claim(c.node, c.site);
  }
  for (const s of sites.values()) {
    if (s.claimRadiusM === null || !s.position) continue;
    for (const n of input.world.nodes) {
      if (!n.position || !n.kind || !EXTRACTABLE.has(n.kind)) continue;
      if (horizontalDistanceM(s.position, n.position) <= s.claimRadiusM) claim(n.id, s.id);
    }
  }
  for (const p of pins) {
    if (p.kind !== 'claim') continue;
    const refs = [{ kind: 'pin' as const, id: p.id }];
    if (!siteRef(p.site, `Pin ${p.id}`, refs) || !nodeRef(p.node, `Pin ${p.id}`, refs)) continue;
    if (excluded.nodes.has(p.node)) { add('node-excluded-claim', 'warn', `Pin ${p.id} claims node ${p.node} for ${p.site}, but the node is excluded in phase ${phase.name}.`, [...refs, { kind: 'node', id: p.node }]); continue; }
    candidateSets.set(p.node, new Set([p.site]));
  }
  for (const id of excluded.nodes) candidateSets.delete(id);
  const candidates = new Map([...candidateSets].sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true })).map(([n, s]) => [n, [...s].sort()]));

  const naField: string[] = [];
  const naPosition: string[] = [];
  for (const [id, cs] of candidates) {
    const n = worldNodes.get(id)!;
    if (!n.resource || !n.purity) naField.push(id);
    if (cs.length > 1) add('node-contended', 'info', `Node ${id} (${n.resource ?? 'resource N/A'}) can be worked by ${cs.length} sites: ${cs.join(', ')}.`, [{ kind: 'node', id }, ...cs.map((s) => ({ kind: 'site' as const, id: s }))], 'DER');
    const ev = elevationFlag(n.position?.[2] ?? null, network.elevation, n.evidence.position);
    if (ev.flag) add('node-elevation', 'info', `Node ${id} is at ${round(ev.zM!)} m: ${ev.flag === 'underground' ? `below ${network.elevation.undergroundBelowM} m (underground)` : `above ${network.elevation.highAboveM} m (very high)`}.`, [{ kind: 'node', id }], 'DER');
    if (ev.tier === 'N/A') naPosition.push(id);
  }
  if (naField.length) add('node-field-na', 'warn', `${naField.length} claimed node(s) have no known resource or purity and are left out of the plan: ${list(naField)}.`, naField.slice(0, 20).map((id) => ({ kind: 'node', id })), 'N/A');
  if (naPosition.length) {
    add('node-elevation-na', 'info', `${naPosition.length} claimed node(s) have no position, so their elevation is N/A: ${list(naPosition)}.`, naPosition.slice(0, 20).map((id) => ({ kind: 'node', id })), 'N/A');
    provisional.push(`Elevation is N/A for ${naPosition.length} claimed node(s) (no position).`);
  }
  if (sites.size && !input.world.nodes.some((n) => n.kind && EXTRACTABLE.has(n.kind))) add('no-world-nodes', 'info', 'The world snapshot has no extractable nodes, so sites can only use water, manual inputs and corridors.', [], 'N/A');

  // ---- Goals for this phase
  const goals: { goal: Goal; cell: GoalCell }[] = [];
  for (const g of charter.goals) {
    const cell = g.cells[phase.id];
    if (!cell) continue;
    const refs = [{ kind: 'goal' as const, id: g.id }];
    if (g.site !== null && !siteRef(g.site, `Goal ${g.id}`, refs)) continue;
    if (problem && !problem.items[g.item]) { add('unknown-item', 'bad', `Goal ${g.id} asks for ${g.item}, which the Docs file does not have.`, [...refs, { kind: 'item', id: g.item }]); continue; }
    goals.push({ goal: g, cell });
  }
  const scopeKinds = new Map<string, Set<boolean>>();
  for (const { goal } of goals) scopeKinds.set(goal.item, (scopeKinds.get(goal.item) ?? new Set()).add(goal.site !== null));
  for (const [item, k] of scopeKinds) {
    if (k.size > 1) add('goal-scope-mixed', 'bad', `In phase ${phase.name}, ${item} is asked for both at a site and anywhere; one item uses one kind of scope per phase.`, [{ kind: 'item', id: item }, { kind: 'phase', id: phase.id }]);
  }
  if (!goals.some(({ cell }) => ('rate' in cell ? cell.rate > 0 : true))) {
    add('no-goals', 'bad', `Phase ${phase.name} has no entered goals. Draft allocation only runs on goals you enter.`, [{ kind: 'phase', id: phase.id }]);
  }

  // ---- Manual inputs and raw caps
  for (const m of charter.manualInputs) {
    if (sites.size || allSites.size) {
      if (m.site === null) add('unknown-ref', 'bad', `Manual input ${m.item} has no site; a network plan needs the site it arrives at.`, [{ kind: 'item', id: m.item }]);
      else siteRef(m.site, `Manual input ${m.item}`, [{ kind: 'item', id: m.item }]);
    } else if (m.site !== null) siteRef(m.site, `Manual input ${m.item}`, [{ kind: 'item', id: m.item }]);
    if (problem && !problem.items[m.item]) add('unknown-item', 'bad', `Manual input ${m.item} is not an item in the Docs file.`, [{ kind: 'item', id: m.item }]);
  }
  if (problem) for (const c of charter.rawCaps) if (!problem.items[c.item]) add('unknown-item', 'bad', `Raw cap ${c.item} is not an item in the Docs file.`, [{ kind: 'item', id: c.item }]);

  // ---- Recipe pins and exclusions
  const knownRecipe = (r: string) => !problem || problem.recipes.some((x) => x.id === r) || problem.unavailableRecipes.some((x) => x.id === r);
  for (const e of exclusions) if (e.kind === 'recipe' && !knownRecipe(e.target)) add('unknown-recipe', 'warn', `Exclusion ${e.id} names recipe ${e.target}, which the Docs file does not have.`, [{ kind: 'exclusion', id: e.id }]);
  const deniedAt = new Map<string, Set<string>>();
  for (const p of pins) {
    if (p.kind !== 'recipe') continue;
    const refs = [{ kind: 'pin' as const, id: p.id }];
    if (!knownRecipe(p.recipe)) { add('unknown-recipe', 'warn', `Pin ${p.id} names recipe ${p.recipe}, which the Docs file does not have.`, [...refs, { kind: 'recipe', id: p.recipe }]); continue; }
    const ok = p.sites.filter((s) => siteRef(s, `Pin ${p.id}`, refs));
    const deny = deniedAt.get(p.recipe) ?? new Set<string>();
    for (const s of sites.keys()) if (!ok.includes(s)) deny.add(s);
    deniedAt.set(p.recipe, deny);
  }
  for (const s of network.sites) {
    for (const r of s.allowedRecipes ?? []) if (!knownRecipe(r)) add('unknown-recipe', 'warn', `Site ${s.name || s.id} allows recipe ${r}, which the Docs file does not have.`, [{ kind: 'site', id: s.id }, { kind: 'recipe', id: r }]);
  }

  // ---- Circuits
  const gens = new Map((problem?.generators ?? []).map((g) => [g.id, g]));
  const circuitOf = new Map<string, string>();
  const circuits: ResolvedCircuit[] = [];
  for (const c of network.circuits) {
    const refs = [{ kind: 'circuit' as const, id: c.id }];
    const cs: string[] = [];
    for (const s of c.sites) {
      if (!allSites.has(s)) { add('unknown-ref', 'bad', `Circuit ${c.name || c.id} names site ${s}, which the network does not have.`, [...refs, { kind: 'site', id: s }]); continue; }
      if (circuitOf.has(s)) { add('circuit-site-shared', 'bad', `Site ${s} is on two circuits: ${circuitOf.get(s)} and ${c.id}.`, [...refs, { kind: 'site', id: s }]); continue; }
      circuitOf.set(s, c.id);
      if (sites.has(s)) cs.push(s);
    }
    const generators: ResolvedCircuit['generators'] = [];
    for (const g of c.generators) {
      if (!allSites.has(g.site)) { add('unknown-ref', 'bad', `Circuit ${c.name || c.id} has a generator at site ${g.site}, which the network does not have.`, [...refs, { kind: 'site', id: g.site }]); continue; }
      if (!sites.has(g.site)) continue;
      if (problem) {
        const gen = gens.get(g.generator);
        if (!gen) { add('circuit-generator-locked', 'warn', `Circuit ${c.name || c.id}: ${g.generator} is not an unlocked fuel generator in this save; it is left out.`, [...refs, { kind: 'generator', id: g.generator }]); continue; }
        if (g.fuel !== null && !gen.fuels.some((f) => f.item === g.fuel)) { add('circuit-fuel-unknown', 'warn', `Circuit ${c.name || c.id}: ${g.generator} does not burn ${g.fuel}; it is left out.`, [...refs, { kind: 'generator', id: g.generator }, { kind: 'item', id: g.fuel }]); continue; }
      }
      generators.push({ site: g.site, generator: g.generator, fuel: g.fuel, minCount: 0, maxCount: g.maxCount });
    }
    circuits.push({ id: c.id, name: c.name || c.id, sites: cs.sort(), externalMW: c.externalMW, generators });
  }
  for (const p of pins) {
    if (p.kind !== 'generator') continue;
    const refs = [{ kind: 'pin' as const, id: p.id }];
    if (!siteRef(p.site, `Pin ${p.id}`, refs)) continue;
    const circuit = circuits.find((c) => c.sites.includes(p.site)) ?? circuits.find((c) => c.generators.some((g) => g.site === p.site));
    if (!circuit) { add('unknown-ref', 'bad', `Pin ${p.id} places generators at ${p.site}, which is on no circuit.`, [...refs, { kind: 'site', id: p.site }]); continue; }
    if (problem) {
      const gen = gens.get(p.generator);
      if (!gen) { add('circuit-generator-locked', 'warn', `Pin ${p.id}: ${p.generator} is not an unlocked fuel generator in this save; the pin is left out.`, [...refs, { kind: 'generator', id: p.generator }]); continue; }
      if (!gen.fuels.some((f) => f.item === p.fuel)) { add('circuit-fuel-unknown', 'warn', `Pin ${p.id}: ${p.generator} does not burn ${p.fuel}; the pin is left out.`, [...refs, { kind: 'item', id: p.fuel }]); continue; }
    }
    const entry = circuit.generators.find((g) => g.site === p.site && g.generator === p.generator && (g.fuel === p.fuel || g.fuel === null));
    if (entry) {
      entry.minCount = Math.max(entry.minCount, p.count);
      if (entry.maxCount !== null && entry.maxCount < entry.minCount) add('circuit-no-supply', 'warn', `Pin ${p.id} places ${p.count} generators at ${p.site}, above that site's maximum of ${entry.maxCount}; the maximum still applies to their output.`, [...refs, { kind: 'circuit', id: circuit.id }]);
    } else {
      circuit.generators.push({ site: p.site, generator: p.generator, fuel: p.fuel, minCount: p.count, maxCount: null });
    }
  }
  for (const c of circuits) {
    if (c.sites.length && !c.generators.length && c.externalMW <= 0) {
      add('circuit-no-supply', 'warn', `Circuit ${c.name} has no generators and no external supply, so buildings at ${c.sites.join(', ')} have no power in this plan.`, [{ kind: 'circuit', id: c.id }], 'INF');
    }
  }

  if (!problem) add('no-problem', 'warn', 'No Docs file and save are loaded for this check: items, recipes, unlocked tiers and generators are N/A.', [], 'N/A');

  return { charter, network, phase, goals, pins, excluded, sites, allSites, corridors, circuits, candidates, worldNodes, deniedAt, findings, provisional };
}

function round(v: number): string {
  return Number(v.toFixed(2)).toLocaleString('en-US', { maximumFractionDigits: 2 });
}

function list(ids: string[]): string {
  return ids.length > 5 ? `${ids.slice(0, 5).join(', ')} and ${ids.length - 5} more` : ids.join(', ');
}
