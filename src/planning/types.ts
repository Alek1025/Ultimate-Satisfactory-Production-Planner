/**
 * Planning contract (M2): what the Compiler, Checker and receipts hand to the Engine, Main and the
 * renderer. Everything is plain JSON so it crosses IPC unchanged.
 *
 * Rules carried by these types:
 * - Draft allocation only runs on goals the player entered (`CompileOutcome` refuses otherwise).
 * - Findings and receipts state facts; their messages never recommend a build.
 * - A receipt carries the fingerprint taken at dispatch; edits made later never change it.
 * - Receipts and tradeoff comparisons never rank options.
 */
import type { EvidenceTier } from '../world/types';
import type { GameData } from '../gamedata/types';
import type { PlanningProblem, PlanResult } from '../solver/types';
import type { SolveSpec } from '../solver/port';
import type { SolveInputs } from '../dispatch';

// ---------------------------------------------------------------------------
// Findings (Checker and Compiler)

export type FindingSeverity = 'bad' | 'warn' | 'info';

export type FindingCode =
  // documents
  | 'doc-invalid'
  | 'duplicate-id'
  | 'unknown-ref'
  | 'unknown-item'
  | 'unknown-recipe'
  | 'unknown-node'
  | 'unknown-generator'
  | 'phase-unknown'
  | 'no-goals'
  | 'goal-scope-mixed'
  // corridors
  | 'corridor-self'
  | 'corridor-over-cap'
  | 'corridor-no-transport'
  | 'corridor-transport-locked'
  | 'corridor-medium-item'
  | 'corridor-length-na'
  // nodes
  | 'node-contended'
  | 'node-unclaimed-claim'
  | 'node-field-na'
  | 'node-elevation'
  | 'node-elevation-na'
  | 'node-excluded-claim'
  // circuits
  | 'circuit-no-supply'
  | 'circuit-fuel-unknown'
  | 'circuit-generator-locked'
  | 'circuit-site-shared'
  // world / problem
  | 'no-problem'
  | 'no-world-nodes';

export type RefKind = 'phase' | 'goal' | 'pin' | 'exclusion' | 'site' | 'corridor' | 'circuit' | 'node' | 'item' | 'recipe' | 'generator';

export interface Finding {
  code: FindingCode;
  /** `bad`: the plan as charted can't be compiled or breaks a hard cap. `warn`: a fact that limits the plan. `info`: a flag. */
  severity: FindingSeverity;
  /** Plain statement of fact. Never a recommendation. */
  message: string;
  refs: { kind: RefKind; id: string }[];
  /** Evidence tier of the fact the finding rests on. */
  tier: EvidenceTier;
}

// ---------------------------------------------------------------------------
// Network view (Atlas overlays; no LP)

export type ElevationFlag = 'underground' | 'high';

export interface NodeView {
  id: string;
  resource: string | null;
  /** Sites that may work this node (claims + claim radius, after this phase's pins and exclusions). */
  candidates: string[];
  /** More than one candidate site. */
  contended: boolean;
  excluded: boolean;
  elevation: { flag: ElevationFlag | null; zM: number | null; tier: EvidenceTier };
}

export interface CorridorView {
  id: string;
  from: string;
  to: string;
  medium: 'belt' | 'pipe';
  /** Route length through the waypoints, metres; null (N/A) when an end has no position. */
  lengthM: number | null;
  lengthTier: EvidenceTier;
  /** The hardware tier this corridor uses (its own, or the fastest unlocked). */
  transport: { id: string; ratePerMin: number } | null;
  lines: number;
  /** Hardware cap: tier rate × lines. Null when no tier is known. */
  capPerMin: number | null;
  budgetPerMin: number | null;
  /** Budget positions where the budget equals k lines of an unlocked tier (k = 1..lines), ascending. */
  detents: { transport: string; lines: number; ratePerMin: number }[];
  overCap: boolean;
  excluded: boolean;
}

export interface CircuitView {
  id: string;
  sites: string[];
  generators: { site: string; generator: string; fuel: string | null; maxCount: number | null; pinnedCount: number }[];
  /** Most power the declared generators could give (maxCount × rated MW); null when a count is unlimited. */
  ratedMW: number | null;
  externalMW: number;
  fuelBound: boolean;
}

export interface NetworkView {
  phase: string | null;
  sites: { id: string; name: string; position: [number, number, number] | null; excluded: boolean; circuit: string | null }[];
  corridors: CorridorView[];
  circuits: CircuitView[];
  /** Nodes with at least one candidate site, plus every flagged node. */
  nodes: NodeView[];
  findings: Finding[];
}

// ---------------------------------------------------------------------------
// Compile

/** The non-plan inputs of the dispatch fingerprint (architecture.md, Persistence). */
export interface FingerprintContext {
  /** GameData.contentHash (language-independent Docs model). */
  docsModel: string;
  /** CatalogPack SHA-256, or null. */
  catalog: string | null;
  /** World snapshot id the plan is based on. */
  worldSnapshot: string;
  /** Content hash of {charter, network, worldBase}: see `planContentHash`. Not the revision id. */
  planRevision: string;
  constants: GameData['constants'];
}

export interface CompileInput {
  /** Raw JSON from the plan revision (or a parsed Charter). */
  charter: unknown;
  network: unknown;
  world: import('../world/types').WorldState;
  /** From `buildPlanningProblem(gameData, saveSummary, nodeResolution)`. */
  problem: PlanningProblem;
  /** Phase to solve; default: the charter's active phase, else the first phase. */
  phase?: string;
  context: FingerprintContext;
}

/** What the compiler resolved, kept with the spec so receipts can be read without re-compiling. */
export interface PlanIndex {
  phase: { id: string; name: string; index: number; count: number };
  /** 'network' when the network has sites; 'aggregate' solves the whole map as one site (M0 behaviour). */
  mode: 'network' | 'aggregate';
  sites: { id: string; name: string }[];
  corridors: { id: string; name: string; from: string; to: string; medium: 'belt' | 'pipe'; budgetPerMin: number | null; capPerMin: number | null; lengthM: number | null }[];
  circuits: { id: string; name: string; sites: string[]; externalMW: number }[];
  /** Nodes the plan may use, with the facts it relied on. */
  nodes: { id: string; resource: string; purity: string; candidates: string[]; elevation: ElevationFlag | null; positionTier: EvidenceTier; resourceTier: EvidenceTier; purityTier: EvidenceTier }[];
  goals: { id: string; item: string; site: string | null; kind: 'rate' | 'maximize'; ratePerMin: number | null }[];
}

export interface CompiledPlan {
  spec: SolveSpec;
  fingerprint: string;
  /** Exactly what was hashed (canonical request and options inside). */
  dispatch: SolveInputs;
  index: PlanIndex;
  /** Checker findings for this phase. None is blocking; a `corridor-over-cap` may be present (its cap still applies). */
  findings: Finding[];
  /** Facts the plan rests on that are N/A or unproven; any entry makes a receipt Provisional. */
  provisional: string[];
}

export type CompileOutcome =
  | { ok: true; plan: CompiledPlan }
  /** Nothing to solve or the documents can't be compiled; `findings` holds at least one blocking `bad` (see `isBlocking`). */
  | { ok: false; findings: Finding[] };

export interface CheckInput {
  charter: unknown;
  network: unknown;
  world: import('../world/types').WorldState;
  /** Optional: without it, checks that need unlocks and recipes are skipped (and say so). */
  problem?: PlanningProblem | null;
  phase?: string;
}

// ---------------------------------------------------------------------------
// After a solve

export interface WholeBuildingCheck {
  /** 'passed': every check holds with whole buildings; 'failed': at least one does not. */
  state: 'passed' | 'failed';
  wholeBuildings: number;
  checks: { name: string; ok: boolean; detail: string }[];
}

export interface SensitivityEntry {
  kind: 'corridor' | 'circuit' | 'node' | 'well' | 'raw-cap' | 'somersloop-budget' | 'shard-budget' | 'nodes' | 'generator-count';
  id: string;
  /** Which limit row: a corridor has a budget row and a hardware-cap row. */
  limit: 'budget' | 'cap' | 'supply' | 'nodes' | 'cap-raw' | 'budget-items' | 'count';
  capacity: number;
  used: number;
  /** Binding at one or more objective levels (nonzero dual). */
  binding: boolean;
  /** Per objective level where the row is binding: shadow price in that level's units per unit of capacity. */
  levels: { level: string; unit: string; shadowPrice: number }[];
  /**
   * When the row binds at no level, the allocation stays the same for any capacity from `used`
   * upward (LP duals stay feasible); `to` is the next hard limit (a corridor's hardware cap) or null.
   */
  unchangedRange: { from: number; to: number | null } | null;
}

export interface AllocationReceipt {
  schema: 'ussp/allocation-receipt@1';
  fingerprint: string;
  phase: { id: string; name: string };
  outcome: 'complete' | 'partial';
  stage: { done: number; total: number };
  /** Null when the solve stopped before its first stage finished. */
  status: PlanResult['status'] | null;
  /** 'provisional' when the plan rests on N/A facts, is partial or not proven optimal. */
  standing: 'provisional' | 'checked';
  provisional: string[];
  goals: { met: number; total: number; rows: { id: string; item: string; site: string | null; target: number | null; delivered: number; shortfall: number }[] };
  wholeBuilding: WholeBuildingCheck;
  metrics: ReceiptMetrics;
  sensitivity: SensitivityEntry[];
}

/** Facts about one allocation, for side-by-side Options. All plain numbers. */
export interface ReceiptMetrics {
  wholeBuildings: number;
  powerMW: number;
  generatedMW: number;
  /** Sum of corridor flows per corridor id. */
  corridorLoad: Record<string, number>;
  totalCorridorLoad: number;
  nodesUsed: number;
  somersloops: number;
  powerShards: number;
}

/** Two allocations on the same snapshot and targets. Contains no ranking by construction. */
export interface TradeoffReceipt {
  schema: 'ussp/tradeoff-receipt@1';
  note: 'No ranking; your objective order decides';
  a: { label: string; fingerprint: string; standing: AllocationReceipt['standing'] };
  b: { label: string; fingerprint: string; standing: AllocationReceipt['standing'] };
  sameTargets: boolean;
  rows: { metric: string; unit: string; a: number; b: number; delta: number }[];
}
