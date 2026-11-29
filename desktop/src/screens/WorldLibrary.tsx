// World & Library: the layer stack with per-field provenance, snapshots, sources and unknown classes.
import { useMemo, useState } from 'react';
import { EVIDENCE_TIERS, LAYERS, NODE_FIELDS, type Layer, type NodeField, type WorldNode, type WorldState } from '../../../src/world/types';
import { Chip, Conflict, Ev, LayerChip } from '../components/chips';
import {
  FIELD_LABEL, LAYER_LABEL, formatDuration, formatFieldValue, formatTime, nodeTitle, resourceNames, shortHash, snapshotLabel, sourceById,
} from '../model';
import { useApp, select, selectSnapshot, type LoadedWorld } from '../store';
import { SourcesPanel } from './FirstRun';

const LAYER_DESC: Record<Layer, string> = {
  catalog: 'Node defaults and well links',
  inferred: 'Estimates from buildings in the save',
  observed: 'Fields recorded in the save',
  manual: 'Player entries pinned to a snapshot',
};

function LayerStacks({ world }: { world: WorldState }) {
  return (
    <div className="stacks">
      {LAYERS.map((l) => {
        const rec = world.provenance.layers.find((r) => r.layer === l);
        const src = sourceById(world, rec?.sourceId ?? null);
        return (
          <div key={l} className="stack">
            <span className="chip layer">{LAYER_LABEL[l]}</span>
            <p>{LAYER_DESC[l]}</p>
            <div className="count num">{rec?.fields ? `${rec.fields.toLocaleString('en-US')} fields` : <span className="muted">Empty</span>}</div>
            {src ? <div className="muted" style={{ fontSize: 12 }} title={src.sha256}>{src.label}</div> : null}
          </div>
        );
      })}
    </div>
  );
}

function NodeFields({ node, names, field, onField }: { node: WorldNode; names: Map<string, string>; field: NodeField; onField: (f: NodeField) => void }) {
  return (
    <table aria-label={`Fields of ${node.id}`}>
      <thead><tr><th>Field · {node.id}</th><th>Effective value</th><th>Layer</th><th>Evidence</th></tr></thead>
      <tbody>
        {NODE_FIELDS.map((f) => {
          const p = node.provenance[f];
          const value = (node as unknown as Record<NodeField, unknown>)[f] as Parameters<typeof formatFieldValue>[1];
          return (
            <tr key={f} className="selectable" aria-selected={f === field} onClick={() => onField(f)}>
              <td>{FIELD_LABEL[f]}</td>
              <td className={f === 'position' ? 'num' : undefined}>
                {p.tier === 'N/A' ? <span className="muted">{p.note ?? 'Unavailable'}</span> : formatFieldValue(f, value, names)}
                {p.conflict ? <> <Conflict /></> : null}
              </td>
              <td><LayerChip layer={p.layer} /></td>
              <td><Ev tier={p.tier} /></td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function EvidenceMatrix({ world }: { world: WorldState }) {
  return (
    <table aria-label="Evidence by field">
      <thead><tr><th>Field · all nodes</th>{EVIDENCE_TIERS.map((t) => <th key={t} className="r"><Ev tier={t} /></th>)}</tr></thead>
      <tbody>
        {NODE_FIELDS.map((f) => (
          <tr key={f}>
            <td>{FIELD_LABEL[f]}</td>
            {EVIDENCE_TIERS.map((t) => <td key={t} className="r num">{(world.evidence.byField[f]?.[t] ?? 0).toLocaleString('en-US')}</td>)}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Library({ world }: { world: WorldState }) {
  const docs = world.provenance.sources.find((s) => s.kind === 'docs');
  const catalog = world.provenance.sources.find((s) => s.kind === 'catalog');
  const save = world.provenance.sources.find((s) => s.kind === 'save');
  const objects = world.unknownClasses.reduce((a, u) => a + u.entities + u.components, 0);
  return (
    <div className="lib">
      <article className="panel">
        <h3>Game Docs</h3>
        {docs ? <Chip className="num" title={docs.sha256}>Imported · {shortHash(docs.sha256)}</Chip> : <Chip tone="na">Missing</Chip>}
        <p>{docs ? <>Local <code>{docs.fileName}</code> · {docs.label}</> : 'Item names and raw-resource facts are unavailable.'}</p>
      </article>
      <article className="panel">
        <h3>Catalog pack</h3>
        {catalog ? <Chip className="num" title={catalog.sha256}>Pinned · {shortHash(catalog.sha256)}</Chip> : <Chip tone="na">Missing</Chip>}
        <p>{catalog ? <><code>{catalog.fileName}</code> · {catalog.label}</> : 'Default resources and purities are unavailable for nodes the save does not describe.'}</p>
      </article>
      <article className="panel">
        <h3>Save</h3>
        {save ? <Chip className="num" title={save.sha256}>Observed · {shortHash(save.sha256)}</Chip> : <Chip tone="na">Missing</Chip>}
        <p>
          {world.save
            ? <>{world.save.sessionName} · <code>{save?.fileName}</code> · saved {formatTime(world.save.savedAt)} · played {formatDuration(world.save.playDurationSeconds)}</>
            : 'No save in this snapshot; node positions come only from other sources.'}
        </p>
      </article>
      <article className="panel">
        <h3>Terrain</h3><Chip tone="na" title="Terrain is a stretch goal">Missing</Chip><p>Coordinate grid active</p>
      </article>
      <article className="panel">
        <h3>Console survey</h3>
        <Chip>{world.manual.length} entr{world.manual.length === 1 ? 'y' : 'ies'}</Chip>
        <p>Manual values, each pinned to the save it was entered against.</p>
      </article>
      <article className="panel">
        <h3>Live telemetry</h3><Chip tone="na">Disconnected</Chip><p>Overlay only · after M3</p>
      </article>
      <article className="panel">
        <h3>Unknown classes</h3>
        {world.unknownClasses.length
          ? <span className="chip ev inf" title="Kept, not interpreted">{world.unknownClasses.length} class{world.unknownClasses.length === 1 ? '' : 'es'} · {objects.toLocaleString('en-US')} objects</span>
          : <Chip tone="ok">None</Chip>}
        <p>Raw objects retained; anything that depends on them is N/A.</p>
      </article>
    </div>
  );
}

function Snapshots({ current }: { current: LoadedWorld | null }) {
  const snapshots = useApp((s) => s.snapshots);
  const base = useApp((s) => s.project?.worldBase ?? null);
  const busy = useApp((s) => s.busy);
  return (
    <article className="panel scroll" style={{ maxHeight: 280 }}>
      <table aria-label="World snapshots">
        <thead><tr><th>Snapshot · newest first</th><th>Source</th><th>Save / Docs / Catalog</th><th /></tr></thead>
        <tbody>
          {snapshots.map((s) => (
            <tr key={s.id} aria-selected={s.id === current?.snapshot.id}>
              <td title={s.id}>{snapshotLabel(s)}</td>
              <td><span className="chip layer">{s.sourceKind}</span></td>
              <td className="num" style={{ fontSize: 12 }}>{shortHash(s.saveHash)} / {shortHash(s.docsHash)} / {shortHash(s.catalogHash)}</td>
              <td className="r">{s.id === base ? <Chip tone="ok">World base</Chip> : <button disabled={!!busy} onClick={() => void selectSnapshot(s.id)}>Use as base</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </article>
  );
}

function ProvenanceInspector({ world, node, field, names }: { world: WorldState; node: WorldNode | null; field: NodeField; names: Map<string, string> }) {
  const [showSources, setShowSources] = useState(false);
  const p = node?.provenance[field];
  return (
    <aside className="inspector" aria-label="Field provenance">
      {node && p ? (
        <>
          <div className="ih">
            <div className="micro">{nodeTitle(node, names)}</div>
            <h2>{FIELD_LABEL[field]} provenance</h2>
            <div className="row start"><LayerChip layer={p.layer} /><Ev tier={p.tier} />{p.note ? <span className="muted">{p.note}</span> : null}</div>
          </div>
          <div className="sec">
            <div className="sh"><span className="micro">Layers · highest precedence first</span></div>
            <div className="panel">
              {[...LAYERS].reverse().map((l) => {
                const offer = p.stack.find((v) => v.layer === l);
                const src = sourceById(world, offer?.sourceId ?? null);
                const wins = p.layer === l;
                return (
                  <div key={l} className="field">
                    <div className="row">
                      {wins ? <strong>{LAYER_LABEL[l]} · {formatFieldValue(field, offer!.value, names)}</strong>
                        : <span className={offer ? undefined : 'muted'}>{LAYER_LABEL[l]} · {offer ? formatFieldValue(field, offer.value, names) : 'no value'}</span>}
                      <Ev tier={offer ? offer.tier : 'N/A'} />
                    </div>
                    {offer && (offer.note || src) ? <p className="muted">{offer.note ?? ''}{offer.note && src ? ' · ' : ''}{src ? src.label : ''}</p> : null}
                  </div>
                );
              })}
            </div>
          </div>
          {p.conflict ? (
            <div className="sec">
              <article className="panel pad flow notice">
                <div className="row"><h2>Manual vs Observed</h2><Conflict /></div>
                <dl>
                  <dt>Manual{p.conflict.manual.pinnedSave ? ` on ${shortHash(p.conflict.manual.pinnedSave)}` : ''}</dt>
                  <dd>{formatFieldValue(field, p.conflict.manual.value, names)} <Ev tier="INF" /></dd>
                  <dt>Observed in {sourceById(world, p.conflict.observed.sourceId)?.label ?? 'save'}</dt>
                  <dd>{formatFieldValue(field, p.conflict.observed.value, names)} <Ev tier="OBS" /></dd>
                </dl>
                <p className="muted">Both values stay attached to their snapshots. Choosing between them comes with rebase review (M3).</p>
              </article>
            </div>
          ) : null}
        </>
      ) : (
        <div className="ih"><div className="micro">World</div><h2>Provenance</h2><p className="muted">Choose a node on the Atlas or below to see where each value comes from.</p></div>
      )}
      {world.conflicts.length ? (
        <div className="sec">
          <div className="sh"><span className="micro">Conflicts</span><span className="chip conflict">{world.conflicts.length}</span></div>
          {world.conflicts.slice(0, 12).map((c) => (
            <div key={`${c.nodeId}:${c.field}`} className="row" style={{ margin: '4px 0' }}>
              <button className="link" onClick={() => select({ kind: 'node', id: c.nodeId })}>{c.nodeId}</button>
              <span className="muted">{FIELD_LABEL[c.field]}: {formatFieldValue(c.field, c.manual.value, names)} vs {formatFieldValue(c.field, c.observed.value, names)}</span>
            </div>
          ))}
        </div>
      ) : null}
      <div className="sec">
        <div className="sh"><span className="micro">Unknown classes</span>{world.unknownClasses.length ? <Ev tier="N/A" /> : <Chip tone="ok">None</Chip>}</div>
        {world.unknownClasses.length ? (
          <>
            <div className="flow scroll" style={{ maxHeight: 180 }}>
              {world.unknownClasses.map((u) => (
                <div key={u.className} className="row">
                  <code title={u.className}>{u.className}</code>
                  <span className="num muted">× {(u.entities + u.components).toLocaleString('en-US')}{u.failed ? ` · ${u.failed} unread` : ''}</span>
                </div>
              ))}
            </div>
            <p className="muted" style={{ marginTop: 8 }}>Class ids and raw object data are kept byte for byte. Values that depend on them are N/A.</p>
          </>
        ) : <p className="muted">Every class in the save is interpreted or deliberately ignored.</p>}
      </div>
      {world.save ? (
        <div className="sec">
          <div className="sh"><span className="micro">Save settings</span><span className="muted">{world.save.version.gameVersion}</span></div>
          <dl>
            {Object.entries(world.save.settings).map(([k, v]) => (
              <FragmentRow key={k} label={SETTING_LABEL[k] ?? k} value={v.value === null ? '—' : String(v.value)} tier={v.tier} />
            ))}
          </dl>
          {world.save.isModded ? <p className="warn" style={{ marginTop: 6 }}>The save reports mods.</p> : null}
        </div>
      ) : null}
      <div className="sec">
        <div className="sh"><span className="micro">Sources</span><button className="link" onClick={() => setShowSources((v) => !v)}>{showSources ? 'Hide' : 'Show'} hashes</button></div>
        {world.provenance.sources.map((s) => (
          <div key={s.id} className="flow" style={{ gap: 2, marginBottom: 6 }}>
            <div className="row"><span>{s.label}</span><span className="chip layer">{s.kind}</span></div>
            {showSources ? <code style={{ fontSize: 12, overflowWrap: 'anywhere' }}>{s.sha256}</code> : null}
          </div>
        ))}
      </div>
    </aside>
  );
}

const SETTING_LABEL: Record<string, string> = {
  partsCostMultiplier: 'Parts cost ×',
  spacePartsCostMultiplier: 'Space Elevator cost ×',
  nodePurity: 'Node purity',
  nodeRandomization: 'Node randomization',
  nodeRandomizationSeed: 'Randomization seed',
};

function FragmentRow({ label, value, tier }: { label: string; value: string; tier: Parameters<typeof Ev>[0]['tier'] }) {
  return <><dt>{label}</dt><dd className="num">{value} <Ev tier={tier} /></dd></>;
}

export function WorldLibrary() {
  const world = useApp((s) => s.world);
  const worldError = useApp((s) => s.worldError);
  const selection = useApp((s) => s.selection);
  const snapshotCount = useApp((s) => s.snapshots.length);
  const [field, setField] = useState<NodeField>('purity');
  const [query, setQuery] = useState('');
  const [showImport, setShowImport] = useState(false);
  const state = world?.state ?? null;
  const names = useMemo(() => resourceNames(state), [state]);
  const node = useMemo(() => (state && selection ? state.nodes.find((n) => n.id === selection.id) ?? null : null), [state, selection]);

  const pickNode = () => {
    if (!state) return;
    const q = query.trim().toLowerCase();
    const hit = state.nodes.find((n) => n.id.toLowerCase() === q) ?? state.nodes.find((n) => n.id.toLowerCase().includes(q));
    if (hit) select({ kind: 'node', id: hit.id });
  };

  return (
    <>
      <main className="main">
        <div className="heading">
          <div>
            <h1>World &amp; Library</h1>
            <p>{world ? `${snapshotLabel(world.snapshot, state?.save?.savedAt)} · ${snapshotCount} snapshot${snapshotCount === 1 ? '' : 's'}` : 'No world snapshot selected'}</p>
          </div>
          <div className="actions">
            {state?.conflicts.length ? <span className="chip conflict">{state.conflicts.length} Manual vs Observed</span> : null}
            <button onClick={() => setShowImport((v) => !v)} aria-expanded={showImport}>{showImport ? 'Close import' : 'Import snapshot…'}</button>
          </div>
        </div>
        {showImport ? <div style={{ marginBottom: 16, maxWidth: 720 }}><SourcesPanel compact /></div> : null}
        {worldError ? <article className="panel pad notice bad" style={{ marginBottom: 16 }}><strong>World not loaded.</strong> {worldError.message}</article> : null}
        {state ? (
          <>
            <article className="panel">
              <div className="section-bar row"><h2>World layers</h2><span className="micro">Precedence increases →</span></div>
              <LayerStacks world={state} />
              <div className="section-bar row" style={{ borderTop: '1px solid var(--line)' }}>
                <form className="node-picker" onSubmit={(e) => { e.preventDefault(); pickNode(); }}>
                  <input type="text" list="node-ids" placeholder="Node id, e.g. BP_ResourceNode620" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Find node" />
                  <datalist id="node-ids">{state.nodes.slice(0, 2000).map((n) => <option key={n.id} value={n.id} />)}</datalist>
                  <button type="submit">Inspect</button>
                </form>
                <span className="muted">{state.nodes.length.toLocaleString('en-US')} nodes</span>
              </div>
              {node ? <NodeFields node={node} names={names} field={field} onField={setField} /> : <EvidenceMatrix world={state} />}
            </article>
            {node ? <div style={{ marginTop: 12 }}><button className="link" onClick={() => select(null)}>Show evidence for all nodes</button></div> : null}
            {state.warnings.length ? (
              <article className="panel" style={{ marginTop: 15 }}>
                <div className="section-bar row"><h2>Facts to note</h2><span className="muted">{state.warnings.length}</span></div>
                <div className="pad flow">
                  {state.warnings.map((w, i) => <div key={i} className="row"><span>{w.message}</span><code className="muted" style={{ fontSize: 12 }}>{w.code}</code></div>)}
                  {state.assumptions.map((a, i) => <div key={`a${i}`} className="row"><span className="muted">{a}</span><Ev tier="INF" /></div>)}
                </div>
              </article>
            ) : null}
            <div className="row" style={{ margin: '15px 0 8px' }}><h2>Library</h2><span className="muted">Sources for this snapshot</span></div>
            <Library world={state} />
            <div className="row" style={{ margin: '15px 0 8px' }}><h2>Snapshots</h2><span className="muted">The world base is what plans are drawn against</span></div>
            <Snapshots current={world} />
          </>
        ) : snapshotCount ? (
          <>
            <div className="row" style={{ margin: '0 0 8px' }}><h2>Snapshots</h2></div>
            <Snapshots current={null} />
          </>
        ) : null}
      </main>
      {state ? <ProvenanceInspector world={state} node={node} field={field} names={names} /> : null}
    </>
  );
}
