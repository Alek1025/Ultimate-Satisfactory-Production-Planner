// Shared plan blocks: the Draft allocation receipt, Check plan findings and status chips.
// Facts only: a receipt says what was dispatched, what came back and what it rests on.
import type { ReactNode } from 'react';
import type { EvidenceTier } from '../../../src/world/types';
import { Chip, Ev } from './chips';
import { shortHash } from '../model';
import { type FindingInput, type FindingLike, asFinding, formatRate, runStatus, severityCounts, severityOf, targetsMet } from '../plan/view';
import type { Run } from '../plan-store';

const EV_TIERS: ReadonlySet<string> = new Set(['OBS', 'DER', 'INF', 'N/A']);

export function SeverityChip({ severity }: { severity: 'bad' | 'warn' | 'info' }) {
  const label = severity === 'bad' ? 'Blocks' : severity === 'warn' ? 'Limits' : 'Note';
  return <span className={`chip sev ${severity}`}>{label}</span>;
}

/** Check plan findings, grouped bad → warn → info (a fixed order, not a ranking of options). */
export function FindingsList({ findings, empty, onRef }: {
  findings: readonly FindingInput[];
  empty?: ReactNode;
  onRef?: (ref: { kind: string; id: string }) => void;
}) {
  const list: FindingLike[] = findings.map(asFinding);
  if (!list.length) return <>{empty ?? <p className="muted">No findings.</p>}</>;
  const order = { bad: 0, warn: 1, info: 2 } as const;
  const sorted = list.slice().sort((a, b) => order[severityOf(a)] - order[severityOf(b)]);
  return (
    <ul className="findings" aria-label="Findings">
      {sorted.map((f, i) => (
        <li key={`${f.code}-${i}`} className={`finding ${severityOf(f)}`}>
          <div className="row start">
            <SeverityChip severity={severityOf(f)} />
            {f.tier && EV_TIERS.has(f.tier) ? <Ev tier={f.tier as EvidenceTier} /> : null}
            <code className="muted">{f.code}</code>
          </div>
          <p>{f.message}</p>
          {onRef && f.refs?.length ? (
            <div className="row start">
              {f.refs.filter((r) => r.kind !== 'phase').map((r) => (
                <button key={`${r.kind}:${r.id}`} className="link" onClick={() => onRef(r)}>{r.kind} {r.id}</button>
              ))}
            </div>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export function FindingCounts({ findings }: { findings: readonly FindingInput[] }) {
  const c = severityCounts(findings.map(asFinding));
  return (
    <span className="row start" style={{ gap: 6 }}>
      <span className={c.bad ? 'bad num' : 'muted num'}>{c.bad} blocking</span>
      <span className={c.warn ? 'warn num' : 'muted num'}>{c.warn} limiting</span>
      <span className="muted num">{c.info} notes</span>
    </span>
  );
}

/** "Provisional" when the receipt rests on N/A facts, a partial solve or an unproven optimum. */
export function StandingChip({ run }: { run: Run }) {
  if (run.state === 'running') return <Chip tone="na">Running</Chip>;
  if (run.state === 'engine-error') return <Chip tone="bad">Engine error</Chip>;
  const standing = run.allocation?.standing ?? (run.state === 'complete' && run.latest?.provenOptimal ? null : 'provisional');
  if (standing === 'checked') return <Chip tone="ok">Checked</Chip>;
  return <span className="chip ev inf" title="Rests on unavailable facts, a partial solve, or an optimum not proven">Provisional</span>;
}

export function StageBar({ run }: { run: Run }) {
  const { done, total } = run.stage;
  const pct = total > 0 ? Math.min(100, (done / total) * 100) : 0;
  return (
    <div className="stage-bar" role="progressbar" aria-valuemin={0} aria-valuemax={total || 1} aria-valuenow={done} aria-label="Solve stages finished">
      <i style={{ width: `${pct}%` }} className={run.state === 'engine-error' ? 'bad' : run.state === 'complete' ? 'ok' : ''} />
    </div>
  );
}

/**
 * The Draft allocation receipt. "Passed" appears only when the compiler's whole-building recheck
 * passed; an LP result alone never shows it.
 */
export function Receipt({ run, planHash, actions }: { run: Run; planHash: string | null; actions?: ReactNode }) {
  const st = runStatus(run);
  const a = run.allocation;
  const met = a ? { met: a.goals.met, total: a.goals.total } : targetsMet(run.latest);
  const changed = planHash !== null && planHash !== run.receipt.planHash;
  return (
    <div className="flow receipt">
      <div className="row"><span className={st.tone === 'muted' ? 'muted' : st.tone}>{st.label}</span><StandingChip run={run} /></div>
      {run.state === 'running' || run.stage.total > 0 ? <StageBar run={run} /> : null}
      <p className="muted">
        {run.receipt.ref} · {run.receipt.phase?.name || run.receipt.phase?.id || 'active phase'} · <code title={run.receipt.fingerprint}>{shortHash(run.receipt.fingerprint)}</code>
        {run.cached ? ' · stored result' : ''}
      </p>
      {changed ? <p className="notice pad-s">The plan changed after this dispatch. These numbers belong to fingerprint <code>{shortHash(run.receipt.fingerprint)}</code>.</p> : null}
      {run.latest ? (
        <>
          <div className="row"><span>Entered targets met</span><strong className="num">{met.met} / {met.total}</strong></div>
          <div className="row">
            <span>Whole-building check</span>
            {a ? <Chip tone={a.wholeBuilding.state === 'passed' ? 'ok' : 'bad'}>{a.wholeBuilding.state === 'passed' ? 'Passed' : 'Failed'}</Chip> : <Ev tier="N/A" title="No whole-building recheck yet (runs at the end of a solve)" />}
          </div>
          <div className="row"><span>Whole buildings</span><span className="num">{(a?.wholeBuilding.wholeBuildings ?? run.latest.buildingCount).toLocaleString('en-US')}</span></div>
          <div className="row"><span>Power draw</span><span className="num">{formatRate(run.latest.power.actualMW)} MW</span></div>
          {a?.metrics.generatedMW ? <div className="row"><span>Generated in plan</span><span className="num">{formatRate(a.metrics.generatedMW)} MW</span></div> : null}
          {a?.goals.rows.some((r) => r.shortfall > 1e-6) ? (
            <table className="tbl" aria-label="Targets not met">
              <thead><tr><th>Goal</th><th className="r">Target</th><th className="r">Delivered</th></tr></thead>
              <tbody>
                {a.goals.rows.filter((r) => r.shortfall > 1e-6).map((r) => (
                  <tr key={r.id}><td>{r.item}</td><td className="r num">{formatRate(r.target)}</td><td className="r num bad">{formatRate(r.delivered)}</td></tr>
                ))}
              </tbody>
            </table>
          ) : null}
          {a?.wholeBuilding.checks.filter((c) => !c.ok).map((c) => <p key={c.name} className="bad">{c.name}: {c.detail}</p>)}
          {a?.provisional.length ? (
            <div><div className="micro">Rests on</div><ul className="list">{a.provisional.map((p, i) => <li key={i} className="muted">{p}</li>)}</ul></div>
          ) : null}
        </>
      ) : run.state === 'running' ? <p className="muted">Waiting for the first stage.</p> : null}
      {run.state === 'engine-error' ? <p className="muted">The solver process failed. This says nothing about whether the plan can be met.</p> : null}
      {actions ? <div className="actions">{actions}</div> : null}
    </div>
  );
}
