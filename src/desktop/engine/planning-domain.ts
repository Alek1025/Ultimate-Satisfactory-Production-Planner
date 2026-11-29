/**
 * PlanningApi implemented with src/planning (the M2 Compiler, Checker and receipts).
 *
 * The planning problem (recipes, unlocks, nodes) is built from the parsed Docs file and save with
 * `buildPlanningProblem`, once per source set: the planning host caches parsed sources by SHA-256,
 * so the same source objects come back and the problem is reused.
 */
import { compareOptions, compilePlan, checkPlan, describeNetwork, safeParseCharter, safeParseNetwork, summarizeAllocation } from '../../planning';
import type { CompiledPlan, Finding } from '../../planning/types';
import { resolveNodes } from '../../gamedata/node-catalog';
import type { JsonObject } from '../../project/canonical';
import { buildPlanningProblem } from '../../solver/problem';
import type { PlanningProblem } from '../../solver/types';
import type { SaveSource } from '../../world/sources';
import { buildPlanCatalog } from './catalog';
import { PlanningError, type PlanningApi, type PlanningInputs } from './planning-adapter';

const problems = new WeakMap<SaveSource, { key: string; problem: PlanningProblem }>();

function problemOf(input: PlanningInputs): PlanningProblem | null {
  const { docs, save, catalog } = input;
  if (!docs || !save) return null;
  const key = `${docs.record.sha256}|${catalog?.record.sha256 ?? ''}`;
  const hit = problems.get(save);
  if (hit && hit.key === key) return hit.problem;
  const problem = buildPlanningProblem(docs.gameData, save.summary, resolveNodes(save.summary, docs.gameData, catalog?.catalog));
  problems.set(save, { key, problem });
  return problem;
}

function issuesOf(e: unknown): string[] {
  const issues = (e as { issues?: unknown })?.issues;
  if (Array.isArray(issues)) {
    return issues.map((i) => (typeof i === 'string' ? i : typeof (i as { message?: unknown })?.message === 'string'
      ? `${Array.isArray((i as { path?: unknown }).path) ? `${((i as { path: unknown[] }).path).join('.')}: ` : ''}${(i as { message: string }).message}`
      : JSON.stringify(i)));
  }
  return [(e as Error)?.message ?? String(e)];
}

const asJson = (v: unknown): JsonObject => JSON.parse(JSON.stringify(v)) as JsonObject;

export const domainPlanning: PlanningApi = {
  validate(doc, value) {
    const r = doc === 'charter' ? safeParseCharter(value) : safeParseNetwork(value);
    return r.ok ? { ok: true, value: asJson(r.value) } : { ok: false, issues: issuesOf(r.error) };
  },

  compile(input) {
    const problem = problemOf(input);
    if (!problem || !input.docs) {
      throw new PlanningError('COMPILE', 'The world base needs a Docs file and a save to compile the plan (recipes and unlocks come from them).');
    }
    const gd = input.docs.gameData;
    const out = compilePlan({
      charter: input.charter, network: input.network, world: input.world, problem,
      ...(input.phase !== null ? { phase: input.phase } : {}),
      context: {
        docsModel: gd.contentHash, catalog: input.catalog?.record.sha256 ?? null,
        worldSnapshot: input.worldBase, planRevision: input.planHash, constants: gd.constants,
      },
    });
    if (!out.ok) {
      const bad = out.findings.filter((f: Finding) => f.severity === 'bad');
      const noGoals = out.findings.some((f: Finding) => f.code === 'no-goals');
      const message = noGoals
        ? 'Draft allocation needs at least one player-entered goal in this phase.'
        : `The plan does not compile: ${(bad.length > 0 ? bad : out.findings).map((f: Finding) => f.message).join(' ')}`;
      throw new PlanningError(noGoals ? 'NO_TARGETS' : 'COMPILE', message, out.findings);
    }
    const plan: CompiledPlan = out.plan;
    return {
      fingerprint: plan.fingerprint,
      spec: plan.spec,
      solverVersion: plan.dispatch.solverVersion,
      phase: { id: plan.index.phase.id, name: plan.index.phase.name },
      findings: plan.findings,
      provisional: plan.provisional,
      plan,
    };
  },

  check(input) {
    return checkPlan({ charter: input.charter, network: input.network, world: input.world, problem: problemOf(input), ...(input.phase !== null ? { phase: input.phase } : {}) });
  },

  describe(input) {
    return describeNetwork({ charter: input.charter, network: input.network, world: input.world, problem: problemOf(input), ...(input.phase !== null ? { phase: input.phase } : {}) });
  },

  catalog: buildPlanCatalog,

  summarize: (plan, terminal) => summarizeAllocation(plan as CompiledPlan, terminal),

  compare: (a, b, labels) => compareOptions(a, b, labels),
};
