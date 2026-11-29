/**
 * A PlanningApi built from the M0 pieces (charterSchema + buildPlanningProblem + captureDispatch),
 * so the desktop allocation path (capture, fingerprint, streaming, cancel, cache, reopen, forks) is
 * tested with real HiGHS solves independently of src/planning's compiler. The fingerprint follows
 * the same rules as the M2 compiler: every input is covered and the plan is identified by its
 * content hash (`planHash`), never by a revision id.
 */
import { charterSchema } from '../../src/charter';
import { captureDispatch } from '../../src/dispatch';
import { resolveNodes } from '../../src/gamedata/node-catalog';
import type { JsonObject } from '../../src/project/canonical';
import { buildPlanningProblem } from '../../src/solver/problem';
import { buildPlanCatalog } from '../../src/desktop/engine/catalog';
import { PlanningError, type PlanningApi } from '../../src/desktop/engine/planning-adapter';
import type { AllocationReceipt, Finding, TradeoffReceipt } from '../../src/planning/types';

export const M0_SOLVER = 'test-m0';

const finding = (code: Finding['code'], message: string): Finding => ({ code, severity: 'bad', message, refs: [], tier: 'N/A' });

export const m0Planning: PlanningApi = {
  validate(doc, value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return { ok: false, issues: [`${doc}: must be an object`] };
    if (doc === 'charter' && Object.keys(value).length > 0) {
      const parsed = charterSchema.safeParse(value);
      const issues = parsed.success ? [] : parsed.error.issues.filter((i) => i.path.length > 0).map((i) => `${i.path.join('.')}: ${i.message}`);
      if (issues.length > 0) return { ok: false, issues };
    }
    return { ok: true, value: value as JsonObject };
  },

  compile(input) {
    const parsed = charterSchema.safeParse(input.charter);
    if (!parsed.success) {
      const noGoals = parsed.error.issues.some((i) => i.path.length === 0);
      if (noGoals) throw new PlanningError('NO_TARGETS', 'The Charter has no player-entered target or maximize item.', [finding('no-goals', 'No goals.')]);
      throw new PlanningError('COMPILE', 'The Charter does not compile.', parsed.error.issues.map((i) => finding('doc-invalid', i.message)));
    }
    if (!input.docs || !input.save) throw new PlanningError('COMPILE', 'Docs and a save are needed.', [finding('no-problem', 'No problem.')]);
    const { options, ...request } = parsed.data;
    const problem = buildPlanningProblem(input.docs.gameData, input.save.summary, resolveNodes(input.save.summary, input.docs.gameData, input.catalog?.catalog));
    const d = captureDispatch({
      docsModel: input.docs.gameData.contentHash, catalog: input.catalog?.record.sha256 ?? null,
      worldSnapshot: input.worldBase, planRevision: input.planHash, constants: input.docs.gameData.constants,
      solverVersion: M0_SOLVER, request, options,
    });
    return {
      fingerprint: d.fingerprint, spec: { problem, request: d.request, options: d.options }, solverVersion: M0_SOLVER,
      phase: null, findings: [], provisional: [], plan: { fingerprint: d.fingerprint, targets: d.request.targets },
    };
  },

  check: () => [],
  describe: () => ({ phase: null, sites: [], corridors: [], circuits: [], nodes: [], findings: [] }),
  catalog: buildPlanCatalog,

  summarize(plan, terminal) {
    const p = plan as { fingerprint: string; targets: { item: string; ratePerMin: number }[] };
    const r = terminal.result!;
    const rows = p.targets.map((t, i) => {
      const flow = r.items.find((f) => f.item === t.item);
      return { id: String(i), item: t.item, site: null, target: t.ratePerMin, delivered: flow?.delivered ?? 0, shortfall: flow?.shortfall ?? 0 };
    });
    const receipt = {
      schema: 'ussp/allocation-receipt@1', fingerprint: p.fingerprint, phase: { id: 'all', name: '' }, outcome: terminal.outcome,
      stage: terminal.stage, status: r.status, standing: terminal.outcome === 'complete' && r.provenOptimal ? 'checked' : 'provisional', provisional: [],
      goals: { met: rows.filter((x) => x.shortfall <= 1e-6).length, total: rows.length, rows },
      wholeBuilding: { passed: true }, metrics: { wholeBuildings: r.buildingCount, powerMW: r.power.actualMW },
      sensitivity: [],
    };
    return receipt as unknown as AllocationReceipt;
  },

  compare(a, b, labels) {
    const metric = (x: AllocationReceipt) => (x.metrics as unknown as { powerMW: number }).powerMW;
    return {
      schema: 'ussp/tradeoff-receipt@1', note: 'No ranking; your objective order decides',
      a: { label: labels.a, fingerprint: a.fingerprint, standing: a.standing },
      b: { label: labels.b, fingerprint: b.fingerprint, standing: b.standing },
      sameTargets: JSON.stringify(a.goals.rows.map((r) => [r.item, r.target])) === JSON.stringify(b.goals.rows.map((r) => [r.item, r.target])),
      rows: [{ metric: 'powerMW', unit: 'MW', a: metric(a), b: metric(b), delta: metric(b) - metric(a) }],
    } satisfies TradeoffReceipt;
  },
};
