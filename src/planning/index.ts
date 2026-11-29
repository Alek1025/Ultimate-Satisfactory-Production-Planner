/**
 * Planning (M2): the domain compiler between the player's charter and network and the solver.
 *
 *   parseCharter / parseNetwork      the stored documents (zod; `{}` is the empty document)
 *   checkPlan                        Check plan: findings with no LP
 *   describeNetwork                  Atlas overlay data: corridor caps and detents, contention,
 *                                    elevation flags, circuits
 *   compilePlan                      Draft allocation: spec + fingerprint taken at dispatch
 *                                    (refuses a phase without player-entered goals)
 *   summarizeAllocation              receipt after a solve: goals met, whole-building recheck,
 *                                    Provisional reasons, sensitivity from duals
 *   compareOptions                   factual tradeoff between two allocations; no ranking
 *   planContentHash                  the fingerprint's planRevision for {charter, network, worldBase}
 *
 * Renderer code imports ./browser instead (no node:crypto).
 */
export * from './browser';
export { compilePlan, planContentHash, PLANNER_SOLVER_VERSION } from './compile';
