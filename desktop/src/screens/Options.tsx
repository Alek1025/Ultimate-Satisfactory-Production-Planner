// Options: two forks on the same snapshot and targets, side by side, with a factual tradeoff
// receipt. There is no ranking, score or preferred side: sides stay in the order the player chose,
// deltas are plain differences (B − A) in neutral ink, and the note says the objective order decides.
import { useEffect, useMemo, useState } from 'react';
import { AtlasCanvas } from '../atlas/AtlasCanvas';
import { CameraStore } from '../atlas/camera-store';
import { boundsOf } from '../atlas/geometry';
import type { OptionSide } from '../../../src/desktop/contract';
import type { TradeoffReceipt } from '../../../src/planning/types';
import { safeParseCharter, safeParseNetwork, emptyNetwork, type Network } from '../../../src/planning/schema';
import { Chip, Ev } from '../components/chips';
import { shortHash, snapshotLabel, mapPoints } from '../model';
import { buildOverlay, corridorFlows, corridorName, formatRate, formatSigned, sensitivityRows, tradeoffRows, unitOf, type TradeoffRow } from '../plan/view';
import { catalogNames } from '../plan/names';
import { usePlan, useSides, checkoutFork, compareOptions, createFork, deleteFork, draftSide, refreshForks } from '../plan-store';
import { useApp, go, resolvedTheme } from '../store';

const cameras = [new CameraStore(), new CameraStore()];
const LETTER = ['A', 'B'] as const;

function ForkMap({ side, network, index }: { side: OptionSide; network: Network; index: number }) {
  const world = useApp((s) => s.world);
  const theme = useApp(resolvedTheme);
  const catalog = usePlan((s) => s.catalog);
  const state = world?.state ?? null;
  const names = useMemo(() => catalogNames(catalog, state), [catalog, state]);
  const overlay = useMemo(() => buildOverlay({ network, world: state, view: null, result: side.result?.result ?? null, names }), [network, state, side.result, names]);
  const points = useMemo(() => mapPoints(state).filter((p) => overlay.contended.some((c) => c.nodeId === p.id) || network.claims.some((c) => c.node === p.id)), [state, overlay, network]);
  const bounds = useMemo(() => boundsOf([...overlay.sites, ...overlay.corridors.flatMap((c) => c.points.map(([x, y]) => ({ x, y })))]), [overlay]);
  return (
    <div className="map fork-map">
      <AtlasCanvas camera={cameras[index]!} points={points} bounds={bounds} fitKey={`${side.ref}:${side.planHash}:${bounds ? [bounds.minX, bounds.minY, bounds.maxX, bounds.maxY].map(Math.round).join(',') : 'none'}`} theme={theme} interactive={false}
        overlay={overlay} overlayLayers={{ corridors: true, sites: true, contention: true, elevation: false }} layers={{ grid: true, nodes: true }}
        label={`Fork ${LETTER[index]} network`} />
      <span className="map-key"><span className="key-plan">━ Planned corridor</span> · ▣ Site</span>
    </div>
  );
}

function SideCard({ side, index, network, rows, tradeoff }: { side: OptionSide; index: number; network: Network; rows: TradeoffRow[]; tradeoff: TradeoffReceipt | null }) {
  const solving = useSides((s) => Object.values(s.solving).includes(side.ref));
  const a = side.result?.allocation ?? null;
  const r = side.result?.result ?? null;
  const flows = corridorFlows(r);
  const totalLoad = a ? a.metrics.totalCorridorLoad : flows.size ? [...flows.values()].reduce((s, c) => s + c.totalPerMin, 0) : null;
  const mine = (row: TradeoffRow) => (index === 0 ? row.a : row.b);
  const sideRows = tradeoff ? tradeoff.rows.map((x) => ({ metric: x.metric, unit: x.unit, v: index === 0 ? x.a : x.b })) : rows.map((x) => ({ metric: x.metric, unit: x.unit, v: mine(x) }));
  return (
    <article className="panel" aria-label={`Fork ${LETTER[index]}`}>
      <div className="section-bar row">
        <div><div className="micro">{LETTER[index]} · {side.ref}@{side.revision.slice(0, 6)}{side.pending ? ` +${side.pending}` : ''}</div><h2>{side.ref}</h2></div>
        {side.result ? (a?.standing === 'checked' ? <Chip tone="ok">Checked</Chip> : <span className="chip ev inf">Provisional</span>) : <Chip tone="na">No allocation</Chip>}
      </div>
      <ForkMap side={side} network={network} index={index} />
      <div className="option-body flow">
        {side.error ? <p className="notice pad-s">{side.error.message}</p> : null}
        {r ? (
          <>
            <div className="metric-strip">
              <div className="metric"><span className="micro">Corridor load</span><strong className="big">{totalLoad === null ? '—' : formatRate(totalLoad)}<span>/min</span></strong></div>
              <div className="metric"><span className="micro">Power draw</span><strong className="big">{formatRate(r.power.actualMW)}<span> MW</span></strong></div>
              <div className="metric"><span className="micro">Whole buildings</span><strong className="big">{a?.wholeBuilding.wholeBuildings ?? r.buildingCount}</strong></div>
            </div>
            <table className="option-table" aria-label={`Fork ${LETTER[index]} facts`}><tbody>
              {network.corridors.map((c) => {
                const f = flows.get(c.id);
                return <tr key={c.id}><td>{corridorName(c)} · {c.medium}</td><td className="num">{f ? formatRate(f.totalPerMin) : '—'}{c.budgetPerMin !== null ? ` / ${formatRate(c.budgetPerMin)}` : ''} {unitOf(c.medium)}</td></tr>;
              })}
              {sideRows.filter((x) => !/load$/i.test(x.metric)).map((x) => (
                <tr key={x.metric}><td>{x.metric}</td><td className="num">{x.v === null ? <Ev tier="N/A" /> : `${formatRate(x.v)} ${x.unit}`}</td></tr>
              ))}
              <tr>
                <td>Entered targets · whole-building check</td>
                <td className={a ? (a.wholeBuilding.state === 'passed' && a.goals.met === a.goals.total ? 'ok' : 'bad') : 'muted'}>
                  {a ? `${a.goals.met}/${a.goals.total} · ${a.wholeBuilding.state === 'passed' ? 'Passed' : 'Failed'}` : 'N/A'}
                </td>
              </tr>
            </tbody></table>
          </>
        ) : <p className="muted">No stored allocation for this fork’s plan in this phase.</p>}
        <div className="rule" />
        <div className="row">
          <span>Spec fingerprint <code title={side.receipt?.fingerprint}>{side.receipt ? shortHash(side.receipt.fingerprint) : '—'}</code></span>
          <span className="actions">
            {!side.result && !side.error ? <button disabled={solving} onClick={() => void draftSide(side.ref)}>{solving ? 'Allocating…' : 'Draft allocation'}</button> : null}
            <button onClick={() => { void checkoutFork(side.ref); go('charter'); }}>Edit {LETTER[index]}</button>
          </span>
        </div>
      </div>
    </article>
  );
}

function DiffTable({ rows, tradeoff }: { rows: TradeoffRow[]; tradeoff: TradeoffReceipt | null }) {
  const list = tradeoff ? tradeoff.rows.map((r) => ({ metric: r.metric, unit: r.unit, a: r.a, b: r.b, delta: r.delta as number | null })) : rows.map((r) => ({ ...r, delta: r.a !== null && r.b !== null ? r.b - r.a : null }));
  return (
    <article className="panel">
      <div className="section-bar row"><h2>Tradeoff receipt</h2><span className="muted">{tradeoff?.note ?? 'No ranking; your objective order decides'}</span></div>
      <div className="scroll" style={{ maxHeight: 320 }}>
        <table aria-label="Tradeoff receipt">
          <thead><tr><th>Fact</th><th className="r">A</th><th className="r">B</th><th className="r">B − A</th></tr></thead>
          <tbody>
            {list.map((r) => (
              <tr key={r.metric}>
                <td>{r.metric} <span className="muted">· {r.unit}</span></td>
                <td className="r num">{r.a === null ? '—' : formatRate(r.a)}</td>
                <td className="r num">{r.b === null ? '—' : formatRate(r.b)}</td>
                <td className="r num">{r.delta === null ? '—' : formatSigned(r.delta)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </article>
  );
}

function SensitivityNotes({ sides, networks }: { sides: [OptionSide, OptionSide]; networks: [Network, Network] }) {
  const ids = [...new Set(networks.flatMap((n) => n.corridors.map((c) => c.id)))];
  const rows = ids.flatMap((id) => {
    const per = sides.map((s, i) => {
      const e = s.result?.allocation.sensitivity.find((x) => x.kind === 'corridor' && x.id === id && x.limit === 'budget')
        ?? s.result?.allocation.sensitivity.find((x) => x.kind === 'corridor' && x.id === id);
      const c = networks[i]!.corridors.find((x) => x.id === id);
      return e && c ? sensitivityRows(e, unitOf(c.medium)).slice(1).map((r) => `${r.label}: ${r.value}`).join(' · ') : null;
    });
    if (per.every((p) => p === null)) return [];
    const c = networks[0].corridors.find((x) => x.id === id) ?? networks[1].corridors.find((x) => x.id === id)!;
    return [{ id, name: corridorName(c), a: per[0], b: per[1] }];
  });
  if (!rows.length) return null;
  return (
    <article className="panel pad">
      <h2>Corridor sensitivity</h2>
      <table className="tbl" style={{ marginTop: 6 }}>
        <thead><tr><th>Corridor</th><th>A</th><th>B</th></tr></thead>
        <tbody>{rows.map((r) => <tr key={r.id}><td>{r.name}</td><td className="muted">{r.a ?? '—'}</td><td className="muted">{r.b ?? '—'}</td></tr>)}</tbody>
      </table>
    </article>
  );
}

function ForkBar() {
  const forks = usePlan((s) => s.forks);
  const plan = usePlan((s) => s.plan);
  const [name, setName] = useState('');
  return (
    <article className="panel pad flow">
      <div className="row"><h2>Forks</h2><span className="muted">What-if branches of this project</span></div>
      <table className="tbl"><tbody>
        {forks.map((f) => (
          <tr key={f.name}>
            <td>{f.head ? <strong>{f.name}</strong> : f.name}{f.head ? <span className="muted"> · open</span> : null}</td>
            <td className="num muted">{f.revision.slice(0, 7)}{f.pending ? ` +${f.pending}` : ''}</td>
            <td className="muted">{f.worldBase === plan?.worldBase ? 'same snapshot' : 'other snapshot'}</td>
            <td className="r">
              {!f.head ? <button className="link" onClick={() => void checkoutFork(f.name)}>Open</button> : null}
              {!f.head && f.name !== 'main' ? <> · <button className="link" onClick={() => void deleteFork(f.name, f.pending > 0)}>Delete</button></> : null}
            </td>
          </tr>
        ))}
      </tbody></table>
      <form className="row start" onSubmit={(e) => { e.preventDefault(); const n = name.trim(); if (n) void createFork(n).then((ok) => { if (ok) setName(''); }); }}>
        <input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="new-fork-name" aria-label="Fork name" pattern="[A-Za-z0-9][A-Za-z0-9._/\-]{0,99}" />
        <button type="submit" disabled={!name.trim()}>Fork {plan?.ref ?? 'plan'}</button>
      </form>
      <p className="muted">A fork copies the open plan, including pending edits, and opens it.</p>
    </article>
  );
}

export function Options() {
  const forks = usePlan((s) => s.forks);
  const plan = usePlan((s) => s.plan);
  const compareRefs = usePlan((s) => s.compareRefs);
  const comparison = usePlan((s) => s.comparison);
  const charter = usePlan((s) => s.charter);
  const phase = usePlan((s) => s.phase);
  const sidePlans = useSides((s) => s.plans);
  const world = useApp((s) => s.world);
  const snapshots = useApp((s) => s.snapshots);

  useEffect(() => { void refreshForks(); }, []);
  const names = forks.map((f) => f.name);
  const [a, setA] = useState<string>(compareRefs?.[0] ?? plan?.ref ?? 'main');
  const [b, setB] = useState<string>(compareRefs?.[1] ?? names.find((n) => n !== (plan?.ref ?? 'main')) ?? '');
  useEffect(() => { if (!b && names.length > 1) setB(names.find((n) => n !== a) ?? ''); }, [names.join('|')]);
  // Compare again when the phase or either side's content changes.
  const sig = `${a}|${b}|${phase}|${forks.map((f) => `${f.name}:${f.planHash}`).join(',')}`;
  useEffect(() => { if (a && b && a !== b) void compareOptions(a, b); }, [sig]);

  const sides = comparison && compareRefs?.[0] === a && compareRefs?.[1] === b ? comparison.sides : null;
  const networks = useMemo((): [Network, Network] => {
    const parse = (ref: string) => { const p = sidePlans[ref]; const n = p ? safeParseNetwork(p.network) : null; return n?.ok ? n.value : emptyNetwork(); };
    return [parse(a), parse(b)];
  }, [sidePlans, a, b]);
  const rows = useMemo(() => tradeoffRows(sides?.[0].result?.result ?? null, sides?.[1].result?.result ?? null, [...networks[0].corridors, ...networks[1].corridors.filter((c) => !networks[0].corridors.some((x) => x.id === c.id))]), [sides, networks]);
  const sameTargets = useMemo(() => {
    const t = [a, b].map((ref) => { const p = sidePlans[ref]; const c = p ? safeParseCharter(p.charter) : null; return c?.ok ? JSON.stringify(c.value.goals.map((g) => [g.item, g.site, phase ? g.cells[phase] ?? null : null])) : null; });
    return t[0] !== null && t[0] === t[1];
  }, [sidePlans, a, b, phase]);
  const targetCount = phase ? charter.goals.filter((g) => g.cells[phase]).length : 0;
  const phaseObj = charter.phases.find((p) => p.id === phase);
  const snap = snapshots.find((s) => s.id === sides?.[0].worldBase) ?? world?.snapshot ?? null;

  return (
    <main className="main options-screen">
      <div className="heading">
        <div>
          <h1>Options</h1>
          <p>
            {phaseObj ? `${phaseObj.name || phaseObj.id} · ` : ''}
            {sides ? (sameTargets ? `Same ${targetCount} target${targetCount === 1 ? '' : 's'}` : 'Different targets') : '—'}
            {snap ? ` · ${snapshotLabel(snap)}` : ''}
            {sides && !comparison?.sameWorldBase ? ' · different world snapshots' : ''}
            {' · No ranking; your objective order decides'}
          </p>
        </div>
        <div className="row start">
          <label className="row start"><span className="micro">A</span>
            <select value={a} onChange={(e) => setA(e.target.value)} aria-label="Fork A">{names.map((n) => <option key={n} value={n}>{n}</option>)}</select></label>
          <label className="row start"><span className="micro">B</span>
            <select value={b} onChange={(e) => setB(e.target.value)} aria-label="Fork B"><option value="">Choose…</option>{names.filter((n) => n !== a).map((n) => <option key={n} value={n}>{n}</option>)}</select></label>
        </div>
      </div>
      {names.length < 2 ? (
        <div className="options-empty">
          <ForkBar />
          <p className="muted">Options compares two forks. Fork the open plan, change what you want to try, then pick both here.</p>
        </div>
      ) : !b || a === b ? <p className="muted">Pick two different forks.</p> : !sides ? <p className="muted">Comparing…</p> : (
        <>
          <div className="options">
            {sides.map((s, i) => <SideCard key={s.ref} side={s} index={i} network={networks[i]!} rows={rows} tradeoff={comparison?.tradeoff ?? null} />)}
          </div>
          <div className="shared-notes option-note">
            <DiffTable rows={rows} tradeoff={comparison?.tradeoff ?? null} />
            <div className="flow">
              <SensitivityNotes sides={sides} networks={networks} />
              <ForkBar />
            </div>
          </div>
        </>
      )}
    </main>
  );
}
