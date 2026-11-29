/**
 * Charter and network documents (M2). Both are stored as opaque JSON objects in a plan revision
 * (`plan_revisions.charter_blob` / `network_blob`) and edited through journal ops, so everything
 * here is plain JSON and every field has a default: `{}` parses to the empty document.
 *
 * - The **charter** holds what the player wants: phases, goals per phase (blank cells are
 *   unconstrained), phase-scoped pins and exclusions, budgets, raw caps and the objective order.
 * - The **network** holds the map-scale layout the player drew: black-box sites, corridors with a
 *   throughput budget and a hardware tier, node claims, power circuits and the elevation flag
 *   thresholds.
 *
 * Nothing here is game-derived. Item, recipe, building and node ids are ClassNames / map instance
 * names the player picked from their own Docs file and save.
 */
import { z } from 'zod';

export const CHARTER_VERSION = 1;
export const NETWORK_VERSION = 1;

/** Ids may not contain `|` or `@`: the solver uses them to key sites and goal scopes. */
const id = z.string().min(1).max(200).regex(/^[^|@]+$/, 'ids may not contain "|" or "@"');
const name = z.string().max(200);
const rate = z.number().finite().nonnegative();
const count = z.number().int().nonnegative();
const phaseScope = id.nullable().default(null);
const note = z.string().max(2000).nullable().default(null);

/** Every objective level the planner knows, in the default order. */
export const PLAN_OBJECTIVES = ['targets', 'maximize', 'scarcity', 'transport', 'power', 'buildings'] as const;
export type PlanObjective = (typeof PLAN_OBJECTIVES)[number];

// ---------------------------------------------------------------------------
// Charter

export const Phase = z.strictObject({ id, name: name.default('') });

/** One cell of the goals × phases matrix. A missing cell is unconstrained. */
export const GoalCell = z.union([
  z.strictObject({ rate }),
  z.strictObject({ maximize: z.literal(true) }),
]);

export const Goal = z.strictObject({
  id,
  item: id,
  /** Deliver at this site; null delivers anywhere in the network (or in the aggregate plan). */
  site: id.nullable().default(null),
  /** Phase id -> cell. */
  cells: z.record(id, GoalCell).default({}),
  note,
});

export const Pin = z.discriminatedUnion('kind', [
  /** This node may only be worked by this site (removes it from every other site). */
  z.strictObject({ id, kind: z.literal('claim'), phase: phaseScope, node: id, site: id, note }),
  /** At least `count` of this generator burning `fuel` at this site. */
  z.strictObject({ id, kind: z.literal('generator'), phase: phaseScope, site: id, generator: id, fuel: id, count: count, note }),
  /** This recipe may only run at these sites. */
  z.strictObject({ id, kind: z.literal('recipe'), phase: phaseScope, recipe: id, sites: z.array(id).min(1), note }),
]);

export const Exclusion = z.strictObject({
  id,
  phase: phaseScope,
  kind: z.enum(['node', 'recipe', 'site', 'corridor']),
  target: id,
  note,
});

export const Charter = z.strictObject({
  version: z.literal(CHARTER_VERSION).default(CHARTER_VERSION),
  phases: z.array(Phase).default([{ id: 'p1', name: 'Phase 1' }]),
  /** The phase Draft allocation solves; null means the first phase. */
  activePhase: id.nullable().default(null),
  goals: z.array(Goal).default([]),
  pins: z.array(Pin).default([]),
  exclusions: z.array(Exclusion).default([]),
  objectiveOrder: z.array(z.enum(PLAN_OBJECTIVES)).default([...PLAN_OBJECTIVES]),
  budgets: z.strictObject({ somersloops: count.default(0), powerShards: count.default(0) }).prefault({}),
  rawCaps: z.array(z.strictObject({ item: id, maxPerMin: rate })).default([]),
  /** Free supplies the player already has ("120 Iron Plate/min arrives at Basin D4"). */
  manualInputs: z.array(z.strictObject({ item: id, site: id.nullable().default(null), ratePerMin: rate })).default([]),
  options: z.strictObject({
    integerPass: z.enum(['on', 'off', 'auto']).default('auto'),
    integerTimeLimitSec: z.number().positive().max(600).default(5),
    mipRelGap: rate.max(1).default(1e-4),
  }).prefault({}),
});

export type Phase = z.infer<typeof Phase>;
export type GoalCell = z.infer<typeof GoalCell>;
export type Goal = z.infer<typeof Goal>;
export type Pin = z.infer<typeof Pin>;
export type Exclusion = z.infer<typeof Exclusion>;
export type Charter = z.infer<typeof Charter>;

// ---------------------------------------------------------------------------
// Network

/** World position in cm, save frame (X east, Y south, Z up). */
const position = z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]);
const point2 = z.tuple([z.number().finite(), z.number().finite()]);

export const Site = z.strictObject({
  id,
  name: name.default(''),
  /** Null when the player has not placed it; corridor lengths to it are then N/A. */
  position: position.nullable().default(null),
  /** Nodes within this distance (metres, horizontal) are candidates for this site. Null: claims only. */
  claimRadiusM: z.number().finite().positive().nullable().default(null),
  /** Recipes the site may run; null allows every recipe the save has unlocked. */
  allowedRecipes: z.array(id).nullable().default(null),
  /** Water Extractors may be placed here. */
  water: z.boolean().default(true),
  note,
});

export const Corridor = z.strictObject({
  id,
  name: name.default(''),
  from: id,
  to: id,
  medium: z.enum(['belt', 'pipe']),
  /** Belt or pipe ClassName (the hardware tier); null uses the fastest one the save has unlocked. */
  transport: id.nullable().default(null),
  /** Parallel belts or pipes. */
  lines: z.number().int().min(1).max(64).default(1),
  /** The player's throughput budget (per minute, all items). Null: limited by the hardware cap only. */
  budgetPerMin: rate.nullable().default(null),
  /** Items this corridor may carry; null allows any item of its medium. */
  items: z.array(id).nullable().default(null),
  bidirectional: z.boolean().default(false),
  /** Route bends between the two sites, in cm (X, Y). */
  waypoints: z.array(point2).default([]),
  note,
});

export const CircuitGenerator = z.strictObject({
  site: id,
  generator: id,
  /** Fuel ClassName; null lets the solver choose among the generator's fuels. */
  fuel: id.nullable().default(null),
  /** Most generators of this kind the site can hold; null is unlimited. */
  maxCount: count.nullable().default(null),
});

export const Circuit = z.strictObject({
  id,
  name: name.default(''),
  /** Sites whose buildings draw from this circuit. */
  sites: z.array(id).default([]),
  /** Generators that may feed it. Their fuel must reach their site, so the circuit is fuel-bound. */
  generators: z.array(CircuitGenerator).default([]),
  /** Power available from outside the plan (an existing grid), MW. */
  externalMW: rate.default(0),
  note,
});

export const Network = z.strictObject({
  version: z.literal(NETWORK_VERSION).default(NETWORK_VERSION),
  sites: z.array(Site).default([]),
  corridors: z.array(Corridor).default([]),
  /** Explicit node -> site candidates (in addition to each site's claim radius). */
  claims: z.array(z.strictObject({ node: id, site: id })).default([]),
  circuits: z.array(Circuit).default([]),
  /**
   * Elevation flags come from each node's own Z (owner decision 3): a node below
   * `undergroundBelowM` is flagged underground, above `highAboveM` very high. Player-adjustable.
   */
  elevation: z.strictObject({
    undergroundBelowM: z.number().finite().default(-50),
    highAboveM: z.number().finite().default(200),
  }).prefault({}),
});

export type Site = z.infer<typeof Site>;
export type Corridor = z.infer<typeof Corridor>;
export type CircuitGenerator = z.infer<typeof CircuitGenerator>;
export type Circuit = z.infer<typeof Circuit>;
export type Network = z.infer<typeof Network>;

// ---------------------------------------------------------------------------

export class PlanDocError extends Error {
  constructor(readonly doc: 'charter' | 'network', readonly issues: { path: string; message: string }[]) {
    super(`Invalid ${doc}: ${issues.map((i) => `${i.path || '$'}: ${i.message}`).join('; ')}`);
    this.name = 'PlanDocError';
  }
}

function parseWith<T>(schema: z.ZodType<T>, doc: 'charter' | 'network', input: unknown): T {
  const r = schema.safeParse(input ?? {});
  if (!r.success) throw new PlanDocError(doc, r.error.issues.map((i) => ({ path: i.path.join('/'), message: i.message })));
  return r.data;
}

/** Parse a stored or edited charter. `{}` (a new project's charter) gives the empty charter. Throws PlanDocError. */
export function parseCharter(input: unknown): Charter {
  return parseWith(Charter, 'charter', input);
}

/** Parse a stored or edited network. `{}` gives the empty network. Throws PlanDocError. */
export function parseNetwork(input: unknown): Network {
  return parseWith(Network, 'network', input);
}

export function safeParseCharter(input: unknown): { ok: true; value: Charter } | { ok: false; error: PlanDocError } {
  try { return { ok: true, value: parseCharter(input) }; } catch (e) { if (e instanceof PlanDocError) return { ok: false, error: e }; throw e; }
}

export function safeParseNetwork(input: unknown): { ok: true; value: Network } | { ok: false; error: PlanDocError } {
  try { return { ok: true, value: parseNetwork(input) }; } catch (e) { if (e instanceof PlanDocError) return { ok: false, error: e }; throw e; }
}

export function emptyCharter(): Charter {
  return parseCharter({});
}

export function emptyNetwork(): Network {
  return parseNetwork({});
}
