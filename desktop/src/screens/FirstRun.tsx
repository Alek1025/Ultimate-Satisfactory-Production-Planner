// First run: start from the game install, a catalog pack, or (later) a console survey, shown over
// the empty coordinate grid. Also the welcome screen when no project is open.
import { useEffect, useMemo } from 'react';
import { AtlasCanvas } from '../atlas/AtlasCanvas';
import { CameraStore } from '../atlas/camera-store';
import { Chip } from '../components/chips';
import { formatTime, shortHash } from '../model';
import {
  useApp, importBusy, locateInstall, newProject, openProject, pickFile, pinnedCatalogHash, resolvedTheme, setPinCatalog, stage, stagePicked, stageSave,
  type StagedFile,
} from '../store';

const previewCamera = new CameraStore();

function GridPreview({ note }: { note: { title: string; body: string } }) {
  const theme = useApp(resolvedTheme);
  return (
    <article className="panel">
      <div className="section-bar row"><h2>Coordinate grid</h2><Chip tone="na" title="Terrain is a stretch goal">Terrain unavailable</Chip></div>
      <div className="mini-map">
        <AtlasCanvas camera={previewCamera} points={[]} bounds={null} fitKey="frame" theme={theme} interactive={false} label="Empty coordinate grid, north up">
          <div className="map-empty"><div><h3>{note.title}</h3><p>{note.body}</p></div></div>
        </AtlasCanvas>
      </div>
    </article>
  );
}

export function Welcome() {
  const recent = useApp((s) => s.recent);
  return (
    <main className="main">
      <div className="heading">
        <div><h1>Start your world survey</h1><p>A project is one <code>.ussp</code> file on this device. It keeps world snapshots and plan revisions.</p></div>
      </div>
      <div className="first-run">
        <div className="flow">
          <article className="panel path">
            <div className="symbol" aria-hidden="true">＋</div>
            <div><h3>New project</h3><p>Choose where to save the project file, then add world sources.</p><button className="primary" onClick={() => void newProject()}>Create project…</button></div>
          </article>
          <article className="panel path">
            <div className="symbol" aria-hidden="true">▤</div>
            <div><h3>Open a project</h3><p>Pending edits in its journal are replayed when it opens.</p><button onClick={() => void openProject()}>Open project…</button></div>
          </article>
          {recent.length ? (
            <article className="panel">
              <div className="section-bar"><span className="micro">Recent projects</span></div>
              <table aria-label="Recent projects"><tbody>
                {recent.map((r) => (
                  <tr key={r.path}>
                    <td><strong>{r.name}</strong><div className="muted" style={{ fontSize: 12 }} title={r.path}>{r.path}</div></td>
                    <td className="r muted">{formatTime(r.openedAt)}</td>
                    <td className="r">{r.exists ? <button onClick={() => void openProject(r.path)}>Open</button> : <Chip tone="na">File missing</Chip>}</td>
                  </tr>
                ))}
              </tbody></table>
            </article>
          ) : null}
          <p className="muted">Nothing game-derived is bundled. Your files stay on this device.</p>
        </div>
        <GridPreview note={{ title: 'No project open', body: 'Imported or surveyed locations will appear here.' }} />
      </div>
    </main>
  );
}

function StagedRow({ label, file, kind }: { label: string; file: StagedFile | null; kind: StagedFile['kind'] }) {
  return (
    <div className="row">
      <span>{label} {file ? <code title={file.path}>{file.name}</code> : <span className="muted">not chosen</span>}</span>
      <span className="actions">
        <button onClick={() => void pickFile(kind)}>{file ? 'Change…' : 'Choose…'}</button>
        {file ? <button className="icon" aria-label={`Clear ${label}`} title="Clear" onClick={() => stage(null, kind)}>×</button> : null}
      </span>
    </div>
  );
}

/** Choose Docs, save and catalog files and import them as a world snapshot. */
export function SourcesPanel({ compact = false }: { compact?: boolean }) {
  const staged = useApp((s) => s.staged);
  const candidates = useApp((s) => s.candidates);
  const saves = useApp((s) => s.saves);
  const pinCatalog = useApp((s) => s.pinCatalog);
  const pinned = useApp((s) => pinnedCatalogHash(s));
  const busy = useApp((s) => s.busy);
  const any = !!(staged.docs || staged.save || staged.catalog);
  const detectedSaves = saves?.saves ?? [];
  return (
    <div className="flow">
      <article className={`panel path${candidates?.docs.length ? ' done' : ''}`}>
        <div className="symbol" aria-hidden="true">▤</div>
        <div>
          <h3>Use my game install</h3>
          <p>
            {candidates
              ? `${candidates.docs.length ? `Docs found (${candidates.docs.length})` : 'No Docs file found'} · ${detectedSaves.length} save${detectedSaves.length === 1 ? '' : 's'} in ${saves?.folder ?? 'no save folder'}`
              : 'Look for the Docs file in Steam and Epic install folders, and for saves in the SaveGames folder.'}
          </p>
          <div className="actions">
            <button className={compact ? '' : 'primary'} onClick={() => void locateInstall()} disabled={!!busy}>{candidates ? 'Look again' : 'Look in install folders'}</button>
          </div>
          {candidates?.docs.length ? (
            <div className="flow" style={{ marginTop: 10 }}>
              <span className="micro">Docs files</span>
              {candidates.docs.map((d) => (
                <label key={d.path} className="row start" title={d.path}>
                  <input type="radio" name="docs" checked={staged.docs?.path === d.path} onChange={() => stagePicked(d, 'detected')} />
                  <code>{d.name}</code><span className="muted">{formatTime(d.modifiedAt)}</span>
                </label>
              ))}
            </div>
          ) : null}
          {detectedSaves.length ? (
            <div className="flow scroll" style={{ marginTop: 10, maxHeight: 180 }}>
              <span className="micro">Baseline save · newest first</span>
              {detectedSaves.slice(0, 30).map((s) => (
                <label key={s.path} className="row start" title={s.path}>
                  <input type="radio" name="save" checked={staged.save?.path === s.path} onChange={() => stageSave(s)} />
                  <code>{s.name}</code><span className="muted">{formatTime(s.modifiedAt)}{s.folder ? ` · ${s.folder.slice(0, 8)}` : ''}</span>
                </label>
              ))}
            </div>
          ) : null}
        </div>
      </article>
      <article className={`panel path${staged.catalog ? ' done' : ''}`}>
        <div className="symbol" aria-hidden="true">◇</div>
        <div>
          <h3>Import a catalog pack</h3>
          <p>Node resource defaults, purities and well links from a pack you supply. The project pins its hash.</p>
          <button onClick={() => void pickFile('catalog')}>{staged.catalog ? 'Change catalog pack…' : 'Choose catalog pack…'}</button>
          {pinned ? (
            <label className="row start" style={{ marginTop: 8 }}>
              <input type="checkbox" checked={pinCatalog} onChange={(e) => setPinCatalog(e.target.checked)} />
              Require the pinned hash <code>{shortHash(pinned)}</code>
            </label>
          ) : null}
        </div>
      </article>
      {compact ? null : (
        <article className="panel path">
          <div className="symbol" aria-hidden="true">⌖</div>
          <div>
            <h3>Start a console survey</h3>
            <p>Enter coordinates and node observations by hand, or open your own preset. Manual entry is not in this build yet.</p>
            <div className="actions"><button disabled>Start survey</button><button disabled>Open my preset</button></div>
          </div>
        </article>
      )}
      <article className="panel pad flow">
        <div className="row"><h3>Files for this snapshot</h3>{any ? null : <span className="muted">None chosen</span>}</div>
        <StagedRow label="Docs" file={staged.docs} kind="docs" />
        <StagedRow label="Save" file={staged.save} kind="save" />
        <StagedRow label="Catalog" file={staged.catalog} kind="catalog" />
        <div className="row">
          <span className="muted">Files are read in the Engine and stored in the project as a snapshot.</span>
          <button className="primary" disabled={!any || !!busy} onClick={() => void importBusy()}>Import world</button>
        </div>
      </article>
    </div>
  );
}

function SourceDetection() {
  const candidates = useApp((s) => s.candidates);
  const saves = useApp((s) => s.saves);
  const staged = useApp((s) => s.staged);
  const n = saves?.saves.length ?? 0;
  const found = (ok: boolean) => <Chip tone={ok ? 'ok' : 'na'}>{ok ? 'Found' : 'Missing'}</Chip>;
  return (
    <article className="panel pad" style={{ marginTop: 16 }}>
      <div className="row"><h2>Source detection</h2><span className="muted">Preview only · no files imported</span></div>
      <div className="source-list">
        <div><span>Game Docs {candidates?.docs[0] ? <code>{candidates.docs[0].name}</code> : null}</span>{candidates ? found(candidates.docs.length > 0) : <Chip tone="na">Not checked</Chip>}</div>
        <div><span>SaveGames {saves?.saves[0] ? <><code>{saves.saves[0].name}</code>{n > 1 ? ` + ${n - 1}` : ''}</> : null}</span>
          {saves ? (saves.state === 'watching' ? found(n > 0) : <Chip tone="na" title={saves.message ?? undefined}>{saves.state === 'missing' ? 'Folder missing' : saves.state === 'error' ? 'Error' : 'Off'}</Chip>) : <Chip tone="na">Not checked</Chip>}
        </div>
        <div><span>Catalog pack · nodes and wells</span>{staged.catalog ? <Chip tone="ok">Chosen</Chip> : <Chip tone="na">Missing</Chip>}</div>
        <div><span>Terrain and heightmap</span><Chip tone="na" title="Terrain is a stretch goal">Missing</Chip></div>
      </div>
    </article>
  );
}

export function FirstRun() {
  const project = useApp((s) => s.project)!;
  const candidates = useApp((s) => s.candidates);
  const notes = useApp((s) => s.lastImportNotes);
  // Reading install folders imports nothing, so it runs once on arrival.
  useEffect(() => { if (!candidates) void locateInstall(); }, []);
  const note = useMemo(() => ({ title: 'No world sources loaded', body: 'Imported or surveyed locations will appear here.' }), []);
  return (
    <main className="main">
      <div className="heading">
        <div><h1>Start your world survey</h1><p>{project.name} is ready for its first world snapshot.</p></div>
        <Chip>New project</Chip>
      </div>
      <div className="first-run">
        <div className="flow">
          <SourcesPanel />
          {notes.length ? <article className="panel pad notice">{notes.map((n, i) => <p key={i}>{n}</p>)}</article> : null}
          <p className="muted">Nothing game-derived is bundled. Your files stay on this device.</p>
        </div>
        <GridPreview note={note} />
      </div>
      <SourceDetection />
    </main>
  );
}
