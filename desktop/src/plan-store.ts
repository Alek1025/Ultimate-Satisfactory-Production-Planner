// Plan state (M2): the working Charter and network of HEAD's ref, Check plan reports, Draft
// allocation runs, forks and Options comparisons. Main owns the truth; this store holds copies of
// what it returned or pushed, plus view state (the selected phase, the plan selection on the map).
//
// It is its own Zustand store so plan edits never re-render the shell. store.ts forwards project
// changes and `allocation` events here; nothing here imports store.ts.
import { create } from 'zustand';
import type {
  AllocationJob, AppEvent, CheckReport, DispatchReceipt, ForkInfo, IpcError, OptionsComparison, PlanCatalog, PlanView, StoredAllocation,
} from '../../src/desktop/contract';
import type { AllocationReceipt, NetworkView } from '../../src/planning/types';
import type { PlanResult } from '../../src/solver/types';
import type { SolveEvent } from '../../src/solver/port';
import { type Charter, type Network, emptyCharter, emptyNetwork, safeParseCharter, safeParseNetwork } from '../../src/planning/schema';
import { call } from './bridge';
import type { Hit } from './atlas/plan-layer';

/** A Draft allocation as the renderer tracks it: one per dispatch. */
export interface Run {
  solveId: string | null;
  receipt: DispatchReceipt;
  state: AllocationJob['state'];
  stage: { done: number; total: number };
  /** Plan after the last finished stage, or the final result. */
  latest: PlanResult | null;
  /** Terminal event, once there is one (final or engine-error). */
  terminal: Extract<SolveEvent, { type: 'final' | 'engine-error' }> | null;
  stored: boolean;
  /** Served from the project's stored results without solving. */
  cached: boolean;
  /** The compiler's receipt (targets met, whole-building check, sensitivity); null until final. */
  allocation: AllocationReceipt | null;
}

export interface PlanState {
  plan: PlanView | null;
  charter: Charter;
  network: Network;
  /** The stored documents failed to parse (a fact; edits are refused until fixed). */
  docError: string | null;
  check: CheckReport | null;
  checking: boolean;
  /** The current run of HEAD's ref (running, or the last one), or the stored result for this plan. */
  run: Run | null;
  forks: ForkInfo[];
  comparison: OptionsComparison | null;
  compareRefs: [string, string] | null;
  /** Phase shown in the Charter inspector and the Atlas scrubber (shared; fix 3). */
  phase: string | null;
  /** Map selection of a site or corridor. */
  planSelection: Hit | null;
  saving: number;
  /** The Engine's network view for `phase` (caps, detents, contention, flags); null when not available. */
  view: NetworkView | null;
  viewError: IpcError | null;
  /** Items, recipes, generators and belt/pipe tiers of the plan's world base (names for pickers). */
  catalog: PlanCatalog | null;
  catalogError: IpcError | null;
}

export const usePlan = create<PlanState>(() => ({
  plan: null,
  charter: emptyCharter(),
  network: emptyNetwork(),
  docError: null,
  check: null,
  checking: false,
  run: null,
  forks: [],
  comparison: null,
  compareRefs: null,
  phase: null,
  planSelection: null,
  saving: 0,
  view: null,
  viewError: null,
  catalog: null,
  catalogError: null,
}));

const set = usePlan.setState;
const get = usePlan.getState;

type Notify = (message: string, tone?: 'error' | 'info') => void;
let notify: Notify = () => {};
/** store.ts passes its toast function in at boot. */
export function setNotifier(n: Notify) { notify = n; }

const fail = (e: IpcError, context: string) => notify(`${context}: ${e.message}`);

// ---------------------------------------------------------------- loading

function adoptPlan(plan: PlanView) {
  const c = safeParseCharter(plan.charter);
  const n = safeParseNetwork(plan.network);
  const docError = !c.ok ? c.error.message : !n.ok ? n.error.message : null;
  const charter = c.ok ? c.value : emptyCharter();
  const phase = get().phase;
  set({
    plan,
    charter,
    network: n.ok ? n.value : emptyNetwork(),
    docError,
    phase: phase && charter.phases.some((p) => p.id === phase) ? phase : charter.activePhase ?? charter.phases[0]?.id ?? null,
  });
}

let planSeq = 0;
/** Reload the working plan of HEAD (after any project event). */
export async function refreshPlan(): Promise<void> {
  const seq = ++planSeq;
  const r = await call('plan:get');
  if (seq !== planSeq) return;
  if (!r.ok) { set({ plan: null }); if (r.error.code !== 'NO_PROJECT') fail(r.error, 'Plan not loaded'); return; }
  const prev = get().plan;
  adoptPlan(r.value);
  if (prev?.ref !== r.value.ref) set({ check: null, run: null, planSelection: null });
  if (prev?.worldBase !== r.value.worldBase || !get().catalog) void refreshCatalog();
  if (prev?.planHash !== r.value.planHash || !get().view) void describe();
  void refreshForks();
  // A finished result stored for exactly this plan content is shown without solving.
  const run = get().run;
  if (!run || (run.state !== 'running' && run.receipt.planHash !== r.value.planHash)) void lookupStored();
}

/** Clear everything when the project closes. */
export function resetPlan() {
  planSeq++;
  set({
    plan: null, charter: emptyCharter(), network: emptyNetwork(), docError: null, check: null, run: null,
    forks: [], comparison: null, compareRefs: null, phase: null, planSelection: null, view: null, viewError: null,
    catalog: null, catalogError: null,
  });
}

let describeSeq = 0;
/** Ask the Engine for the network view of the selected phase (no LP). */
export async function describe() {
  const seq = ++describeSeq;
  const phase = get().phase;
  const r = await call('plan:describe', phase ? { phase } : {});
  if (seq !== describeSeq) return;
  if (r.ok) set({ view: r.value, viewError: null });
  else set({ view: null, viewError: r.error });
}

async function refreshCatalog() {
  const r = await call('plan:catalog');
  if (r.ok) set({ catalog: r.value, catalogError: null });
  else set({ catalog: null, catalogError: r.error });
}

async function lookupStored() {
  const phase = get().phase;
  const r = await call('allocation:lookup', phase ? { phase } : {});
  if (!r.ok) return; // NO_WORLD / NO_TARGETS / COMPILE: nothing stored to show; Draft allocation reports why
  const cur = get().run;
  if (cur?.state === 'running') return;
  // Otherwise the last run stays on screen; its receipt shows the plan changed since dispatch.
  if (r.value.result) set({ run: fromStored(r.value.result) });
}

function fromStored(s: StoredAllocation, cached = true): Run {
  return { solveId: null, receipt: s.receipt, state: 'complete', stage: s.stage, latest: s.result, terminal: null, stored: true, cached, allocation: s.allocation };
}

/** Re-sync running jobs after the window reloads (Main keeps them). */
export async function resyncJobs() {
  const r = await call('allocation:jobs');
  if (!r.ok) return;
  const ref = get().plan?.ref;
  const mine = r.value.filter((j) => j.receipt.ref === ref);
  const job = mine.find((j) => j.state === 'running') ?? mine[mine.length - 1];
  if (job) {
    set({
      run: {
        solveId: job.solveId, receipt: job.receipt, state: job.state, stage: job.stage, latest: job.latest,
        terminal: job.terminal && job.terminal.type !== 'stage' ? job.terminal : null, stored: job.stored, cached: false,
        allocation: job.allocation,
      },
    });
  }
}

// ---------------------------------------------------------------- editing

let writeChain: Promise<unknown> = Promise.resolve();
let opSeq = 0;
const opId = () => `r-${Date.now().toString(36)}-${(++opSeq).toString(36)}`;

/**
 * Replace a whole document. The change shows at once; writes go out in order, and a refused
 * write reloads the stored plan so the screen never shows something Main did not keep.
 */
function replaceDoc(doc: 'charter' | 'network', value: Charter | Network) {
  if (get().docError) { notify('The stored plan does not parse, so edits are refused. ' + get().docError); return; }
  if (doc === 'charter') set({ charter: value as Charter }); else set({ network: value as Network });
  const id = opId();
  set({ saving: get().saving + 1 });
  writeChain = writeChain.then(async () => {
    const r = await call('plan:replace', { doc, value: value as unknown as Record<string, never>, opId: id });
    set({ saving: get().saving - 1 });
    if (r.ok) {
      // Only adopt when no later edit is queued, so typing never jumps back.
      if (get().saving === 0) adoptPlan(r.value);
      else set({ plan: r.value });
    } else {
      const issues = Array.isArray(r.error.detail?.issues) ? ` (${(r.error.detail.issues as { path?: string; message?: string }[]).map((i) => `${i.path ?? ''} ${i.message ?? ''}`.trim()).join('; ')})` : '';
      notify(`Edit not kept: ${r.error.message}${issues}`);
      await refreshPlan();
    }
  });
}

export function editCharter(fn: (c: Charter) => Charter) { replaceDoc('charter', fn(get().charter)); }
export function editNetwork(fn: (n: Network) => Network) { replaceDoc('network', fn(get().network)); }

/** Wait for queued writes (tests, and before dispatch so the receipt covers the latest edit). */
export const flushWrites = () => writeChain;

/** Select a phase (Charter and Atlas share it); the network view follows. */
export function setPhase(phase: string | null) {
  if (phase === get().phase) return;
  set({ phase });
  void describe();
  const run = get().run;
  if (!run || run.state !== 'running') void lookupStored();
}
export function selectPlan(hit: Hit | null) { set({ planSelection: hit }); }

// ---------------------------------------------------------------- Check plan

export async function checkPlan() {
  await flushWrites();
  set({ checking: true });
  const phase = get().phase;
  const r = await call('plan:check', phase ? { phase } : {});
  set({ checking: false });
  if (!r.ok) { fail(r.error, 'Check plan did not run'); return; }
  set({ check: r.value });
}

// ---------------------------------------------------------------- Draft allocation

export async function draftAllocation(opts: { reuse?: boolean; timeoutMs?: number } = {}) {
  await flushWrites();
  const phase = get().phase;
  const r = await call('allocation:draft', {
    ...(phase ? { phase } : {}), ...(opts.reuse === false ? { reuse: false } : {}), ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
  });
  if (!r.ok) {
    if (r.error.code === 'NO_TARGETS') notify('Draft allocation needs at least one target you entered in the Charter for the active phase.');
    else fail(r.error, 'Draft allocation did not start');
    return;
  }
  const t = r.value;
  if (t.cached) { set({ run: fromStored(t.cached) }); notify('This plan content was allocated before; the stored result is shown.', 'info'); return; }
  set({ run: { solveId: t.solveId, receipt: t.receipt, state: 'running', stage: { done: 0, total: 0 }, latest: null, terminal: null, stored: false, cached: false, allocation: null } });
}

export async function cancelAllocation() {
  const id = get().run?.solveId;
  if (!id) return;
  const r = await call('allocation:cancel', { solveId: id });
  if (!r.ok) fail(r.error, 'Cancel failed');
}

/** Fold one `allocation` event into the current run. Events for other solves are ignored. */
export function onAllocationEvent(e: Extract<AppEvent, { type: 'allocation' }>) {
  onSideEvent(e);
  const run = get().run;
  if (!run || run.solveId !== e.solveId) {
    // A solve of the open ref this window did not start (another window, or Options) finished:
    // show its stored result if it matches the plan as it is now.
    if (e.event.type === 'final' && e.stored && e.ref === get().plan?.ref && run?.state !== 'running') void lookupStored();
    return;
  }
  set({ run: { ...applySolveEvent(run, e.event, e.stored), ...(e.allocation ? { allocation: e.allocation } : {}) } });
}

/** Pure reducer: how one solver event changes a run (unit-tested). */
export function applySolveEvent(run: Run, ev: SolveEvent, stored: boolean): Run {
  switch (ev.type) {
    case 'stage':
      return { ...run, stage: { done: ev.index, total: ev.total }, latest: ev.result ?? run.latest };
    case 'final':
      return {
        ...run,
        state: ev.outcome === 'complete' ? 'complete' : ev.reason === 'cancelled' ? 'cancelled' : 'partial',
        stage: ev.stage, latest: ev.result ?? run.latest, terminal: ev, stored,
      };
    case 'engine-error':
      return { ...run, state: 'engine-error', stage: ev.stage, terminal: ev, stored: false };
  }
}

// ---------------------------------------------------------------- forks and Options

export async function refreshForks() {
  const r = await call('fork:list');
  if (r.ok) set({ forks: r.value });
}

export async function createFork(name: string, from?: string): Promise<boolean> {
  await flushWrites();
  const r = await call('fork:create', { name, ...(from ? { from } : {}), checkout: true });
  if (!r.ok) { fail(r.error, 'Fork not created'); return false; }
  await refreshForks();
  return true;
}

export async function checkoutFork(name: string) {
  await flushWrites();
  const r = await call('fork:checkout', { name });
  if (!r.ok) fail(r.error, 'Fork not opened');
}

export async function deleteFork(name: string, discardPending = false) {
  const r = await call('fork:delete', { name, discardPending });
  if (!r.ok) fail(r.error, 'Fork not deleted');
  else await refreshForks();
}

export async function compareOptions(a: string, b: string) {
  await flushWrites();
  set({ compareRefs: [a, b] });
  const phase = get().phase;
  const r = await call('options:compare', { refs: [a, b], ...(phase ? { phase } : {}) });
  if (!r.ok) { fail(r.error, 'Options not compared'); return; }
  if (get().compareRefs?.[0] === a && get().compareRefs?.[1] === b) set({ comparison: r.value });
  void loadSidePlans([a, b]);
}

// ---------------------------------------------------------------- Options sides

/** Working plans of the two compared refs (their networks name corridors and draw the mini maps). */
export const useSides = create<{ plans: Record<string, PlanView>; solving: Record<string, string> }>(() => ({ plans: {}, solving: {} }));

export async function loadSidePlans(refs: readonly string[]) {
  const out: Record<string, PlanView> = { ...useSides.getState().plans };
  await Promise.all(refs.map(async (ref) => {
    const r = await call('plan:get', { ref });
    if (r.ok) out[ref] = r.value;
  }));
  useSides.setState({ plans: out });
}

/** Draft allocation for a compared ref (HEAD or not). The comparison refreshes when it finishes. */
export async function draftSide(ref: string) {
  await flushWrites();
  const phase = get().phase;
  const r = await call('allocation:draft', { ref, ...(phase ? { phase } : {}) });
  if (!r.ok) {
    if (r.error.code === 'NO_TARGETS') notify(`${ref}: Draft allocation needs at least one target entered in its Charter for this phase.`);
    else fail(r.error, `${ref}: Draft allocation did not start`);
    return;
  }
  if (r.value.solveId) useSides.setState({ solving: { ...useSides.getState().solving, [r.value.solveId]: ref } });
  if (r.value.solveId && get().plan?.ref === ref) {
    set({ run: { solveId: r.value.solveId, receipt: r.value.receipt, state: 'running', stage: { done: 0, total: 0 }, latest: null, terminal: null, stored: false, cached: false, allocation: null } });
  }
  const refs = get().compareRefs;
  if (!r.value.solveId && refs) void compareOptions(refs[0], refs[1]);
}

/** Called for every allocation event: a compared side finishing refreshes the comparison. */
export function onSideEvent(e: Extract<AppEvent, { type: 'allocation' }>) {
  const solving = useSides.getState().solving;
  if (!(e.solveId in solving) || e.event.type === 'stage') return;
  const next = { ...solving };
  delete next[e.solveId];
  useSides.setState({ solving: next });
  const refs = get().compareRefs;
  if (refs) void compareOptions(refs[0], refs[1]);
}
