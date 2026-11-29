// Atlas on the plain coordinate grid: nodes and wells from the selected world snapshot, and the
// player's plan on top of them: black-box sites, corridors drawn with budget-width strokes, tier
// detents on each budget, contended nodes, elevation flags, sensitivity from the last Draft
// allocation, and a phase scrubber linked to the Charter's phases.
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { AtlasCanvas, type MapTool } from '../atlas/AtlasCanvas';
import { atlasCamera } from '../atlas/camera-store';
import { resourceColor } from '../atlas/resource-color';
import { DEFAULT_OVERLAY_LAYERS, type Layers } from '../atlas/render';
import type { Hit, OverlayLayers } from '../atlas/plan-layer';
import type { Pt } from '../atlas/plan-geometry';
import { Chip, Conflict, Ev, LayerChip } from '../components/chips';
import { Dial } from '../components/Dial';
import { FindingsList, Receipt } from '../components/plan';
import { FIELD_LABEL, KIND_LABEL, formatFieldValue, formatMetres, mapPoints, nodeTitle } from '../model';
import { NODE_FIELDS, type WorldNode, type WorldState } from '../../../src/world/types';
import type { Corridor, Site } from '../../../src/planning/schema';
import {
  buildOverlay, corridorFlows, corridorName, elevationOf, findingsFor, formatRate, inPhase, nameOf, nextId, phaseLabel,
  sensitivityRows, siteName, siteNodes, siteResult, unitOf, type FindingLike, asFinding,
} from '../plan/view';
import { catalogNames } from '../plan/names';
import { usePlan, editCharter, editNetwork, selectPlan, setPhase } from '../plan-store';
import { useApp, go, resolvedTheme, select, setResourceFilter, toast } from '../store';

function Marker({ kind, fill, dash }: { kind: 'diamond' | 'ring' | 'tri'; fill?: boolean; dash?: string }) {
  const style = { fill: fill ? 'var(--ink)' : 'var(--bg)', stroke: dash === 'faint' ? 'var(--muted)' : 'var(--ink)', strokeWidth: 1.5, strokeDasharray: dash === 'faint' ? '1.5 2.5' : dash };
  return (
    <svg className="legend-mark" viewBox="0 0 40 18" aria-hidden="true">
      {kind === 'diamond' ? <path d="M20 2l7 7-7 7-7-7z" style={style} /> : kind === 'ring' ? <circle cx="20" cy="9" r="6.5" style={style} /> : <path d="M20 2l7 12.6h-14z" style={style} />}
    </svg>
  );
}

function LayersCard({ layers, onChange, plan, onPlan, hasNodes }: {
  layers: Layers; onChange: (l: Layers) => void; plan: OverlayLayers; onPlan: (l: OverlayLayers) => void; hasNodes: boolean;
}) {
  const box = (label: string, checked: boolean, on: (v: boolean) => void, disabled = false) => (
    <label><input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => on(e.target.checked)} />{label}</label>
  );
  return (
    <div className="map-card" style={{ width: 220 }}>
      <div className="micro">Layers</div>
      {box('Coordinate grid', layers.grid, (v) => onChange({ ...layers, grid: v }))}
      {box('Nodes & wells', layers.nodes, (v) => onChange({ ...layers, nodes: v }), !hasNodes)}
      {box('Sites', plan.sites, (v) => onPlan({ ...plan, sites: v }))}
      {box('Corridors', plan.corridors, (v) => onPlan({ ...plan, corridors: v }))}
      {box('Contention', plan.contention, (v) => onPlan({ ...plan, contention: v }))}
      {box('Elevation flags', plan.elevation, (v) => onPlan({ ...plan, elevation: v }))}
      <label className="muted" title="Terrain is a stretch goal"><input type="checkbox" disabled />Terrain <span style={{ marginLeft: 'auto' }}><Ev tier="N/A" /></span></label>
      <label className="muted" title="Live telemetry comes after M3"><input type="checkbox" disabled />Telemetry <span className="micro" style={{ marginLeft: 'auto' }}>off</span></label>
    </div>
  );
}

function LegendCard() {
  return (
    <div className="map-card" style={{ right: 12, top: 12, width: 212 }}>
      <div className="micro">Legend · width ∝ budget</div>
      <div className="row"><svg className="legend-mark" viewBox="0 0 40 14" aria-hidden="true"><path d="M2 7H38" style={{ stroke: 'var(--ink)', strokeWidth: 6, strokeLinecap: 'round' }} /></svg>Belt corridor</div>
      <div className="row"><svg className="legend-mark" viewBox="0 0 40 14" aria-hidden="true"><path d="M2 7H38" style={{ stroke: 'var(--accent)', strokeWidth: 9 }} /><path d="M2 7H38" style={{ stroke: 'var(--bg)', strokeWidth: 4.5 }} /></svg>Pipe corridor</div>
      <div className="row"><svg className="legend-mark" viewBox="0 0 40 14" aria-hidden="true"><path d="M2 7H38" style={{ stroke: 'var(--bad)', strokeWidth: 5, strokeLinecap: 'round' }} /></svg>Over budget or cap</div>
      <div className="row"><Marker kind="diamond" fill />Pure</div>
      <div className="row"><Marker kind="diamond" />Normal</div>
      <div className="row"><Marker kind="diamond" dash="2 2" />Impure</div>
      <div className="row"><Marker kind="diamond" dash="faint" />Purity N/A</div>
      <div className="row"><Marker kind="ring" />Well core</div>
      <div className="row"><Marker kind="tri" />Geyser</div>
      <div className="row"><svg className="legend-mark" viewBox="0 0 40 18" aria-hidden="true"><circle cx="20" cy="9" r="7" style={{ fill: 'none', stroke: 'var(--warn)', strokeWidth: 2, strokeDasharray: '4 3' }} /></svg>Contended node</div>
      <div className="row"><svg className="legend-mark" viewBox="0 0 40 18" aria-hidden="true"><path d="M14 4l5 9h-10zM30 14l5-9h-10z" style={{ fill: 'var(--warn)' }} /></svg>High · underground</div>
    </div>
  );
}

// ---------------------------------------------------------------- tools

type Tool = null | { kind: 'site'; moving?: string } | { kind: 'corridor'; medium: 'belt' | 'pipe'; from: string | null; waypoints: Pt[] };

function ToolsCard({ tool, setTool, hasSites }: { tool: Tool; setTool: (t: Tool) => void; hasSites: boolean }) {
  return (
    <div className="map-card" style={{ width: 220 }}>
      <div className="micro">Plan</div>
      <div className="actions" style={{ marginTop: 6 }}>
        <button aria-pressed={tool?.kind === 'site'} onClick={() => setTool(tool?.kind === 'site' ? null : { kind: 'site' })}>Place site</button>
        <button aria-pressed={tool?.kind === 'corridor' && tool.medium === 'belt'} disabled={!hasSites} title={hasSites ? undefined : 'Corridors run between sites'}
          onClick={() => setTool(tool?.kind === 'corridor' && tool.medium === 'belt' ? null : { kind: 'corridor', medium: 'belt', from: null, waypoints: [] })}>Belt</button>
        <button aria-pressed={tool?.kind === 'corridor' && tool.medium === 'pipe'} disabled={!hasSites} title={hasSites ? undefined : 'Corridors run between sites'}
          onClick={() => setTool(tool?.kind === 'corridor' && tool.medium === 'pipe' ? null : { kind: 'corridor', medium: 'pipe', from: null, waypoints: [] })}>Pipe</button>
      </div>
      {tool ? (
        <p className="muted tool-hint">
          {tool.kind === 'site' ? (tool.moving ? 'Click the new position for this site. Escape stops.' : 'Click the map to place a site. A click on a node uses its position. Escape stops.')
            : !tool.from ? `Click the site this ${tool.medium} starts at.`
            : `Click to add bends, then click the end site. ${tool.waypoints.length} bend${tool.waypoints.length === 1 ? '' : 's'}. Escape stops.`}
        </p>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------- phase scrubber

function PhaseScrubber() {
  const charter = usePlan((s) => s.charter);
  const phase = usePlan((s) => s.phase);
  const plan = usePlan((s) => s.plan);
  const catalog = usePlan((s) => s.catalog);
  const world = useApp((s) => s.world);
  const names = useMemo(() => catalogNames(catalog, world?.state ?? null), [catalog, world]);
  const idx = Math.max(0, charter.phases.findIndex((p) => p.id === phase));
  const step = (d: number) => { const p = charter.phases[idx + d]; if (p) setPhase(p.id); };
  return (
    <div className="scrub" role="group" aria-label="Phase">
      <div>
        <div className="micro">Phase</div>
        <div><b className="num">{idx + 1} of {charter.phases.length}</b> <span className="muted num">· {plan ? `${plan.ref}@${plan.base.slice(0, 6)}` : '—'}</span></div>
      </div>
      <div className="track" role="tablist" aria-label="Phases">
        {charter.phases.map((p, i) => {
          const goals = charter.goals.filter((g) => g.cells[p.id]);
          const first = goals[0];
          const cell = first?.cells[p.id];
          const summary = first ? `${nameOf(names, first.item)} ${cell && 'rate' in cell ? `${formatRate(cell.rate)}/min` : 'max'}${goals.length > 1 ? ` · +${goals.length - 1}` : ''}` : 'no goals entered';
          return (
            <button key={p.id} role="tab" aria-selected={p.id === phase} className={`ph${p.id === phase ? ' on' : ''}`} onClick={() => setPhase(p.id)}>
              <span className="micro">{phaseLabel(p, i)}</span>
              <span className="muted ph-sum">{summary}</span>
            </button>
          );
        })}
      </div>
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button className="icon" aria-label="Previous phase" disabled={idx <= 0} onClick={() => step(-1)}>◀</button>
        <button className="icon" aria-label="Next phase" disabled={idx >= charter.phases.length - 1} onClick={() => step(1)}>▶</button>
        <button className="link" onClick={() => go('charter')}>Goals in Charter</button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- inspectors

function Sensitivity({ kind, id, unit }: { kind: string; id: string; unit: string }) {
  const run = usePlan((s) => s.run);
  const entries = (run?.allocation?.sensitivity ?? []).filter((e) => e.kind === kind && e.id === id);
  return (
    <div className="sec">
      <div className="sh"><span className="micro">Sensitivity</span>{run ? <span className="num muted" title={`Last Draft allocation, fingerprint ${run.receipt.fingerprint}`}>last allocation {run.receipt.fingerprint.slice(0, 4)}…</span> : null}</div>
      {entries.length ? (
        <table className="tbl"><tbody>
          {entries.flatMap((e) => sensitivityRows(e, unit).map((r, i) => (
            <tr key={`${e.limit}-${i}`}><td className={r.tone === 'muted' ? 'muted' : undefined}>{r.label}</td><td className="r num">{r.value}</td></tr>
          )))}
        </tbody></table>
      ) : <p className="muted">{run?.allocation ? 'The allocation has no limit row for this.' : 'No finished Draft allocation for this phase.'}</p>}
    </div>
  );
}

function PlanFindings({ kind, id }: { kind: string; id: string }) {
  const check = usePlan((s) => s.check);
  const view = usePlan((s) => s.view);
  const all: FindingLike[] = [...(view?.findings ?? []), ...(check?.findings ?? [])].map(asFinding);
  const seen = new Set<string>();
  const mine = findingsFor(all, kind, id).filter((f) => { const k = `${f.code}|${f.message}`; if (seen.has(k)) return false; seen.add(k); return true; });
  if (!mine.length) return null;
  return <div className="sec"><div className="sh"><span className="micro">Findings</span><span className="num muted">{mine.length}</span></div><FindingsList findings={mine} /></div>;
}

function TextField({ value, label, onCommit, className }: { value: string; label: string; onCommit: (v: string) => void; className?: string }) {
  return (
    <input type="text" className={className} aria-label={label} defaultValue={value} key={value}
      onBlur={(e) => { if (e.target.value !== value) onCommit(e.target.value); }}
      onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') { (e.target as HTMLInputElement).value = value; (e.target as HTMLInputElement).blur(); } }} />
  );
}

function NumberInput({ value, label, onCommit, min = 0, step = 1, placeholder }: { value: number | null; label: string; onCommit: (v: number | null) => void; min?: number; step?: number; placeholder?: string }) {
  return (
    <input type="number" className="num small-num" aria-label={label} min={min} step={step} placeholder={placeholder ?? '—'}
      defaultValue={value ?? ''} key={String(value)}
      onBlur={(e) => { const t = e.target.value.trim(); const n = t === '' ? null : Number(t); if ((n === null || (Number.isFinite(n) && n >= min)) && n !== value) onCommit(n); }}
      onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} />
  );
}

function ExcludeButton({ kind, id }: { kind: 'node' | 'site' | 'corridor'; id: string }) {
  const phase = usePlan((s) => s.phase);
  const exclusions = usePlan((s) => s.charter.exclusions);
  const here = inPhase(exclusions, phase).find((e) => e.kind === kind && e.target === id);
  if (here) {
    return <button onClick={() => editCharter((c) => ({ ...c, exclusions: c.exclusions.filter((x) => x.id !== here.id) }))}>Remove exclusion{here.phase === null ? ' (every phase)' : ''}</button>;
  }
  return <button onClick={() => editCharter((c) => ({ ...c, exclusions: [...c.exclusions, { id: nextId('x', c.exclusions.map((x) => x.id)), phase, kind, target: id, note: null }] }))}>Exclude in this phase</button>;
}

function CorridorInspector({ c, names }: { c: Corridor; names: ReadonlyMap<string, string> }) {
  const network = usePlan((s) => s.network);
  const view = usePlan((s) => s.view);
  const run = usePlan((s) => s.run);
  const catalog = usePlan((s) => s.catalog);
  const v = view?.corridors.find((x) => x.id === c.id) ?? null;
  const flow = corridorFlows(run?.latest ?? null).get(c.id) ?? null;
  const unit = unitOf(c.medium);
  const cap = v?.capPerMin ?? flow?.capPerMin ?? null;
  const detents = (v?.detents ?? []).map((d) => ({ rate: d.ratePerMin, label: `${d.lines > 1 ? `${d.lines}×` : ''}${shortTier(nameOf(names, d.transport))} ${formatRate(d.ratePerMin)}` }));
  const set = (patch: Partial<Corridor>) => editNetwork((n) => ({ ...n, corridors: n.corridors.map((x) => (x.id === c.id ? { ...x, ...patch } : x)) }));
  const tiers = (catalog?.transports ?? []).filter((t) => t.medium === c.medium).sort((a, b) => a.ratePerMin - b.ratePerMin);
  const headroom = flow && c.budgetPerMin !== null ? c.budgetPerMin - flow.totalPerMin : null;
  return (
    <aside className="inspector" aria-label="Corridor inspection">
      <div className="ih">
        <div className="micro">Corridor · {c.medium === 'pipe' ? 'Pipe' : 'Belt'} · {c.id}</div>
        <TextField className="title-input" label="Corridor name" value={c.name} onCommit={(name) => set({ name })} />
        <div className="row start">
          <span>{siteName(network, c.from)} → {siteName(network, c.to)}{c.bidirectional ? ' (both ways)' : ''}</span>
          {v ? <span className="num muted">{v.lengthM !== null ? `${formatRate(v.lengthM / 1000, 2)} km` : 'length'}</span> : null}
          {v ? <Ev tier={v.lengthTier} /> : null}
          <span className="muted">{c.waypoints.length} bend{c.waypoints.length === 1 ? '' : 's'}</span>
        </div>
      </div>
      <div className="sec">
        <div className="sh"><span className="micro">Throughput budget</span><span className="muted">drag needle or type</span></div>
        <div className="row" style={{ flexWrap: 'nowrap', gap: 14 }}>
          <Dial label={`${corridorName(c)} budget`} budget={c.budgetPerMin} cap={cap} load={flow?.totalPerMin ?? null} detents={detents} unit={unit} onChange={(b) => set({ budgetPerMin: b })} />
          <div className="flow" style={{ gap: 6 }}>
            <div className="big num">{c.budgetPerMin === null ? '—' : formatRate(c.budgetPerMin)}</div>
            <div className="muted">{c.budgetPerMin === null ? 'no budget · cap only' : `${unit} budget`}</div>
            <div className="row start" style={{ gap: 4 }}>
              <NumberInput label="Budget" value={c.budgetPerMin} placeholder="cap only" onCommit={(b) => set({ budgetPerMin: b })} />
              {c.budgetPerMin !== null ? <button className="icon ghost" aria-label="Clear budget" title="Cap only" onClick={() => set({ budgetPerMin: null })}>×</button> : null}
            </div>
            <div>Cap <b className="num">{cap === null ? '—' : formatRate(cap)}</b> {v?.transport ? <span className="muted">{shortTier(nameOf(names, v.transport.id))}{c.lines > 1 ? ` × ${c.lines}` : ''}</span> : <Ev tier="N/A" title={view ? 'No belt or pipe tier is known' : 'The Engine has not described the network'} />}</div>
          </div>
        </div>
        {c.budgetPerMin !== null && cap !== null && c.budgetPerMin > cap ? <p className="bad">Budget is above the hardware cap of {formatRate(cap)} {unit}.</p> : null}
      </div>
      <div className="sec">
        <div className="sh"><span className="micro">Hardware</span></div>
        <dl>
          <dt>Tier</dt>
          <dd>
            <select value={c.transport ?? ''} aria-label="Tier" onChange={(e) => set({ transport: e.target.value || null })}>
              <option value="">Fastest unlocked</option>
              {tiers.map((t) => <option key={t.id} value={t.id}>{t.name ?? nameOf(names, t.id)} · {formatRate(t.ratePerMin)}{t.unlocked === false ? ' · locked' : ''}</option>)}
              {c.transport && !tiers.some((t) => t.id === c.transport) ? <option value={c.transport}>{nameOf(names, c.transport)}</option> : null}
            </select>
          </dd>
          <dt>Parallel lines</dt><dd><NumberInput label="Parallel lines" value={c.lines} min={1} onCommit={(n) => set({ lines: Math.max(1, Math.min(64, Math.round(n ?? 1))) })} /></dd>
          <dt>Direction</dt><dd><label><input type="checkbox" checked={c.bidirectional} onChange={(e) => set({ bidirectional: e.target.checked })} /> both ways</label></dd>
          <dt>Carries</dt><dd>{c.items === null ? <span className="muted">any {c.medium === 'pipe' ? 'fluid' : 'solid'}</span> : c.items.map((i) => nameOf(names, i)).join(', ')}</dd>
        </dl>
      </div>
      <div className="sec">
        <div className="sh"><span className="micro">Load · budget · cap (this phase)</span>{headroom !== null ? <span className={headroom < -1e-6 ? 'bad' : 'ok'}>{headroom < -1e-6 ? `Over budget by ${formatRate(-headroom)}` : `Headroom ${formatRate(headroom)}`}</span> : null}</div>
        {flow ? (
          <>
            <Bar label="Load" value={flow.totalPerMin} max={Math.max(cap ?? 0, c.budgetPerMin ?? 0, flow.totalPerMin, 1)} tone="accent" chip={<Ev tier="DER" />} />
            {c.budgetPerMin !== null ? <Bar label="Budget" value={c.budgetPerMin} max={Math.max(cap ?? 0, c.budgetPerMin, flow.totalPerMin, 1)} tone="plan" chip={<span className="chip layer">Player</span>} /> : null}
            {cap !== null ? <Bar label="Cap" value={cap} max={Math.max(cap, c.budgetPerMin ?? 0, flow.totalPerMin, 1)} tone="muted" chip={<span className="chip layer">Docs</span>} /> : null}
            <table className="tbl" aria-label="Items on this corridor">
              <tbody>
                {flow.flows.filter((f) => f.ratePerMin > 1e-9).map((f) => (
                  <tr key={`${f.item}-${f.direction}`}><td>{nameOf(names, f.item)}</td><td className="muted">{f.direction === 'reverse' ? '← reverse' : '→'}</td><td className="r num">{formatRate(f.ratePerMin)} {unit}</td></tr>
                ))}
              </tbody>
            </table>
          </>
        ) : <p className="muted">{run ? 'The last allocation carries nothing on this corridor, or predates it.' : 'No Draft allocation yet; load is unknown.'}</p>}
      </div>
      <Sensitivity kind="corridor" id={c.id} unit={unit} />
      <PlanFindings kind="corridor" id={c.id} />
      <div className="sec">
        <div className="actions">
          <ExcludeButton kind="corridor" id={c.id} />
          {c.waypoints.length ? <button onClick={() => set({ waypoints: [] })}>Straighten</button> : null}
          <button className="danger" onClick={() => { editNetwork((n) => ({ ...n, corridors: n.corridors.filter((x) => x.id !== c.id) })); selectPlan(null); }}>Delete corridor</button>
        </div>
      </div>
    </aside>
  );
}

const shortTier = (n: string) => n.replace(/^Conveyor Belt /i, '').replace(/^Pipeline /i, 'Pipe ');

function Bar({ label, value, max, tone, chip }: { label: string; value: number; max: number; tone: 'accent' | 'plan' | 'muted' | 'ok'; chip?: ReactNode }) {
  return (
    <div className="brow">
      <span>{label}</span>
      <div className="bar"><i style={{ width: `${Math.min(100, (value / max) * 100)}%`, background: `var(--${tone})` }} /></div>
      <span className="num">{formatRate(value)} {chip}</span>
    </div>
  );
}

function SiteInspector({ s, names, onMove }: { s: Site; names: ReadonlyMap<string, string>; onMove: () => void }) {
  const network = usePlan((s2) => s2.network);
  const charter = usePlan((s2) => s2.charter);
  const view = usePlan((s2) => s2.view);
  const run = usePlan((s2) => s2.run);
  const phase = usePlan((s2) => s2.phase);
  const set = (patch: Partial<Site>) => editNetwork((n) => ({ ...n, sites: n.sites.map((x) => (x.id === s.id ? { ...x, ...patch } : x)) }));
  const corridors = network.corridors.filter((c) => c.from === s.id || c.to === s.id);
  const flows = corridorFlows(run?.latest ?? null);
  const vs = view?.sites.find((x) => x.id === s.id);
  const circuit = vs?.circuit ? view?.circuits.find((c) => c.id === vs.circuit) : null;
  const claimed = (view?.nodes ?? []).filter((n) => n.candidates.includes(s.id));
  const lines = (run?.latest?.buildings ?? []).filter((b) => b.site === s.id);
  const sr = siteResult(run?.latest ?? null, s.id);
  const worked = siteNodes(run?.latest ?? null, s.id);
  const goals = charter.goals.filter((g) => g.site === s.id);
  return (
    <aside className="inspector" aria-label="Site inspection">
      <div className="ih">
        <div className="micro">Site · Black box · {s.id}</div>
        <TextField className="title-input" label="Site name" value={s.name} onCommit={(name) => set({ name })} />
        <div className="row start">
          <span className="chip layer">Manual</span>
          <span className="muted">Contents not modelled</span>
          {s.position ? <span className="num muted">{formatMetres(s.position[0])} / {formatMetres(s.position[1])} m</span> : <Ev tier="N/A" title="Not placed" />}
          {vs?.excluded ? <Chip tone="na">Excluded this phase</Chip> : null}
        </div>
      </div>
      <div className="sec">
        <div className="sh"><span className="micro">Corridors</span><span className="num muted">{corridors.length}</span></div>
        {corridors.length ? (
          <table className="tbl"><tbody>
            {corridors.map((c) => {
              const f = flows.get(c.id);
              return (
                <tr key={c.id}>
                  <td className="accent">{c.from === s.id ? 'OUT' : 'IN'}</td>
                  <td><button className="link" onClick={() => selectPlan({ kind: 'corridor', id: c.id })}>{corridorName(c)}</button> <span className="muted">{c.medium}</span></td>
                  <td className="muted">{c.from === s.id ? `to ${siteName(network, c.to)}` : `from ${siteName(network, c.from)}`}</td>
                  <td className="r num">{f ? formatRate(f.totalPerMin) : '—'}{c.budgetPerMin !== null ? ` / ${formatRate(c.budgetPerMin)}` : ''}</td>
                </tr>
              );
            })}
          </tbody></table>
        ) : <p className="muted">No corridors. Draw one with Belt or Pipe.</p>}
      </div>
      {sr ? (
        <div className="sec">
          <div className="sh"><span className="micro">Ports · last Draft allocation</span><span className="muted num">{sr.buildings} buildings · {formatRate(sr.powerMW)} MW</span></div>
          <table className="tbl" aria-label="Site ports"><tbody>
            {sr.imports.map((x) => <tr key={`in-${x.item}`}><td className="accent">IN</td><td>{nameOf(names, x.item)}</td><td className="r num">{formatRate(x.ratePerMin)}</td><td><Ev tier="DER" /></td></tr>)}
            {sr.exports.map((x) => <tr key={`out-${x.item}`}><td className="ok">OUT</td><td>{nameOf(names, x.item)}</td><td className="r num">{formatRate(x.ratePerMin)}</td><td><Ev tier="DER" /></td></tr>)}
            {sr.delivered.map((x) => <tr key={`d-${x.item}`}><td className="muted">GOAL</td><td>{nameOf(names, x.item)}</td><td className="r num">{formatRate(x.ratePerMin)}</td><td><Ev tier="DER" /></td></tr>)}
            {sr.surplus.filter((x) => x.ratePerMin > 1e-6).map((x) => <tr key={`s-${x.item}`}><td className="muted">SPARE</td><td>{nameOf(names, x.item)}</td><td className="r num">{formatRate(x.ratePerMin)}</td><td><Ev tier="DER" /></td></tr>)}
          </tbody></table>
          {worked.length ? (
            <table className="tbl" aria-label="Nodes worked" style={{ marginTop: 6 }}><tbody>
              {worked.map((n) => <tr key={n.id}><td><button className="link" onClick={() => { selectPlan(null); select({ kind: 'node', id: n.id }); }}>{n.id}</button></td><td>{nameOf(names, n.resource)}</td><td className="r num">{formatRate(n.ratePerMin)} @{Math.round(n.clockEach * 100)}%</td></tr>)}
            </tbody></table>
          ) : null}
        </div>
      ) : null}
      {lines.length ? (
        <div className="sec">
          <div className="sh"><span className="micro">Buildings declared by the allocation</span><Ev tier="DER" /></div>
          <table className="tbl"><tbody>
            {lines.map((b, i) => <tr key={i}><td>{nameOf(names, b.recipe)}</td><td className="muted">{nameOf(names, b.building)}</td><td className="r num">{b.count}</td></tr>)}
          </tbody></table>
        </div>
      ) : null}
      {goals.length ? (
        <div className="sec">
          <div className="sh"><span className="micro">Phase deliveries (entered)</span><span className="muted">per min</span></div>
          <table className="tbl">
            <thead><tr><th>Phase</th>{goals.map((g) => <th key={g.id} className="r">{nameOf(names, g.item)}</th>)}</tr></thead>
            <tbody>
              {charter.phases.map((p, i) => (
                <tr key={p.id} className={p.id === phase ? 'here' : undefined}>
                  <td>{phaseLabel(p, i)}</td>
                  {goals.map((g) => { const cell = g.cells[p.id]; return <td key={g.id} className={`r num${cell ? '' : ' muted'}`}>{cell ? ('rate' in cell ? formatRate(cell.rate) : 'max') : '—'}</td>; })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      <div className="sec">
        <div className="sh"><span className="micro">Nodes it may work (this phase)</span><span className="num muted">{view ? claimed.length : '—'}</span></div>
        <dl>
          <dt>Claim radius</dt>
          <dd className="row start" style={{ justifyContent: 'flex-end', gap: 4 }}><NumberInput label="Claim radius (m)" value={s.claimRadiusM} placeholder="claims only" onCommit={(r) => set({ claimRadiusM: r && r > 0 ? r : null })} /><span className="muted">m</span></dd>
          <dt>Water Extractors</dt><dd><label><input type="checkbox" checked={s.water} onChange={(e) => set({ water: e.target.checked })} /> allowed</label></dd>
        </dl>
        {claimed.length ? (
          <table className="tbl" style={{ marginTop: 6 }}><tbody>
            {claimed.slice(0, 12).map((n) => (
              <tr key={n.id}>
                <td><button className="link" onClick={() => { selectPlan(null); select({ kind: 'node', id: n.id }); }}>{n.id}</button></td>
                <td>{n.resource ? nameOf(names, n.resource) : <span className="muted">unknown</span>}</td>
                <td>{n.contended ? <span className="chip conflict" style={{ borderStyle: 'dashed' }}>Contended</span> : n.excluded ? <Chip tone="na">Excluded</Chip> : null}</td>
              </tr>
            ))}
          </tbody></table>
        ) : <p className="muted">{view ? 'No node is in its claim radius or claimed for it.' : 'Node candidates are unavailable until the Engine describes the network.'}</p>}
        {claimed.length > 12 ? <p className="muted">+{claimed.length - 12} more</p> : null}
      </div>
      {circuit ? (
        <div className="sec">
          <div className="sh"><span className="micro">Power circuit</span><span className="num">{circuit.id}</span></div>
          <p>{circuit.fuelBound ? 'Fuel-bound: generator fuel has to reach its site through the network.' : 'Not fuel-bound.'}</p>
          <dl>
            <dt>Rated (declared generators)</dt><dd className="num">{circuit.ratedMW === null ? 'unlimited count' : `${formatRate(circuit.ratedMW)} MW`}</dd>
            <dt>External supply</dt><dd className="num">{formatRate(circuit.externalMW)} MW</dd>
            <dt>Sites</dt><dd>{circuit.sites.map((x) => siteName(network, x)).join(', ')}</dd>
          </dl>
        </div>
      ) : null}
      <Sensitivity kind="circuit" id={vs?.circuit ?? ''} unit="MW" />
      <PlanFindings kind="site" id={s.id} />
      <div className="sec">
        <div className="actions">
          <button onClick={onMove}>Move</button>
          <ExcludeButton kind="site" id={s.id} />
          <button className="danger" onClick={() => {
            editNetwork((n) => ({
              ...n, sites: n.sites.filter((x) => x.id !== s.id), corridors: n.corridors.filter((c) => c.from !== s.id && c.to !== s.id),
              claims: n.claims.filter((c) => c.site !== s.id), circuits: n.circuits.map((c) => ({ ...c, sites: c.sites.filter((x) => x !== s.id), generators: c.generators.filter((g) => g.site !== s.id) })),
            }));
            selectPlan(null);
          }}>Delete site</button>
        </div>
        {corridors.length ? <p className="muted" style={{ marginTop: 6 }}>Deleting the site also deletes its {corridors.length} corridor{corridors.length === 1 ? '' : 's'} and claims.</p> : null}
      </div>
    </aside>
  );
}

function NodeInspector({ node, world, names }: { node: WorldNode; world: WorldState; names: Map<string, string> }) {
  const network = usePlan((s) => s.network);
  const view = usePlan((s) => s.view);
  const [claimSite, setClaimSite] = useState('');
  const satellites = node.kind === 'well-core' ? world.nodes.filter((n) => n.wellCore === node.id) : [];
  const nv = view?.nodes.find((n) => n.id === node.id) ?? null;
  const flag = nv ? nv.elevation.flag : elevationOf(node.position?.[2] ?? null, network.elevation);
  const claims = network.claims.filter((c) => c.node === node.id);
  return (
    <aside className="inspector" aria-label="Node inspection">
      <div className="ih">
        <div className="micro">{node.kind ? KIND_LABEL[node.kind] ?? node.kind : 'Node'} · {node.id}</div>
        <h2>{nodeTitle(node, names).split(' · ')[0]}{node.purity ? ` · ${formatFieldValue('purity', node.purity)}` : ''}</h2>
        <div className="row start">
          <LayerChip layer={node.provenance.purity.layer} /><Ev tier={node.evidence.purity} />
          {node.inSave === false ? <Chip tone="na">Not in this save</Chip> : null}
          {flag ? <span className="chip conflict">{flag === 'high' ? 'Very high' : 'Underground'}</span> : null}
          {nv?.contended ? <span className="chip conflict" style={{ borderStyle: 'dashed' }}>Contended</span> : null}
        </div>
      </div>
      <div className="sec">
        <div className="sh"><span className="micro">Fields</span><span className="muted">effective value · layer · evidence</span></div>
        <table className="tbl" aria-label="Node fields">
          <tbody>
            {NODE_FIELDS.map((f) => {
              const p = node.provenance[f];
              const v = (node as unknown as Record<string, Parameters<typeof formatFieldValue>[1]>)[f] ?? null;
              return (
                <tr key={f}>
                  <td className="muted">{FIELD_LABEL[f]}</td>
                  <td className={f === 'position' ? 'num' : undefined} style={{ overflowWrap: 'anywhere' }}>
                    {f === 'wellCore' && node.wellCore
                      ? <button className="link" onClick={() => select({ kind: 'node', id: node.wellCore! })}>{node.wellCore}</button>
                      : p.tier === 'N/A' ? <span className="muted">—</span> : formatFieldValue(f, v, names)}
                    {p.conflict ? <> <Conflict /></> : null}
                  </td>
                  <td><LayerChip layer={p.layer} /></td>
                  <td className="r"><Ev tier={p.tier} /></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {node.resource === null && (node.kind === 'resource-node' || node.kind === 'well-satellite') ? (
        <div className="sec">
          <p>{world.provenance.snapshot.catalogSha256
            ? 'The imported CatalogPack has no resource for this node.'
            : 'This save does not record the resource for this node. Import the save with an Update 1.2 CatalogPack to load its default resource.'}</p>
        </div>
      ) : null}
      {node.kind === 'resource-node' || node.kind === 'well-satellite' ? (
        <div className="sec">
          <div className="sh"><span className="micro">Plan · this phase</span>{nv ? <span className="muted num">{nv.candidates.length} candidate site{nv.candidates.length === 1 ? '' : 's'}</span> : null}</div>
          {nv?.candidates.length ? <p>{nv.contended ? 'Contended: ' : 'May be worked by '}{nv.candidates.map((x) => siteName(network, x)).join(', ')}.</p> : <p className="muted">{nv ? 'No site may work this node in this phase.' : 'Candidate sites are unavailable until the Engine describes the network.'}</p>}
          {nv?.excluded ? <p className="muted">Excluded in this phase.</p> : null}
          {flag ? <p className="muted">Flagged {flag === 'high' ? 'very high' : 'underground'} from its own Z ({node.position ? formatMetres(node.position[2]) : '—'} m; thresholds {network.elevation.undergroundBelowM} / +{network.elevation.highAboveM} m).</p> : null}
          {claims.map((c) => (
            <div key={c.site} className="row"><span>Claimed for {siteName(network, c.site)}</span>
              <button className="icon ghost" aria-label="Remove claim" onClick={() => editNetwork((n) => ({ ...n, claims: n.claims.filter((x) => !(x.node === node.id && x.site === c.site)) }))}>×</button></div>
          ))}
          {network.sites.length ? (
            <form className="row start" style={{ marginTop: 6 }} onSubmit={(e) => { e.preventDefault(); if (!claimSite) return; editNetwork((n) => ({ ...n, claims: [...n.claims.filter((x) => !(x.node === node.id && x.site === claimSite)), { node: node.id, site: claimSite }] })); setClaimSite(''); }}>
              <select value={claimSite} onChange={(e) => setClaimSite(e.target.value)} aria-label="Claim for site">
                <option value="">Claim for site…</option>
                {network.sites.map((s) => <option key={s.id} value={s.id}>{s.name || s.id}</option>)}
              </select>
              <button type="submit" disabled={!claimSite}>Claim</button>
              <ExcludeButton kind="node" id={node.id} />
            </form>
          ) : <div className="actions"><ExcludeButton kind="node" id={node.id} /></div>}
        </div>
      ) : null}
      {satellites.length ? (
        <div className="sec">
          <div className="sh"><span className="micro">Satellites</span><span className="num muted">{satellites.length}</span></div>
          {satellites.map((s) => (
            <div key={s.id} className="row" style={{ margin: '3px 0' }}>
              <button className="link" onClick={() => select({ kind: 'node', id: s.id })}>{s.id}</button>
              <span className="muted">{s.purity ? formatFieldValue('purity', s.purity) : '—'} <Ev tier={s.evidence.purity} /></span>
            </div>
          ))}
        </div>
      ) : null}
      <PlanFindings kind="node" id={node.id} />
      <div className="sec">
        <div className="actions">
          <button onClick={() => go('world')}>Provenance in World &amp; Library</button>
          <button onClick={() => select(null)}>Clear selection</button>
        </div>
      </div>
    </aside>
  );
}

function WorldSummary({ world, names }: { world: WorldState; names: Map<string, string> }) {
  const theme = useApp(resolvedTheme);
  const filter = useApp((s) => s.resourceFilter);
  const network = usePlan((s) => s.network);
  const run = usePlan((s) => s.run);
  const plan = usePlan((s) => s.plan);
  const view = usePlan((s) => s.view);
  const viewError = usePlan((s) => s.viewError);
  const positioned = world.nodes.filter((n) => n.position).length;
  const contended = view?.nodes.filter((n) => n.contended).length ?? null;
  const flagged = view ? view.nodes.filter((n) => n.elevation.flag).length : world.nodes.filter((n) => elevationOf(n.position?.[2] ?? null, network.elevation)).length;
  return (
    <aside className="inspector" aria-label="World summary">
      <div className="ih">
        <div className="micro">World · coordinate grid</div>
        <h2>{world.save?.sessionName ?? 'World snapshot'}</h2>
        <div className="row start">
          <span className="num">{world.nodes.length.toLocaleString('en-US')} nodes</span><span className="muted">· {positioned.toLocaleString('en-US')} placed</span><Ev tier="DER" />
        </div>
      </div>
      <div className="sec">
        <div className="sh"><span className="micro">Plan on this map</span>{viewError ? <span className="muted" title={viewError.message}>network view N/A</span> : null}</div>
        <dl>
          <dt>Sites · corridors</dt><dd className="num">{network.sites.length} · {network.corridors.length}</dd>
          <dt>Contended nodes</dt><dd className={`num${contended ? ' warn' : ''}`}>{contended ?? '—'}</dd>
          <dt>Elevation flags</dt><dd className="num">{flagged}</dd>
        </dl>
        {run ? <div style={{ marginTop: 8 }}><Receipt run={run} planHash={plan?.planHash ?? null} /></div> : null}
      </div>
      <div className="sec">
        <div className="sh"><span className="micro">Extractable nodes by purity</span>{filter ? <button className="link" onClick={() => setResourceFilter(null)}>Show all</button> : <Ev tier="DER" />}</div>
        {world.resourceCounts.length ? (
          <table className="tbl" aria-label="Nodes per resource">
            <thead><tr><th>Resource</th><th className="r">Impure</th><th className="r">Normal</th><th className="r">Pure</th><th className="r">N/A</th></tr></thead>
            <tbody>
              {world.resourceCounts.map((c) => (
                <tr key={c.resource} className="selectable" aria-selected={filter === c.resource} onClick={() => setResourceFilter(filter === c.resource ? null : c.resource)} title="Show only this resource on the map">
                  <td><button className="link" type="button" aria-pressed={filter === c.resource}>
                    <span aria-hidden="true" style={{ color: resourceColor(c.resource, theme === 'dark') }}>&#9670;</span>{' '}
                    {names.get(c.resource) ?? c.resource}
                  </button></td>
                  <td className="r num">{c.impure}</td><td className="r num">{c.normal}</td><td className="r num">{c.pure}</td>
                  <td className="r num muted">{c.unknownPurity || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : <p className="muted">No node has a known resource. A catalog pack or a save with node overrides provides one.</p>}
      </div>
      <div className="sec">
        <div className="sh"><span className="micro">Evidence across all fields</span></div>
        <div className="row start">
          {(['OBS', 'DER', 'INF', 'N/A'] as const).map((t) => <span key={t} className="row start" style={{ gap: 4 }}><Ev tier={t} /><span className="num">{(world.evidence.totals[t] ?? 0).toLocaleString('en-US')}</span></span>)}
        </div>
      </div>
      {world.warnings.length ? (
        <div className="sec">
          <div className="sh"><span className="micro">Facts to note</span><span className="num muted">{world.warnings.length}</span></div>
          <div className="flow">{world.warnings.slice(0, 6).map((w, i) => <p key={i} className="muted">{w.message}</p>)}</div>
          {world.warnings.length > 6 ? <button className="link" style={{ marginTop: 6 }} onClick={() => go('world')}>All in World &amp; Library</button> : null}
        </div>
      ) : null}
      <div className="sec"><p className="muted">Select a node, site or corridor to inspect it. Place sites and draw corridors with the Plan card.</p></div>
    </aside>
  );
}

// ---------------------------------------------------------------- screen

export function Atlas() {
  const world = useApp((s) => s.world);
  const worldError = useApp((s) => s.worldError);
  const selection = useApp((s) => s.selection);
  const filter = useApp((s) => s.resourceFilter);
  const theme = useApp(resolvedTheme);
  const network = usePlan((s) => s.network);
  const view = usePlan((s) => s.view);
  const run = usePlan((s) => s.run);
  const catalog = usePlan((s) => s.catalog);
  const planSelection = usePlan((s) => s.planSelection);
  const [layers, setLayers] = useState<Layers>({ grid: true, nodes: true });
  const [planLayers, setPlanLayers] = useState<OverlayLayers>(DEFAULT_OVERLAY_LAYERS);
  const [tool, setToolState] = useState<Tool>(null);
  // Clicks can arrive faster than React re-renders; the place handler reads the latest tool here.
  const toolRef = useRef<Tool>(null);
  const setTool = (t: Tool) => { toolRef.current = t; setToolState(t); };
  const state = world?.state ?? null;
  const names = useMemo(() => catalogNames(catalog, state), [catalog, state]);
  const resources = useMemo(() => [...new Set(state?.nodes.flatMap((node) =>
    node.position && node.resource ? [node.resource] : [],
  ))].sort((a, b) => (names.get(a) ?? a).localeCompare(names.get(b) ?? b)), [state, names]);
  const activeFilter = filter && resources.includes(filter) ? filter : null;
  const points = useMemo(() => mapPoints(state, activeFilter), [state, activeFilter]);
  const bounds = useMemo(() => (state?.bounds ? { minX: state.bounds.min[0], minY: state.bounds.min[1], maxX: state.bounds.max[0], maxY: state.bounds.max[1] } : null), [state]);
  const overlay = useMemo(() => buildOverlay({ network, world: state, view, result: run?.latest ?? null, names }), [network, state, view, run?.latest, names]);

  const selected: Hit | null = planSelection ?? (selection ? { kind: 'node', id: selection.id } : null);
  const node = state && selected?.kind === 'node' ? state.nodes.find((n) => n.id === selected.id) ?? null : null;
  const site = selected?.kind === 'site' ? network.sites.find((s) => s.id === selected.id) ?? null : null;
  const corridor = selected?.kind === 'corridor' ? network.corridors.find((c) => c.id === selected.id) ?? null : null;

  const pick = (hit: Hit | null) => {
    if (!hit) { select(null); selectPlan(null); return; }
    if (hit.kind === 'node') { selectPlan(null); select({ kind: 'node', id: hit.id }); }
    else { select(null); selectPlan(hit); }
  };

  const siteAt = (x: number, y: number, hit: Hit | null): [number, number, number] => {
    if (hit?.kind === 'node') { const n = state?.nodes.find((k) => k.id === hit.id); if (n?.position) return [n.position[0], n.position[1], n.position[2]]; }
    return [Math.round(x), Math.round(y), 0];
  };

  const place = (x: number, y: number, hit: Hit | null) => {
    const tool = toolRef.current;
    if (!tool) return;
    if (tool.kind === 'site') {
      const position = siteAt(x, y, hit);
      if (tool.moving) {
        const id = tool.moving;
        editNetwork((n) => ({ ...n, sites: n.sites.map((s) => (s.id === id ? { ...s, position } : s)) }));
        setTool(null);
        return;
      }
      const id = nextId('s', network.sites.map((s) => s.id));
      editNetwork((n) => ({ ...n, sites: [...n.sites, { id, name: `Site ${n.sites.length + 1}`, position, claimRadiusM: null, allowedRecipes: null, water: true, note: null }] }));
      setTool(null);
      pick({ kind: 'site', id });
      return;
    }
    // corridor
    if (!tool.from) {
      if (hit?.kind === 'site') setTool({ ...tool, from: hit.id });
      else toast('A corridor starts at a site. Click a site.', 'info');
      return;
    }
    if (hit?.kind === 'site') {
      if (hit.id === tool.from) { toast('A corridor ends at a different site.', 'info'); return; }
      const id = nextId('c', network.corridors.map((c) => c.id));
      const to = hit.id, from = tool.from, medium = tool.medium, waypoints = tool.waypoints.map((p) => [Math.round(p[0]), Math.round(p[1])] as [number, number]);
      editNetwork((n) => ({ ...n, corridors: [...n.corridors, { id, name: `C${n.corridors.length + 1}`, from, to, medium, transport: null, lines: 1, budgetPerMin: null, items: null, bidirectional: false, waypoints, note: null }] }));
      setTool(null);
      pick({ kind: 'corridor', id });
      return;
    }
    setTool({ ...tool, waypoints: [...tool.waypoints, [x, y]] });
  };

  const draft: Pt[] | null = useMemo(() => {
    if (tool?.kind !== 'corridor' || !tool.from) return null;
    const s = network.sites.find((k) => k.id === tool.from);
    return s?.position ? [[s.position[0], s.position[1]], ...tool.waypoints] : tool.waypoints;
  }, [tool, network.sites]);

  let empty: { title: string; body: string; action?: boolean } | null = null;
  if (worldError) empty = { title: 'World not loaded', body: worldError.message, action: true };
  else if (!state) empty = { title: 'No world snapshot selected', body: 'Choose a snapshot as the world base in World & Library.', action: true };
  else if (!points.length && !activeFilter && !network.sites.length) empty = { title: 'No placed nodes', body: 'No source in this snapshot gives node positions. A save provides them.', action: true };

  const mapTool: MapTool = tool ? 'place' : 'select';

  return (
    <>
      <main className="main flush atlas-main">
        <div className="atlas-stage">
          <AtlasCanvas
            camera={atlasCamera}
            points={points}
            bounds={bounds}
            fitKey={state?.id ?? 'none'}
            theme={theme}
            layers={layers}
            selected={selected}
            onPick={pick}
            overlay={overlay}
            overlayLayers={planLayers}
            tool={mapTool}
            onPlace={place}
            onPlaceEnd={(commit) => {
              const tool = toolRef.current;
              if (commit && tool?.kind === 'corridor' && tool.from) toast('A corridor ends at a site. Click the end site.', 'info');
              else setTool(null);
            }}
            draft={draft}
            label="Atlas coordinate grid"
          >
            <div className="map-stack" style={{ left: 12, top: 12 }}>
              <LayersCard layers={layers} onChange={setLayers} plan={planLayers} onPlan={setPlanLayers} hasNodes={points.length > 0} />
              {resources.length ? (
                <div className="map-card">
                  <label className="row">
                    <span className="micro">Resource</span>
                    <select value={activeFilter ?? ''} onChange={(event) => setResourceFilter(event.target.value || null)}>
                      <option value="">All resources</option>
                      {resources.map((id) => <option key={id} value={id}>{names.get(id) ?? id}</option>)}
                    </select>
                  </label>
                  {activeFilter ? <div className="row start">
                    <span aria-hidden="true" style={{ color: resourceColor(activeFilter, theme === 'dark') }}>&#9670;</span>
                    <span className="num muted">{points.length} nodes</span>
                    <button className="icon" aria-label="Clear filter" onClick={() => setResourceFilter(null)}>×</button></div> : null}
                </div>
              ) : null}
              {state ? <ToolsCard tool={tool} setTool={setTool} hasSites={network.sites.some((s) => s.position)} /> : null}
            </div>
            <LegendCard />
            {empty ? (
              <div className="map-empty"><div><h3>{empty.title}</h3><p>{empty.body}</p>{empty.action ? <div style={{ marginTop: 10 }}><button onClick={() => go('world')}>World &amp; Library</button></div> : null}</div></div>
            ) : null}
          </AtlasCanvas>
        </div>
        <PhaseScrubber />
      </main>
      {state ? (
        corridor ? <CorridorInspector c={corridor} names={names} />
          : site ? <SiteInspector s={site} names={names} onMove={() => setTool({ kind: 'site', moving: site.id })} />
          : node ? <NodeInspector node={node} world={state} names={names} />
          : <WorldSummary world={state} names={names} />
      ) : null}
    </>
  );
}

