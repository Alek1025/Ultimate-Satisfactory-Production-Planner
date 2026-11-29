/**
 * Checks a PlanRequest against the problem and normalizes it (merged duplicates,
 * effective budgets, complete objective order). Errors stop the solve; warnings are
 * passed through to the result.
 */
import type { NetworkSpec, ObjectiveKind, PlanningProblem, PlanRequest } from './types';
import { DEFAULT_OBJECTIVE_ORDER, NETWORK_OBJECTIVE_ORDER } from './types';

/** One requested output in one scope: a site (network plans) or anywhere (site null). */
export interface EffectiveGoal {
  /** `item` for an unscoped goal, `item@site` for a site goal. */
  key: string;
  item: string;
  site: string | null;
  /** Target rate; undefined for a maximize-only goal. */
  target?: number;
  maximize: boolean;
}

export interface EffectiveRequest {
  /** Item -> total target rate over every scope. */
  targets: Map<string, number>;
  maximize: string[];
  manual: Map<string, number>;
  excluded: Set<string>;
  caps: Map<string, number>;
  disabled: Set<string>;
  order: ObjectiveKind[];
  budgets: { somersloops: number; powerShards: number };
  /** Goals by scope: targets first, then maximize-only goals, each in request order. */
  goals: EffectiveGoal[];
  /** Network plans: site -> item -> manual supply at that site. */
  manualAt: Map<string, Map<string, number>>;
  network: NetworkSpec | null;
}

export interface Validation {
  request: EffectiveRequest;
  errors: string[];
  warnings: string[];
}

export function validateRequest(problem: PlanningProblem, req: PlanRequest, label: (id: string) => string): Validation {
  const errors: string[] = [];
  const warnings: string[] = [];
  const known = (id: string, what: string) => {
    if (!problem.items[id]) { errors.push(`${what}: unknown item ${id}.`); return false; }
    return true;
  };
  const rate = (v: number, what: string) => {
    if (!Number.isFinite(v) || v < 0) { errors.push(`${what}: rate must be a non-negative number (got ${v}).`); return false; }
    return true;
  };

  const net = req.network ?? null;
  const siteIds = new Set(net?.sites.map((s) => s.id) ?? []);
  if (net) validateNetwork(problem, net, siteIds, errors, label);
  const scopeOf = (site: string | undefined, what: string): string | null | false => {
    if (site === undefined) return null;
    if (!net) { errors.push(`${what}: a site only applies in a network plan.`); return false; }
    if (!siteIds.has(site)) { errors.push(`${what}: unknown site ${site}.`); return false; }
    return site;
  };

  const targets = new Map<string, number>();
  const goals: EffectiveGoal[] = [];
  const goalAt = new Map<string, EffectiveGoal>();
  const scopes = new Map<string, Set<'any' | 'site'>>();
  const goalFor = (item: string, site: string | null) => {
    const key = site === null ? item : `${item}@${site}`;
    let g = goalAt.get(key);
    if (!g) { g = { key, item, site, maximize: false }; goalAt.set(key, g); goals.push(g); }
    const kinds = scopes.get(item) ?? new Set<'any' | 'site'>();
    kinds.add(site === null ? 'any' : 'site');
    scopes.set(item, kinds);
    return g;
  };
  for (const t of req.targets) {
    if (!known(t.item, 'Target') || !rate(t.ratePerMin, `Target ${label(t.item)}`)) continue;
    const site = scopeOf(t.site, `Target ${label(t.item)}`);
    if (site === false || t.ratePerMin <= 0) continue;
    targets.set(t.item, (targets.get(t.item) ?? 0) + t.ratePerMin);
    const g = goalFor(t.item, site);
    g.target = (g.target ?? 0) + t.ratePerMin;
  }
  const maximize: string[] = [];
  for (const m of req.maximize) {
    if (!known(m.item, 'Maximize')) continue;
    const site = scopeOf(m.site, `Maximize ${label(m.item)}`);
    if (site === false) continue;
    goalFor(m.item, site).maximize = true;
    if (!maximize.includes(m.item)) maximize.push(m.item);
  }
  for (const [item, kinds] of scopes) {
    if (kinds.size > 1) errors.push(`${label(item)} is requested both at a site and anywhere; one item uses one kind of scope in a plan.`);
  }
  goals.sort((a, b) => Number(a.target === undefined) - Number(b.target === undefined));

  const manual = new Map<string, number>();
  const manualAt = new Map<string, Map<string, number>>();
  for (const m of req.manualInputs) {
    if (!known(m.item, 'Manual input') || !rate(m.ratePerMin, `Manual input ${label(m.item)}`)) continue;
    if (problem.items[m.item]!.isRaw) {
      errors.push(`Manual input ${label(m.item)}: raw resources come from nodes, not manual inputs; raw caps and node exclusions limit them.`);
      continue;
    }
    if (net && m.site === undefined) { errors.push(`Manual input ${label(m.item)}: a network plan needs the site it arrives at.`); continue; }
    const site = scopeOf(m.site, `Manual input ${label(m.item)}`);
    if (site === false) continue;
    if (m.ratePerMin > 0) {
      manual.set(m.item, (manual.get(m.item) ?? 0) + m.ratePerMin);
      if (site !== null) {
        const at = manualAt.get(site) ?? new Map<string, number>();
        at.set(m.item, (at.get(m.item) ?? 0) + m.ratePerMin);
        manualAt.set(site, at);
      }
    }
  }
  for (const [item] of manual) {
    if (targets.has(item) || maximize.includes(item)) warnings.push(`${label(item)} is both a manual input and a requested output; the manual supply counts toward the request.`);
  }

  const knownNodes = new Set<string>();
  if (net) net.nodes.forEach((n) => knownNodes.add(n.id));
  else {
    for (const g of problem.nodeGroups) g.nodeIds.forEach((n) => knownNodes.add(n));
    for (const w of problem.wellGroups) w.satellites.forEach((s) => knownNodes.add(s.id));
  }
  const excluded = new Set<string>();
  const unknownNodes = req.excludedNodes.filter((n) => !knownNodes.has(n));
  if (unknownNodes.length) warnings.push(`Ignored ${unknownNodes.length} excluded node id(s) that are not extractable nodes in this ${net ? 'network' : 'save'} (e.g. ${unknownNodes.slice(0, 3).join(', ')}).`);
  req.excludedNodes.filter((n) => knownNodes.has(n)).forEach((n) => excluded.add(n));

  const caps = new Map<string, number>();
  for (const c of req.rawCaps) {
    if (!known(c.item, 'Raw cap') || !rate(c.maxPerMin, `Raw cap ${label(c.item)}`)) continue;
    if (!problem.items[c.item]!.isRaw) { errors.push(`Raw cap ${label(c.item)}: not a raw resource.`); continue; }
    caps.set(c.item, Math.min(caps.get(c.item) ?? Number.POSITIVE_INFINITY, c.maxPerMin));
  }

  const disabled = new Set(req.disabledRecipes);

  // Objective order: known kinds once each, missing ones appended in default order. Corridor
  // load ('transport') only exists in a network plan and is dropped from an aggregate one.
  const defaults = net ? NETWORK_OBJECTIVE_ORDER : DEFAULT_OBJECTIVE_ORDER;
  const order: ObjectiveKind[] = [];
  for (const k of req.objectiveOrder) {
    if (!defaults.includes(k)) {
      if (!NETWORK_OBJECTIVE_ORDER.includes(k)) warnings.push(`Unknown objective "${k}" ignored.`);
      continue;
    }
    if (!order.includes(k)) order.push(k);
  }
  for (const k of defaults) if (!order.includes(k)) order.push(k);
  const firstRequest = Math.min(order.indexOf('targets'), order.indexOf('maximize'));
  if ((targets.size || maximize.length) && firstRequest > 0) {
    warnings.push(`Objective "${order[0]}" is ranked above meeting your requests, so the plan may deliver less than asked in exchange for it.`);
  }

  // Budgets
  const budgets = { somersloops: Math.max(0, Math.floor(req.budgets.somersloops || 0)), powerShards: Math.max(0, Math.floor(req.budgets.powerShards || 0)) };
  const h = problem.holdings;
  if (budgets.somersloops > 0 && !problem.productionBoost.unlocked) {
    warnings.push(`Somersloop budget ${budgets.somersloops} ignored: production boosting is not researched in this save yet.`);
    budgets.somersloops = 0;
  } else if (budgets.somersloops > h.somersloops) {
    warnings.push(`Somersloop budget (${budgets.somersloops}) is more than this save has (${h.somersloops}).`);
  }
  if (budgets.powerShards > 0 && !problem.overclock.unlocked) {
    warnings.push(`Power Shard budget ${budgets.powerShards} ignored: overclocking is not unlocked in this save yet.`);
    budgets.powerShards = 0;
  } else if (budgets.powerShards > h.powerShards) {
    const slugs = h.slugShardEquivalent > 0 ? ` Your Power Slugs would make ${h.slugShardEquivalent} more.` : '';
    warnings.push(`Power Shard budget (${budgets.powerShards}) is more than this save has (${h.powerShards}).${slugs}`);
  }

  if (!targets.size && !maximize.length) errors.push('Nothing requested: the request has no positive target rate and no item to maximize.');

  return { request: { targets, maximize, manual, excluded, caps, disabled, order, budgets, goals, manualAt, network: net }, errors, warnings };
}

function validateNetwork(problem: PlanningProblem, net: NetworkSpec, siteIds: Set<string>, errors: string[], label: (id: string) => string): void {
  const dup = (ids: string[], what: string) => {
    const seen = new Set<string>();
    for (const id of ids) { if (seen.has(id)) errors.push(`Duplicate ${what} id ${id}.`); seen.add(id); }
  };
  dup(net.sites.map((s) => s.id), 'site');
  dup(net.corridors.map((c) => c.id), 'corridor');
  dup(net.circuits.map((c) => c.id), 'circuit');
  dup(net.nodes.map((n) => n.id), 'node');
  if (!net.sites.length) errors.push('A network plan needs at least one site.');
  for (const c of net.corridors) {
    if (!siteIds.has(c.from) || !siteIds.has(c.to)) errors.push(`Corridor ${c.id}: unknown site ${!siteIds.has(c.from) ? c.from : c.to}.`);
    else if (c.from === c.to) errors.push(`Corridor ${c.id} starts and ends at site ${c.from}.`);
    for (const v of [c.budgetPerMin, c.capPerMin]) if (v !== null && !(Number.isFinite(v) && v >= 0)) errors.push(`Corridor ${c.id}: limits must be non-negative numbers.`);
    for (const i of c.items ?? []) if (!problem.items[i]) errors.push(`Corridor ${c.id}: unknown item ${i}.`);
  }
  for (const n of net.nodes) {
    if (!problem.items[n.resource]) errors.push(`Node ${n.id}: unknown resource ${n.resource}.`);
    for (const s of n.sites) if (!siteIds.has(s)) errors.push(`Node ${n.id}: unknown site ${s}.`);
  }
  const gens = new Map((problem.generators ?? []).map((g) => [g.id, g]));
  const circuitOf = new Map<string, string>();
  for (const c of net.circuits) {
    if (!(Number.isFinite(c.externalMW) && c.externalMW >= 0)) errors.push(`Circuit ${c.id}: external power must be a non-negative number.`);
    for (const s of c.sites) {
      if (!siteIds.has(s)) errors.push(`Circuit ${c.id}: unknown site ${s}.`);
      else if (circuitOf.has(s)) errors.push(`Site ${s} is on two circuits (${circuitOf.get(s)} and ${c.id}).`);
      else circuitOf.set(s, c.id);
    }
    for (const g of c.generators) {
      if (!siteIds.has(g.site)) { errors.push(`Circuit ${c.id}: unknown generator site ${g.site}.`); continue; }
      const gen = gens.get(g.generator);
      if (!gen) { errors.push(`Circuit ${c.id}: ${label(g.generator)} is not an unlocked fuel generator in this save.`); continue; }
      if (g.fuel !== null && !gen.fuels.some((f) => f.item === g.fuel)) errors.push(`Circuit ${c.id}: ${label(g.generator)} does not burn ${label(g.fuel)}.`);
      if (g.maxCount !== null && g.minCount > g.maxCount) errors.push(`Circuit ${c.id}: ${label(g.generator)} at ${g.site} has a pinned count above its maximum.`);
    }
  }
}
