/**
 * The seam between the desktop processes and the planning domain (src/planning owns the Charter
 * and network schemas, the Compiler, the Checker and the receipts).
 *
 *   Main    validate (before journaling), summarize (on a solve's final event), compare (Options)
 *   Engine  compile, check, describe, catalog (they need the parsed Docs and save)
 *
 * Everything here is pure: the Engine's planning host reads and verifies the source files and
 * passes the parsed sources in. `planning-domain.ts` implements this with src/planning; tests can
 * pass their own.
 */
import type { JsonObject } from '../../project/canonical';
import type { SolveFinal, SolveSpec } from '../../solver/port';
import type { CatalogSource, DocsSource, SaveSource } from '../../world/sources';
import type { WorldState } from '../../world/types';
import type { AllocationReceipt, Finding, NetworkView, TradeoffReceipt } from '../../planning/types';
import type { PlanCatalog } from '../contract';

export type PlanDocKind = 'charter' | 'network';

export interface PlanningInputs {
  charter: JsonObject;
  network: JsonObject;
  world: WorldState;
  /** Snapshot id of the world base. */
  worldBase: string;
  /** SHA-256 of the canonical {worldBase, charter, network} (`planContentHash`). */
  planHash: string;
  phase: string | null;
  docs: DocsSource | null;
  save: SaveSource | null;
  catalog: CatalogSource | null;
}

/** What compile hands back: the spec to solve plus what the receipt and summary need. Plain JSON. */
export interface CompiledForDispatch {
  fingerprint: string;
  spec: SolveSpec;
  solverVersion: string;
  phase: { id: string; name: string } | null;
  findings: Finding[];
  provisional: string[];
  /** The domain's compiled plan (src/planning CompiledPlan), kept for `summarize`. */
  plan: unknown;
}

export type PlanningErrorCode = 'NO_TARGETS' | 'COMPILE' | 'NO_WORLD';

/** A plan the domain refuses. `code` is a contract ErrorCode; `findings` say why. */
export class PlanningError extends Error {
  constructor(readonly code: PlanningErrorCode, message: string, readonly findings: Finding[] = []) {
    super(message);
    this.name = 'PlanningError';
  }

  get detail(): Record<string, unknown> {
    return { findings: this.findings, issues: this.findings.map((f) => f.message) };
  }
}

export type Validation = { ok: true; value: JsonObject } | { ok: false; issues: string[] };

export interface PlanningApi {
  /** Validate a whole charter or network document from the renderer. */
  validate(doc: PlanDocKind, value: unknown): Validation;
  /** Compile a captured plan into a solver spec and take its fingerprint. Throws PlanningError. */
  compile(input: PlanningInputs): CompiledForDispatch;
  /** Check plan (no LP). */
  check(input: PlanningInputs): Finding[];
  /** Atlas overlay data for a phase (no LP). */
  describe(input: PlanningInputs): NetworkView;
  /** Names and unlock facts for the Charter pickers. Throws PlanningError('COMPILE') without Docs. */
  catalog(input: PlanningInputs): PlanCatalog;
  /** Summarize a complete or partial final of a compiled plan. */
  summarize(plan: unknown, terminal: SolveFinal): AllocationReceipt;
  /** Side-by-side facts for two allocations. Never ranks. */
  compare(a: AllocationReceipt, b: AllocationReceipt, labels: { a: string; b: string }): TradeoffReceipt;
}
