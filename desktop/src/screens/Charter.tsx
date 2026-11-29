// Charter: the goals × phases matrix (blank cells are unconstrained), phase-scoped pins and
// exclusions, hard constraints, the objective order, Check plan findings and the Draft allocation
// receipt. Every goal here is one the player entered; the app proposes none.
import { useMemo, useState, type KeyboardEvent } from 'react';
import type { Exclusion, Goal, Pin } from '../../../src/planning/schema';
import { Ev } from '../components/chips';
import { FindingCounts, FindingsList, Receipt } from '../components/plan';
import {
  OBJECTIVE_LABEL, activePhaseId, addGoal, addPhase, cellText, corridorName, countTargets, formatRate, hasEnteredTargets, inPhase, move,
  nameOf, nextId, parseCell, phaseLabel, removeGoal, removePhase, renamePhase, setGoalCell, siteName, unitOf, updateGoal,
} from '../plan/view';
import { catalogNames } from '../plan/names';
import {
  usePlan, checkPlan, draftAllocation, editCharter, editNetwork, selectPlan, setPhase,
} from '../plan-store';
import { useApp, go } from '../store';

function Cell({ goal, phaseId, active }: { goal: Goal; phaseId: string; active: boolean }) {
  const stored = cellText(goal.cells[phaseId]);
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const value = text ?? stored;
  const commit = () => {
    if (text === null) return;
    const r = parseCell(text);
    if (!r.ok) { setError(r.message); return; }
    setError(null);
    setText(null);
    if (cellText(r.cell ?? undefined) !== stored) editCharter((c) => setGoalCell(c, goal.id, phaseId, r.cell));
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') { commit(); (e.target as HTMLInputElement).blur(); }
    if (e.key === 'Escape') { setText(null); setError(null); }
  };
  return (
    <td className={`value${active ? ' phase-active' : ''}`}>
      <input
        className={`cell num${error ? ' invalid' : ''}`}
        value={value}
        placeholder="—"
        aria-label={`${goal.item} in phase ${phaseId}${value ? '' : ' (unconstrained)'}`}
        aria-invalid={!!error}
        title={error ?? 'Rate per minute, "max", or blank for unconstrained'}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={onKey}
        onFocus={() => setPhase(phaseId)}
      />
    </td>
  );
}

function AddGoal({ items, sites }: { items: { id: string; label: string }[]; sites: { id: string; label: string }[] }) {
  const [open, setOpen] = useState(false);
  const [item, setItem] = useState('');
  const [site, setSite] = useState('');
  const byLabel = new Map(items.map((i) => [i.label.toLowerCase(), i.id]));
  const resolved = byLabel.get(item.trim().toLowerCase()) ?? item.trim();
  if (!open) return <button onClick={() => setOpen(true)}>Add goal</button>;
  return (
    <form className="row start add-goal" onSubmit={(e) => { e.preventDefault(); if (!resolved) return; editCharter((c) => addGoal(c, resolved, site || null)); setItem(''); setOpen(false); }}>
      <input type="text" list="charter-items" value={item} autoFocus placeholder="Item" aria-label="Goal item" onChange={(e) => setItem(e.target.value)} />
      <datalist id="charter-items">{items.map((i) => <option key={i.id} value={i.label} />)}</datalist>
      <select value={site} onChange={(e) => setSite(e.target.value)} aria-label="Delivered at">
        <option value="">Anywhere</option>
        {sites.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
      </select>
      <button type="submit" className="primary" disabled={!resolved}>Add</button>
      <button type="button" onClick={() => setOpen(false)}>Close</button>
    </form>
  );
}

function GoalHead({ goal, names, sites }: { goal: Goal; names: ReadonlyMap<string, string>; sites: { id: string; label: string }[] }) {
  const network = usePlan((s) => s.network);
  const catalog = usePlan((s) => s.catalog);
  const unit = catalog?.items.find((i) => i.id === goal.item)?.unit === 'm³' ? 'm³/min' : 'items/min';
  return (
    <td className="goal-head">
      <div className="row">
        <strong title={goal.item}>{nameOf(names, goal.item)}</strong>
        <button className="icon ghost" aria-label={`Remove goal ${nameOf(names, goal.item)}`} title="Remove goal" onClick={() => editCharter((c) => removeGoal(c, goal.id))}>×</button>
      </div>
      <label className="goal-site">
        <select value={goal.site ?? ''} aria-label="Delivered at" onChange={(e) => editCharter((c) => updateGoal(c, goal.id, { site: e.target.value || null }))}>
          <option value="">Anywhere</option>
          {sites.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
          {goal.site && !network.sites.some((s) => s.id === goal.site) ? <option value={goal.site}>{goal.site} (missing)</option> : null}
        </select>
        <span className="muted"> · {unit}</span>
      </label>
    </td>
  );
}

function Matrix({ names }: { names: ReadonlyMap<string, string> }) {
  const charter = usePlan((s) => s.charter);
  const network = usePlan((s) => s.network);
  const phase = usePlan((s) => s.phase);
  const sites = network.sites.map((s) => ({ id: s.id, label: s.name || s.id }));
  return (
    <article className="panel scroll matrix">
      <table aria-label="Goals by phase">
        <thead>
          <tr>
            <th scope="col">Goal · site / unit</th>
            {charter.phases.map((p, i) => (
              <th key={p.id} scope="col" className={p.id === phase ? 'phase-active' : undefined}>
                <button className="link th-link" aria-pressed={p.id === phase} onClick={() => setPhase(p.id)}>{phaseLabel(p, i)}</button>
                {activePhaseId(charter) === p.id ? <span className="micro" title="Draft allocation solves this phase"> · draft</span> : null}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {charter.goals.map((g) => (
            <tr key={g.id}>
              <GoalHead goal={g} names={names} sites={sites} />
              {charter.phases.map((p) => <Cell key={p.id} goal={g} phaseId={p.id} active={p.id === phase} />)}
            </tr>
          ))}
          {!charter.goals.length ? (
            <tr><td colSpan={charter.phases.length + 1} className="muted">No goals yet. Each goal is an item with a rate per phase that you enter; blank cells are unconstrained.</td></tr>
          ) : null}
        </tbody>
      </table>
    </article>
  );
}

// ---------------------------------------------------------------- pins and exclusions

function describePin(p: Pin, names: ReadonlyMap<string, string>, site: (id: string) => string): string {
  switch (p.kind) {
    case 'claim': return `Node ${p.node} worked only by ${site(p.site)}`;
    case 'generator': return `At least ${p.count} × ${nameOf(names, p.generator)} burning ${nameOf(names, p.fuel)} at ${site(p.site)}`;
    case 'recipe': return `${nameOf(names, p.recipe)} runs only at ${p.sites.map(site).join(', ')}`;
  }
}

function describeExclusion(e: Exclusion, names: ReadonlyMap<string, string>, site: (id: string) => string, corridor: (id: string) => string): string {
  switch (e.kind) {
    case 'node': return `Node ${e.target}`;
    case 'recipe': return nameOf(names, e.target);
    case 'site': return site(e.target);
    case 'corridor': return corridor(e.target);
  }
}

function PinsPanel({ names }: { names: ReadonlyMap<string, string> }) {
  const charter = usePlan((s) => s.charter);
  const network = usePlan((s) => s.network);
  const catalog = usePlan((s) => s.catalog);
  const phase = usePlan((s) => s.phase);
  const world = useApp((s) => s.world);
  const [adding, setAdding] = useState<null | 'claim' | 'generator' | 'recipe' | 'exclude'>(null);
  const [scope, setScope] = useState<'phase' | 'all'>('phase');
  const [f, setF] = useState<Record<string, string>>({});
  const idx = charter.phases.findIndex((p) => p.id === phase);
  const site = (id: string) => siteName(network, id);
  const corridor = (id: string) => { const c = network.corridors.find((x) => x.id === id); return c ? corridorName(c) : `${id} (missing)`; };
  const pins = inPhase(charter.pins, phase);
  const exclusions = inPhase(charter.exclusions, phase);
  const scopeId = scope === 'phase' ? phase : null;
  const reset = () => { setAdding(null); setF({}); };
  const v = (k: string) => f[k] ?? '';
  const put = (k: string) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  const submit = () => {
    if (adding === 'exclude') {
      const kind = (v('kind') || 'node') as Exclusion['kind'];
      if (!v('target')) return;
      editCharter((c) => ({ ...c, exclusions: [...c.exclusions, { id: nextId('x', c.exclusions.map((x) => x.id)), phase: scopeId, kind, target: v('target'), note: null }] }));
    } else if (adding === 'claim') {
      if (!v('node') || !v('site')) return;
      editCharter((c) => ({ ...c, pins: [...c.pins, { id: nextId('pin', c.pins.map((x) => x.id)), kind: 'claim', phase: scopeId, node: v('node'), site: v('site'), note: null }] }));
    } else if (adding === 'generator') {
      const count = Number(v('count') || '1');
      if (!v('site') || !v('generator') || !v('fuel') || !Number.isInteger(count) || count < 0) return;
      editCharter((c) => ({ ...c, pins: [...c.pins, { id: nextId('pin', c.pins.map((x) => x.id)), kind: 'generator', phase: scopeId, site: v('site'), generator: v('generator'), fuel: v('fuel'), count, note: null }] }));
    } else if (adding === 'recipe') {
      if (!v('recipe') || !v('site')) return;
      editCharter((c) => ({ ...c, pins: [...c.pins, { id: nextId('pin', c.pins.map((x) => x.id)), kind: 'recipe', phase: scopeId, recipe: v('recipe'), sites: [v('site')], note: null }] }));
    }
    reset();
  };

  const siteSelect = (k = 'site') => (
    <select value={v(k)} onChange={put(k)} aria-label="Site"><option value="">Site…</option>{network.sites.map((s) => <option key={s.id} value={s.id}>{s.name || s.id}</option>)}</select>
  );
  const exKind = v('kind') || 'node';
  const nodeIds = (world?.state.nodes ?? []).filter((n) => n.kind === 'resource-node' || n.kind === 'well-satellite').map((n) => n.id);
  const gen = catalog?.generators.find((g) => g.id === v('generator'));

  return (
    <article className="panel option-note">
      <div className="section-bar row">
        <h2>{idx >= 0 ? `Phase ${String(idx + 1).padStart(2, '0')}` : 'All phases'} · Pins and exclusions</h2>
        <div className="actions">
          <button onClick={() => setAdding('claim')}>Pin node</button>
          <button onClick={() => setAdding('generator')}>Pin generators</button>
          <button onClick={() => setAdding('recipe')}>Pin recipe</button>
          <button onClick={() => setAdding('exclude')}>Exclude</button>
        </div>
      </div>
      <div className="pad flow">
        {adding ? (
          <form className="row start pin-form" onSubmit={(e) => { e.preventDefault(); submit(); }}>
            <select value={scope} onChange={(e) => setScope(e.target.value as 'phase' | 'all')} aria-label="Applies in">
              <option value="phase">This phase</option><option value="all">Every phase</option>
            </select>
            {adding === 'claim' ? (<>
              <input type="text" list="pin-nodes" value={v('node')} onChange={put('node')} placeholder="Node id" aria-label="Node" />
              <datalist id="pin-nodes">{nodeIds.map((id) => <option key={id} value={id} />)}</datalist>
              {siteSelect()}
            </>) : null}
            {adding === 'generator' ? (<>
              {siteSelect()}
              <select value={v('generator')} onChange={put('generator')} aria-label="Generator">
                <option value="">Generator…</option>
                {(catalog?.generators ?? []).map((g) => <option key={g.id} value={g.id}>{g.name ?? nameOf(names, g.id)}</option>)}
              </select>
              <select value={v('fuel')} onChange={put('fuel')} aria-label="Fuel">
                <option value="">Fuel…</option>
                {(gen?.fuels ?? []).map((x) => <option key={x} value={x}>{nameOf(names, x)}</option>)}
              </select>
              <input type="number" min={0} step={1} value={v('count') || '1'} onChange={put('count')} aria-label="At least" style={{ width: 80 }} />
            </>) : null}
            {adding === 'recipe' ? (<>
              <input type="text" list="pin-recipes" value={v('recipe')} onChange={put('recipe')} placeholder="Recipe" aria-label="Recipe" />
              <datalist id="pin-recipes">{(catalog?.recipes ?? []).map((r) => <option key={r.id} value={r.id}>{r.name ?? r.id}</option>)}</datalist>
              {siteSelect()}
            </>) : null}
            {adding === 'exclude' ? (<>
              <select value={exKind} onChange={(e) => setF({ kind: e.target.value })} aria-label="Exclude a">
                <option value="node">Node</option><option value="recipe">Recipe</option><option value="site">Site</option><option value="corridor">Corridor</option>
              </select>
              {exKind === 'site' ? siteSelect('target')
                : exKind === 'corridor' ? <select value={v('target')} onChange={put('target')} aria-label="Corridor"><option value="">Corridor…</option>{network.corridors.map((c) => <option key={c.id} value={c.id}>{corridorName(c)}</option>)}</select>
                : <>
                  <input type="text" list={exKind === 'node' ? 'pin-nodes' : 'pin-recipes'} value={v('target')} onChange={put('target')} placeholder={exKind === 'node' ? 'Node id' : 'Recipe'} aria-label="Target" />
                  <datalist id="pin-nodes">{nodeIds.map((id) => <option key={id} value={id} />)}</datalist>
                  <datalist id="pin-recipes">{(catalog?.recipes ?? []).map((r) => <option key={r.id} value={r.id}>{r.name ?? r.id}</option>)}</datalist>
                </>}
            </>) : null}
            <button type="submit" className="primary">Add</button>
            <button type="button" onClick={reset}>Close</button>
          </form>
        ) : null}
        {pins.map((p) => (
          <div key={p.id} className="row">
            <span><strong>Pin</strong> · {describePin(p, names, site)}</span>
            <span className="row start" style={{ gap: 6 }}>
              <span className="chip">{p.phase === null ? 'Every phase' : 'This phase'}</span>
              <span className="chip">{p.kind === 'claim' ? 'Node' : p.kind === 'generator' ? 'Site' : 'Recipe'}</span>
              <button className="icon ghost" aria-label="Remove pin" onClick={() => editCharter((c) => ({ ...c, pins: c.pins.filter((x) => x.id !== p.id) }))}>×</button>
            </span>
          </div>
        ))}
        {exclusions.map((e) => (
          <div key={e.id} className="row">
            <span><strong>Exclude</strong> · {describeExclusion(e, names, site, corridor)}</span>
            <span className="row start" style={{ gap: 6 }}>
              <span className="chip">{e.phase === null ? 'Every phase' : 'This phase'}</span>
              <span className="chip">{e.kind[0]!.toUpperCase() + e.kind.slice(1)}</span>
              <button className="icon ghost" aria-label="Remove exclusion" onClick={() => editCharter((c) => ({ ...c, exclusions: c.exclusions.filter((x) => x.id !== e.id) }))}>×</button>
            </span>
          </div>
        ))}
        {!pins.length && !exclusions.length && !adding ? <p className="muted">No pins or exclusions apply in this phase.</p> : null}
      </div>
    </article>
  );
}

// ---------------------------------------------------------------- inspector

function NumberField({ value, onCommit, label, min = 0, step = 1, placeholder }: { value: number | null; onCommit: (v: number | null) => void; label: string; min?: number; step?: number; placeholder?: string }) {
  const [text, setText] = useState<string | null>(null);
  const commit = () => {
    if (text === null) return;
    const t = text.trim();
    setText(null);
    if (t === '') { if (value !== null) onCommit(null); return; }
    const n = Number(t.replace(/,/g, ''));
    if (Number.isFinite(n) && n >= min && n !== value) onCommit(n);
  };
  return (
    <input
      type="number" className="num small-num" min={min} step={step} aria-label={label} placeholder={placeholder ?? '—'}
      value={text ?? (value === null ? '' : String(value))}
      onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => { if (e.key === 'Enter') commit(); }}
    />
  );
}

function HardConstraints({ names }: { names: ReadonlyMap<string, string> }) {
  const charter = usePlan((s) => s.charter);
  const network = usePlan((s) => s.network);
  const view = usePlan((s) => s.view);
  const [cap, setCap] = useState('');
  return (
    <article className="panel pad flow">
      <div className="row"><h2>Hard constraints</h2><button onClick={() => go('atlas')}>Corridors in Atlas</button></div>
      {network.corridors.length ? (
        <table className="tbl" aria-label="Corridor budgets">
          <thead><tr><th>Corridor</th><th className="r">Budget</th><th className="r">Hardware cap</th></tr></thead>
          <tbody>
            {network.corridors.map((c) => {
              const v = view?.corridors.find((x) => x.id === c.id);
              return (
                <tr key={c.id}>
                  <td><button className="link" onClick={() => { selectPlan({ kind: 'corridor', id: c.id }); go('atlas'); }}>{corridorName(c)}</button> <span className="muted">· {c.medium}</span></td>
                  <td className="r"><NumberField label={`${corridorName(c)} budget`} value={c.budgetPerMin} placeholder="cap only" onCommit={(b) => editNetwork((n) => ({ ...n, corridors: n.corridors.map((x) => (x.id === c.id ? { ...x, budgetPerMin: b } : x)) }))} /></td>
                  <td className={`r num${v?.overCap ? ' bad' : ''}`}>{v?.capPerMin != null ? `${formatRate(v.capPerMin)} ${unitOf(c.medium)}` : <Ev tier="N/A" title={view ? 'No belt or pipe tier is known for this corridor' : 'The Engine has not described the network'} />}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : <p className="muted">No corridors. Draw them between sites in the Atlas.</p>}
      <div className="micro">Raw caps</div>
      {charter.rawCaps.map((r) => (
        <div key={r.item} className="row">
          <span>{nameOf(names, r.item)}</span>
          <span className="row start" style={{ gap: 6 }}>
            <NumberField label={`${nameOf(names, r.item)} cap`} value={r.maxPerMin} onCommit={(m) => editCharter((c) => ({ ...c, rawCaps: m === null ? c.rawCaps.filter((x) => x.item !== r.item) : c.rawCaps.map((x) => (x.item === r.item ? { ...x, maxPerMin: m } : x)) }))} />
            <span className="muted">/min</span>
            <button className="icon ghost" aria-label="Remove cap" onClick={() => editCharter((c) => ({ ...c, rawCaps: c.rawCaps.filter((x) => x.item !== r.item) }))}>×</button>
          </span>
        </div>
      ))}
      <form className="row start" onSubmit={(e) => { e.preventDefault(); if (!cap || charter.rawCaps.some((x) => x.item === cap)) return; editCharter((c) => ({ ...c, rawCaps: [...c.rawCaps, { item: cap, maxPerMin: 0 }] })); setCap(''); }}>
        <select value={cap} onChange={(e) => setCap(e.target.value)} aria-label="Raw resource to cap">
          <option value="">Cap a raw resource…</option>
          {[...names.entries()].filter(([id]) => !charter.rawCaps.some((x) => x.item === id) && isRaw(id)).map(([id, n]) => <option key={id} value={id}>{n}</option>)}
        </select>
        <button type="submit" disabled={!cap}>Add cap</button>
      </form>
      <dl>
        <dt>Somersloops budget</dt><dd><NumberField label="Somersloops budget" value={charter.budgets.somersloops} onCommit={(n) => editCharter((c) => ({ ...c, budgets: { ...c.budgets, somersloops: Math.round(n ?? 0) } }))} /></dd>
        <dt>Power Shards budget</dt><dd><NumberField label="Power Shards budget" value={charter.budgets.powerShards} onCommit={(n) => editCharter((c) => ({ ...c, budgets: { ...c.budgets, powerShards: Math.round(n ?? 0) } }))} /></dd>
      </dl>
    </article>
  );

  function isRaw(id: string) {
    const cat = usePlan.getState().catalog;
    const item = cat?.items.find((i) => i.id === id);
    return item ? item.raw : (useApp.getState().world?.state.resources ?? []).some((r) => r.className === id);
  }
}

function ObjectiveOrder() {
  const order = usePlan((s) => s.charter.objectiveOrder);
  return (
    <article className="panel pad">
      <div className="row"><h2>Objective order</h2><span className="muted">earlier levels are solved first</span></div>
      <ol className="list objective-list">
        {order.map((o, i) => (
          <li key={o}>
            <span>{OBJECTIVE_LABEL[o]}</span>
            <span className="row start" style={{ gap: 4 }}>
              <button className="icon ghost" aria-label={`Move ${OBJECTIVE_LABEL[o]} up`} disabled={i === 0} onClick={() => editCharter((c) => ({ ...c, objectiveOrder: move(c.objectiveOrder, i, i - 1) }))}>↑</button>
              <button className="icon ghost" aria-label={`Move ${OBJECTIVE_LABEL[o]} down`} disabled={i === order.length - 1} onClick={() => editCharter((c) => ({ ...c, objectiveOrder: move(c.objectiveOrder, i, i + 1) }))}>↓</button>
            </span>
          </li>
        ))}
      </ol>
    </article>
  );
}

function PhaseCard() {
  const charter = usePlan((s) => s.charter);
  const phase = usePlan((s) => s.phase);
  const idx = charter.phases.findIndex((p) => p.id === phase);
  const p = charter.phases[idx];
  if (!p) return null;
  const isDraft = activePhaseId(charter) === p.id;
  return (
    <div className="flow">
      <div><div className="micro">Selected phase</div>
        <input className="phase-name" type="text" aria-label="Phase name" defaultValue={p.name} key={p.id}
          onBlur={(e) => { if (e.target.value !== p.name) editCharter((c) => renamePhase(c, p.id, e.target.value)); }}
          onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} />
      </div>
      <div className="row start">
        <span className="muted num">{countTargets(charter, p.id)} cells entered</span>
        {isDraft ? <span className="chip">Draft allocation phase</span> : <button onClick={() => editCharter((c) => ({ ...c, activePhase: p.id }))}>Use for Draft allocation</button>}
        <button className="icon ghost" aria-label="Move phase left" disabled={idx === 0} onClick={() => editCharter((c) => ({ ...c, phases: move(c.phases, idx, idx - 1) }))}>←</button>
        <button className="icon ghost" aria-label="Move phase right" disabled={idx === charter.phases.length - 1} onClick={() => editCharter((c) => ({ ...c, phases: move(c.phases, idx, idx + 1) }))}>→</button>
        <button className="danger" disabled={charter.phases.length <= 1} onClick={() => editCharter((c) => removePhase(c, p.id))}>Remove phase</button>
      </div>
    </div>
  );
}

function ChecksCard() {
  const check = usePlan((s) => s.check);
  const checking = usePlan((s) => s.checking);
  const plan = usePlan((s) => s.plan);
  const stale = check && plan && check.planHash !== plan.planHash;
  return (
    <article className="panel pad flow">
      <div className="row"><h2>Check plan</h2><button disabled={checking} onClick={() => void checkPlan()}>{checking ? 'Checking…' : check ? 'Check again' : 'Check plan'}</button></div>
      {check ? (
        <>
          <div className="row"><FindingCounts findings={check.findings} /><span className="muted">{new Date(check.checkedAt).toLocaleTimeString()}</span></div>
          {stale ? <p className="notice pad-s">The plan changed after this check.</p> : null}
          <div className="scroll findings-scroll">
            <FindingsList findings={check.findings} empty={<p className="ok">No findings: caps, circuits and references hold as charted.</p>}
              onRef={(r) => { if (r.kind === 'site' || r.kind === 'corridor') { selectPlan({ kind: r.kind, id: r.id }); go('atlas'); } else if (r.kind === 'node') { useApp.setState({ selection: { kind: 'node', id: r.id } }); go('atlas'); } }} />
          </div>
        </>
      ) : <p className="muted">Checks corridor caps, circuits and references without solving.</p>}
    </article>
  );
}

function ReceiptCard() {
  const run = usePlan((s) => s.run);
  const plan = usePlan((s) => s.plan);
  const charter = usePlan((s) => s.charter);
  const phase = usePlan((s) => s.phase);
  const entered = hasEnteredTargets(charter, phase);
  return (
    <article className="panel pad flow">
      <div className="row"><h2>Draft allocation receipt</h2></div>
      {run ? (
        <Receipt run={run} planHash={plan?.planHash ?? null} actions={<>
          <button onClick={() => go('atlas')}>Show in Atlas</button>
          <button onClick={() => go('options')}>Compare in Options</button>
        </>} />
      ) : (
        <>
          <p className="muted">{entered ? 'No allocation for this plan yet.' : 'Draft allocation runs only on targets you enter. Enter a rate or "max" in this phase’s column.'}</p>
          <div className="actions"><button className="primary" disabled={!entered} onClick={() => void draftAllocation()}>Draft allocation</button></div>
        </>
      )}
    </article>
  );
}

export function Charter() {
  const charter = usePlan((s) => s.charter);
  const network = usePlan((s) => s.network);
  const docError = usePlan((s) => s.docError);
  const catalog = usePlan((s) => s.catalog);
  const catalogError = usePlan((s) => s.catalogError);
  const world = useApp((s) => s.world);
  const names = useMemo(() => catalogNames(catalog, world?.state ?? null), [catalog, world]);
  const items = useMemo(() => {
    const list = catalog?.items.filter((i) => i.form !== 'invalid').map((i) => ({ id: i.id, label: i.name ?? nameOf(names, i.id) }))
      ?? (world?.state.resources ?? []).map((r) => ({ id: r.className, label: names.get(r.className) ?? r.className }));
    return list.sort((a, b) => a.label.localeCompare(b.label));
  }, [catalog, world, names]);
  const sites = network.sites.map((s) => ({ id: s.id, label: s.name || s.id }));

  return (
    <>
      <main className="main charter">
        <div className="heading">
          <div><h1>Charter</h1><p>Production targets by phase · blank cells are unconstrained.</p></div>
          <div className="actions">
            <button onClick={() => editCharter((c) => addPhase(c, `Phase ${c.phases.length + 1}`))}>Add phase</button>
            <AddGoal items={items} sites={sites} />
          </div>
        </div>
        {docError ? <p className="notice bad pad-s">The stored plan does not parse: {docError}</p> : null}
        {catalogError ? <p className="muted pad-s">Item names are unavailable ({catalogError.message}); goals show class names.</p> : null}
        <Matrix names={names} />
        <PinsPanel names={names} />
        <p className="muted pad-s">{charter.goals.length} goal{charter.goals.length === 1 ? '' : 's'} · {charter.phases.length} phase{charter.phases.length === 1 ? '' : 's'} · {network.sites.length} sites · {network.corridors.length} corridors</p>
      </main>
      <aside className="inspector charter-inspector" aria-label="Charter settings and draft receipt">
        <div className="ih"><PhaseCard /></div>
        <div className="sec flow">
          <ReceiptCard />
          <ChecksCard />
          <HardConstraints names={names} />
          <ObjectiveOrder />
        </div>
      </aside>
    </>
  );
}
