/**
 * Solver types. Three layers:
 *
 *   PlanningProblem  normalized, platform-free view of "what this save can build"
 *                    (built once per save by problem.ts from GameData + SaveSummary)
 *   PlanRequest      what the user asks for in one plan (targets, budgets, ...)
 *   PlanResult       JSON-serializable answer, with plain-language explanation
 *
 * Everything is keyed by ClassName. Rates are per minute; fluids are m³/min.
 */
import type { ItemForm, NodePurity } from '../gamedata/types';

// ---------------------------------------------------------------------------
// Planning problem (derived from game data + save)

export interface ProblemItem {
  id: string;
  form: ItemForm;
  fluid: boolean;
  isRaw: boolean;
}

export interface ProblemBuilding {
  id: string;
  /** MW at 100% clock, no Somersloops. Variable-power buildings use the recipe's average. */
  powerMW: number;
  powerExponent: number;
  boostPowerExponent: number;
  manufacturingSpeed: number;
  canOverclock: boolean;
  sloopSlots: number;
  /** Output gain per filled slot (e.g. 0.25 = +25%); already includes the Somersloop item factor. */
  boostPerSlot: number;
}

export interface ProblemRecipe {
  id: string;
  building: string;
  durationSec: number;
  ingredients: { item: string; amount: number }[];
  products: { item: string; amount: number }[];
  isAlternate: boolean;
  /** Average MW for variable-power buildings (constant + factor / 2). */
  averagePowerMW?: number;
}

export interface ProblemExtractor {
  id: string;
  kind: 'miner' | 'oil-extractor' | 'water-extractor';
  baseRatePerMin: number;
  powerMW: number;
  powerExponent: number;
  canOverclock: boolean;
  allowedForms: ItemForm[];
  allowedResources: string[];
}

/** Resource nodes of one resource and purity (miners / oil extractors). */
export interface NodeGroup {
  id: string;
  resource: string;
  purity: NodePurity;
  nodeIds: string[];
}

/** One Resource Well: a core plus its satellites; the pressurizer clock scales all of them. */
export interface WellGroup {
  id: string;
  coreId: string;
  resource: string;
  satellites: { id: string; purity: NodePurity }[];
}

/**
 * A power generator the save has unlocked, with per-fuel rates at 100% clock (network plans with
 * circuits only). Rates come from Docs: fuel/min = MW x 60 / energy per unit.
 */
export interface ProblemGenerator {
  id: string;
  powerMW: number;
  fuels: {
    item: string;
    fuelPerMin: number;
    supplemental: { item: string; perMin: number } | null;
    byproduct: { item: string; perMin: number } | null;
  }[];
}

export interface UnavailableRecipe {
  id: string;
  building: string;
  reason: 'recipe-locked' | 'building-locked';
  products: string[];
}

export interface PlanningProblem {
  schemaVersion: 1;
  provenance: { gameDataHash: string; saveName: string; sessionName: string; saveBuild: number };
  items: Record<string, ProblemItem>;
  buildings: Record<string, ProblemBuilding>;
  /** Recipes the save can run: recipe unlocked AND its building unlocked. */
  recipes: ProblemRecipe[];
  /** Production recipes the save cannot run yet, kept for explanations. */
  unavailableRecipes: UnavailableRecipe[];
  /** Unlocked extractors (miners, oil extractors, water extractor). */
  extractors: ProblemExtractor[];
  /** Unlocked resource-well setup, or null if pressurizer/extractor are locked. */
  wells: {
    pressurizer: { id: string; powerMW: number; powerExponent: number; canOverclock: boolean };
    extractor: { id: string; baseRatePerMin: number; powerMW: number };
  } | null;
  nodeGroups: NodeGroup[];
  wellGroups: WellGroup[];
  /** Raw resources that are not node-limited (water via Water Extractors). */
  unlimitedResources: string[];
  transport: {
    belt: { id: string; ratePerMin: number } | null;
    pipe: { id: string; ratePerMin: number } | null;
  };
  /** Every unlocked belt and pipe, slowest first (corridor tiers). Absent in problems built before M2. */
  transportTiers?: { id: string; kind: 'belt' | 'pipe'; ratePerMin: number }[];
  /** Unlocked fuel and nuclear generators (circuits). Absent in problems built before M2. */
  generators?: ProblemGenerator[];
  overclock: { unlocked: boolean; perShard: number; maxShards: number };
  productionBoost: { unlocked: boolean };
  purityMultiplier: Record<NodePurity, number>;
  holdings: { somersloops: number; powerShards: number; slugShardEquivalent: number };
  /**
   * Map-wide extraction capacity per raw resource (all nodes in the save, ignoring user
   * exclusions, best extractor in game data at 100%). Scarcity weight = 1 / this.
   */
  mapAvailability: Record<string, number>;
  /** Plain-language notes about values the problem builder had to assume. */
  assumptions: string[];
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Plan request

/**
 * Lexicographic objective levels. 'maximize' expands to one level per maximize request,
 * in request order. New objectives (e.g. AWESOME Sink points) are added to
 * objectives.ts and to this union; nothing else needs to change.
 */
export type ObjectiveKind = 'targets' | 'maximize' | 'scarcity' | 'transport' | 'power' | 'buildings';

/** The aggregate (M0) order. 'transport' only applies to network requests. */
export const DEFAULT_OBJECTIVE_ORDER: readonly ObjectiveKind[] = ['targets', 'maximize', 'scarcity', 'power', 'buildings'];
/** The order used for network requests when the request leaves a kind out. */
export const NETWORK_OBJECTIVE_ORDER: readonly ObjectiveKind[] = ['targets', 'maximize', 'scarcity', 'transport', 'power', 'buildings'];

/**
 * Map-scale layout for one plan (M2). With it, every site has its own item balance; nodes are
 * worked by one site at a time; corridors carry items between sites under a budget and a hardware
 * cap; circuits must be fed by generators whose fuel reaches their site. Without it the plan is
 * the M0 aggregate model.
 */
export interface NetworkSpec {
  sites: {
    id: string;
    /** Null allows every runnable recipe. */
    allowedRecipes: string[] | null;
    deniedRecipes: string[];
    water: boolean;
  }[];
  /** Extractable nodes the plan may use, with the sites that may work each one. */
  nodes: {
    id: string;
    kind: 'resource-node' | 'well-satellite';
    resource: string;
    purity: NodePurity;
    wellCore: string | null;
    sites: string[];
  }[];
  corridors: {
    id: string;
    from: string;
    to: string;
    medium: 'belt' | 'pipe';
    budgetPerMin: number | null;
    capPerMin: number | null;
    items: string[] | null;
    bidirectional: boolean;
  }[];
  circuits: {
    id: string;
    sites: string[];
    externalMW: number;
    generators: { site: string; generator: string; fuel: string | null; minCount: number; maxCount: number | null }[];
  }[];
}

export interface PlanRequest {
  /** `site` (network requests only): deliver at that site; absent delivers anywhere. */
  targets: { item: string; ratePerMin: number; site?: string }[];
  maximize: { item: string; site?: string }[];
  /** Free supplies of non-raw items ("I already produce 120 Iron Plate/min"). Network requests need a `site`. */
  manualInputs: { item: string; ratePerMin: number; site?: string }[];
  /** Node ids (resource nodes or well satellites) the plan may not use. */
  excludedNodes: string[];
  rawCaps: { item: string; maxPerMin: number }[];
  /** Recipes the user turned off for this plan. */
  disabledRecipes: string[];
  objectiveOrder: ObjectiveKind[];
  budgets: { somersloops: number; powerShards: number };
  network?: NetworkSpec;
}

export interface SolveOptions {
  /**
   * 'auto' runs the integer pass only when rounding the LP's fractional buildings would
   * break a budget or a node limit. 'on' always runs it; 'off' never does.
   */
  integerPass: 'auto' | 'on' | 'off';
  /** Per-level time limit for the integer pass, seconds. */
  integerTimeLimitSec: number;
  /** Relative MIP gap for the integer pass. */
  mipRelGap: number;
}

export const DEFAULT_SOLVE_OPTIONS: SolveOptions = { integerPass: 'auto', integerTimeLimitSec: 5, mipRelGap: 1e-4 };

// ---------------------------------------------------------------------------
// Result

export interface Variant {
  /** Clock as a fraction (1 = 100%). Below 1 only when a belt/pipe forces it. */
  clock: number;
  sloops: number;
  shards: number;
  /** Output multiplier from Somersloops (1 = none). */
  outputMultiplier: number;
  /** Power multiplier vs. 100% unboosted: clock^exp * outputMultiplier^boostExp. */
  powerMultiplier: number;
  /** True when the clock was reduced so no port exceeds the best belt/pipe. */
  beltLimited: boolean;
}

export interface LimitRef {
  kind: 'nodes' | 'node' | 'well' | 'raw-cap' | 'somersloop-budget' | 'shard-budget' | 'corridor-budget' | 'corridor-cap' | 'circuit' | 'generator-count';
  /**
   * NodeGroup id, node id ('node', network plans), WellGroup id, item id, 'somersloops'/'powerShards',
   * corridor id, circuit id, or `<site>|<generator>|<fuel>`.
   */
  id: string;
  resource?: string;
  purity?: NodePurity;
  capacity: number;
  used: number;
  /** Shadow price at the level where it was binding (objective units per unit of limit). */
  shadowPrice?: number;
}

export interface LevelResult {
  kind: ObjectiveKind;
  /** For 'maximize' levels: the item. */
  item?: string;
  sense: 'min' | 'max';
  value: number;
  unit: string;
  /** Engine failures never appear here: they abort the pass (see errors.ts). */
  status: 'optimal' | 'time-limit' | 'unbounded';
  /** Limits with a nonzero shadow price at this level: what stops it doing better. */
  binding: LimitRef[];
}

export interface BuildingLine {
  /** Network plans: the site the buildings stand at. */
  site?: string;
  recipe: string;
  building: string;
  variant: Variant;
  /** Building-equivalents at the variant clock (fractional in the LP pass). */
  amount: number;
  /** Buildings to place. */
  count: number;
  /** Clock each placed building runs at (amount spread evenly over count). */
  clockEach: number;
  shardsEach: number;
  sloopsEach: number;
  inputs: { item: string; ratePerMin: number }[];
  outputs: { item: string; ratePerMin: number }[];
  powerMW: number;
}

export interface ExtractionLine {
  /** Network plans: the site that works it. */
  site?: string;
  /** Network plans: the node worked (resource nodes). */
  nodeId?: string;
  source: 'node' | 'well' | 'water';
  resource: string;
  groupId?: string;
  purity?: NodePurity;
  extractor: string;
  variant: Variant;
  amount: number;
  /** Nodes / wells / extractors to place. */
  count: number;
  clockEach: number;
  shardsEach: number;
  ratePerMin: number;
  powerMW: number;
  /** For wells: satellites in use. */
  satellites?: number;
}

export interface ItemFlow {
  item: string;
  produced: number;
  consumed: number;
  extracted: number;
  manualAvailable: number;
  manualUsed: number;
  delivered: number;
  target?: number;
  shortfall: number;
  surplus: number;
  /** Aggregate flow divided by the best unlocked belt/pipe. */
  lines?: { transport: string; count: number };
}

export interface BudgetUse {
  budget: number;
  available: number;
  used: number;
  where: { recipe?: string; resource?: string; building: string; count: number; each: number }[];
}

export interface Infeasibility {
  /** `site`: network goals delivered at one site. */
  shortfalls: { item: string; site?: string; target: number; achieved: number }[];
  /** Items no unlocked recipe or extractor can make, with reasons. */
  unreachable: { item: string; reasons: string[] }[];
  /**
   * Smallest limit increases that would meet every reachable target, preferring (in order)
   * budget up to what you hold, your own raw caps, budget beyond what you hold, and last
   * more nodes than the map has (i.e. not possible with current unlocks).
   */
  relaxation: { limit: LimitRef; extraNeeded: number; tier: 'budget' | 'cap' | 'over-holdings' | 'map' }[];
  binding: LimitRef[];
}

/**
 * How far the lexicographic solve got. Every objective level, integer-pass level and the
 * diagnosis is one stage. `total` is the number known so far: the integer pass and the
 * diagnosis are only added once the solver knows they will run.
 */
export interface StageProgress {
  done: number;
  total: number;
}

export interface GeneratorLine {
  site: string;
  circuit: string;
  generator: string;
  fuel: string;
  /** Generator-equivalents at 100% (fractional in the LP pass). */
  amount: number;
  /** Generators to place. */
  count: number;
  clockEach: number;
  powerMW: number;
  fuelPerMin: number;
  supplemental: { item: string; ratePerMin: number } | null;
  byproduct: { item: string; ratePerMin: number } | null;
}

/** Network plans: per-site, per-corridor and per-circuit facts of the allocation. */
export interface NetworkResult {
  sites: {
    id: string;
    buildings: number;
    powerMW: number;
    /** Items arriving by corridor. */
    imports: { item: string; ratePerMin: number }[];
    /** Items leaving by corridor. */
    exports: { item: string; ratePerMin: number }[];
    delivered: { item: string; ratePerMin: number }[];
    manualUsed: { item: string; ratePerMin: number }[];
    surplus: { item: string; ratePerMin: number }[];
  }[];
  corridors: {
    id: string;
    flows: { item: string; ratePerMin: number; direction: 'forward' | 'reverse' }[];
    totalPerMin: number;
    budgetPerMin: number | null;
    capPerMin: number | null;
  }[];
  circuits: {
    id: string;
    /** Draw of the buildings at its sites (whole buildings, real clocks). */
    demandMW: number;
    /** Linear draw the LP balanced against generation. */
    linearDemandMW: number;
    generatedMW: number;
    externalMW: number;
    generators: GeneratorLine[];
  }[];
  /** Nodes worked, by site. */
  nodes: { id: string; site: string; resource: string; extractor: string; count: number; clockEach: number; ratePerMin: number }[];
  /** Goal rows by scope (a site, or null for anywhere). */
  goals: { item: string; site: string | null; target: number | null; delivered: number; shortfall: number }[];
}

export interface PlanResult {
  schemaVersion: 1;
  /**
   * 'invalid-request' means the request itself was rejected (see `explanation`). Engine
   * failures (crash, hang, out of memory, HiGHS errors) never produce a PlanResult; they
   * surface as an EngineError from the SolverPort, so they can't be mistaken for an answer.
   */
  status: 'optimal' | 'targets-not-met' | 'unbounded' | 'invalid-request';
  pass: 'lp' | 'integer';
  /**
   * Every stage finished and the last pass was solved to optimality. False for a partial
   * result and for an integer pass that hit its time limit.
   */
  provenOptimal: boolean;
  stage: StageProgress;
  levels: LevelResult[];
  buildings: BuildingLine[];
  extraction: ExtractionLine[];
  items: ItemFlow[];
  power: { linearMW: number; actualMW: number };
  buildingCount: number;
  budgets: { somersloops: BudgetUse; powerShards: BudgetUse };
  resources: { resource: string; used: number; available: number | null; mapAvailability: number | null; mapShare: number | null }[];
  network?: NetworkResult;
  infeasibility?: Infeasibility;
  explanation: string[];
  assumptions: string[];
  warnings: string[];
  provenance: { gameDataHash: string; saveBuild: number; solvedAt: string; solver: string };
}
