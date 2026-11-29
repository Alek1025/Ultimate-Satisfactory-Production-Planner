// Shell chrome: 48 px status bar and the collapsible left rail (180 / 64 px).
import { useApp, go, resolvedTheme, setTheme, toggleRail, type Screen } from '../store';
import { formatTime, shortHash, snapshotLabel } from '../model';
import { Chip } from './chips';
import { usePlan, cancelAllocation, checkPlan, draftAllocation } from '../plan-store';
import { hasEnteredTargets, runStatus } from '../plan/view';

const ICONS: Record<Screen, string> = {
  atlas: 'M2 5l5-2 6 2 5-2v12l-5 2-6-2-5 2zM7 3v12M13 5v12',
  charter: 'M4 18V2M4 3h11l-3 4 3 4H4',
  options: 'M5 2v6a5 5 0 0 0 5 5h0a5 5 0 0 1 5 5M5 8v10M15 2v6',
  redline: 'M3 12a3 3 0 0 1 3-4 4 4 0 0 1 8 0 3 3 0 0 1 2 6H5a2 2 0 0 1-2-2zM6 17h8',
  world: 'M10 2l8 4-8 4-8-4zM2 10l8 4 8-4M2 14l8 4 8-4',
};

const NAV: { id: Screen; label: string; later?: string }[] = [
  { id: 'atlas', label: 'Atlas' },
  { id: 'charter', label: 'Charter' },
  { id: 'options', label: 'Options' },
  { id: 'redline', label: 'Redline', later: 'Redline arrives in M3' },
  { id: 'world', label: 'World & Library' },
];

export function Mark() {
  return (
    <svg width="26" height="26" viewBox="0 0 26 26" aria-hidden="true">
      <rect x="1" y="1" width="24" height="24" rx="6" style={{ fill: 'none', stroke: 'var(--accent)', strokeWidth: 2 }} />
      <path d="M5 17l5-8 4 5 3-3 4 6" style={{ fill: 'none', stroke: 'var(--accent)', strokeWidth: 2, strokeLinejoin: 'round' }} />
    </svg>
  );
}

export function StatusBar() {
  const project = useApp((s) => s.project);
  const world = useApp((s) => s.world);
  const theme = useApp(resolvedTheme);
  const snapshot = world?.snapshot ?? null;
  const prov = world?.state.provenance.snapshot;
  return (
    <header className="status-bar">
      <span className="brand"><Mark />World Architect</span>
      <span className="sep" />
      {project ? (
        <span title={project.path}>
          {project.name} <span className="muted">/</span> <span className="num">{project.ref}@{project.revision.slice(0, 7)}</span>
          {project.pending > 0 ? <span className="muted"> · {project.pending} pending</span> : null}
        </span>
      ) : (
        <span className="muted">No project open</span>
      )}
      <Chip dot={snapshot ? 'ok' : 'off'} title={snapshot?.id}>
        {snapshot ? snapshotLabel(snapshot, world?.state.save?.savedAt) : 'No world snapshot'}
      </Chip>
      <Chip className="num" title={prov ? `Docs ${prov.docsSha256 ?? '—'}\nCatalog ${prov.catalogSha256 ?? '—'}` : undefined}>
        Docs / Catalog {shortHash(prov?.docsSha256)} / {shortHash(prov?.catalogSha256)}
      </Chip>
      <span className="grow" />
      <Chip dot="off" title="Live telemetry is not part of this version">Live: off</Chip>
      <span className="seg" role="group" aria-label="Theme">
        <button aria-pressed={theme === 'dark'} title="Dark · blueprint slate" onClick={() => void setTheme('dark')}>☾</button>
        <button aria-pressed={theme === 'light'} title="Light · topographic vellum" onClick={() => void setTheme('light')}>☀</button>
      </span>
      <PlanActions hasWorld={!!snapshot} />
    </header>
  );
}

/** Check plan (Checker only, no LP) and Draft allocation (only on targets the player entered). */
function PlanActions({ hasWorld }: { hasWorld: boolean }) {
  const project = useApp((s) => s.project);
  const charter = usePlan((s) => s.charter);
  const phase = usePlan((s) => s.phase);
  const run = usePlan((s) => s.run);
  const checking = usePlan((s) => s.checking);
  const docError = usePlan((s) => s.docError);
  const entered = hasEnteredTargets(charter, phase);
  const running = run?.state === 'running';
  const noPlan = !project || !hasWorld || !!docError;
  const why = !project ? 'No project open' : !hasWorld ? 'The plan has no world snapshot' : docError ? 'The stored plan does not parse'
    : !entered ? 'Draft allocation runs only on targets you entered in the Charter for this phase' : undefined;
  return (
    <>
      <button disabled={noPlan || checking} title={noPlan ? why : 'Check caps, circuits and references without solving'} onClick={() => { void checkPlan(); go('charter'); }}>
        {checking ? 'Checking…' : 'Check plan'}
      </button>
      {running ? (
        <button className="danger" onClick={() => void cancelAllocation()} title="Stop the solve; the plan after the last finished stage is kept as Partial">
          Cancel · {runStatus(run).label.replace(/^Running · /, '')}
        </button>
      ) : (
        <button className="primary" disabled={noPlan || !entered} title={why} onClick={() => void draftAllocation()}>Draft allocation</button>
      )}
    </>
  );
}

function NavIcon({ d }: { d: string }) {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true">
      <path d={d} style={{ fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinejoin: 'round', strokeLinecap: 'round' }} />
    </svg>
  );
}

export function Rail() {
  const compact = useApp((s) => s.settings?.railCollapsed ?? false);
  const project = useApp((s) => s.project);
  const screen = useApp((s) => s.screen);
  const world = useApp((s) => s.world);
  const status = useApp((s) => s.status);
  const solver = status?.solver;
  const engine = status?.engine;
  return (
    <aside className={`rail${compact ? ' compact' : ''}`} aria-label="Navigation">
      <div className="project-block">
        <div className="micro">Project</div>
        {project ? (
          <>
            <strong title={project.name}>{project.name}</strong>
            <span className="muted" title={project.path}>{project.name}.ussp</span>
            <span className="muted num">{project.ref} · {project.snapshotCount} snapshot{project.snapshotCount === 1 ? '' : 's'}</span>
          </>
        ) : (
          <span className="muted">None open</span>
        )}
      </div>
      <nav aria-label="Screens">
        {NAV.map((n) => {
          const disabled = !!n.later || !project;
          return (
            <button
              key={n.id}
              className="nav-item"
              aria-current={project && screen === n.id && !n.later ? 'page' : undefined}
              disabled={disabled}
              title={n.later ?? (compact ? n.label : undefined)}
              aria-label={n.label}
              onClick={() => go(n.id)}
            >
              <NavIcon d={ICONS[n.id]} />
              <span className="nav-label">{n.label}</span>
            </button>
          );
        })}
      </nav>
      <div className="rail-footer">
        <div className="micro">World snapshot</div>
        <div className="num" title={world?.snapshot.id}>{world ? formatTime(world.state.save?.savedAt ?? world.snapshot.createdAt) : 'None loaded'}</div>
        <div className="muted">Journal: {project ? `${project.pending} pending` : '—'}</div>
        <div className="muted" title={solver ? `${solver.processes} solver process(es)` : undefined}>
          Solver: {solver ? `${solver.state}${solver.state === 'ready' ? (solver.spareReady ? ' · spare warm' : ' · spare cold') : ''}` : '—'}
        </div>
        <div className={engine?.state === 'failed' ? 'bad' : 'muted'} title={engine?.message ?? undefined}>
          Engine: {engine ? `${engine.state}${engine.restarts ? ` · ${engine.restarts} restart${engine.restarts === 1 ? '' : 's'}` : ''}` : '—'}
        </div>
      </div>
      <button className="collapse" onClick={() => void toggleRail()} aria-expanded={!compact} aria-label={compact ? 'Expand navigation' : 'Collapse navigation'}>
        {compact ? '»' : '« collapse'}
      </button>
    </aside>
  );
}
