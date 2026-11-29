import { useEffect, useLayoutEffect } from 'react';
import { Mark, Rail, StatusBar } from './components/shell';
import { Atlas } from './screens/Atlas';
import { Charter } from './screens/Charter';
import { Options } from './screens/Options';
import { FirstRun, Welcome } from './screens/FirstRun';
import { WorldLibrary } from './screens/WorldLibrary';
import { useApp, dismissToast, resolvedTheme, saveProject, stageSave, go, toggleRail, toggleTheme } from './store';

function Toasts() {
  const toasts = useApp((s) => s.toasts);
  return (
    <div aria-live="polite">
      {toasts.map((t, i) => (
        <div key={t.id} className={`toast${t.tone === 'info' ? ' info' : ''}`} role={t.tone === 'error' ? 'alert' : 'status'} style={{ bottom: 20 + i * 64 }}>
          <span>{t.message}</span>
          {t.save ? <button onClick={() => { stageSave(t.save!, 'watcher'); go('world'); dismissToast(t.id); }}>Stage for import</button> : null}
          <button className="icon" aria-label="Dismiss" onClick={() => dismissToast(t.id)}>×</button>
        </div>
      ))}
    </div>
  );
}

function Busy() {
  const busy = useApp((s) => s.busy);
  return busy ? <div className="busy-overlay" role="status"><div>{busy}</div></div> : null;
}

function BridgeScreen() {
  const bridge = useApp((s) => s.bridge);
  const msg = useApp((s) => s.bridgeMessage);
  return (
    <main className="main" style={{ display: 'grid', placeItems: 'center' }}>
      <div className="panel pad flow" style={{ maxWidth: 480 }}>
        <div className="row start"><Mark /><h2>World Architect</h2></div>
        <p className={bridge === 'pending' ? 'muted' : undefined}>{bridge === 'pending' ? 'Starting…' : msg}</p>
      </div>
    </main>
  );
}

function Workspace() {
  const bridge = useApp((s) => s.bridge);
  const project = useApp((s) => s.project);
  const screen = useApp((s) => s.screen);
  if (bridge !== 'ready') return <BridgeScreen />;
  if (!project) return <Welcome />;
  if (project.snapshotCount === 0) return <FirstRun />;
  if (screen === 'world') return <WorldLibrary />;
  if (screen === 'charter') return <Charter />;
  if (screen === 'options') return <Options />;
  return <Atlas />;
}

export function App() {
  const theme = useApp(resolvedTheme);
  // Layout effect: it runs before children's effects, so the map reads the new tokens.
  useLayoutEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);

  // Follow the OS theme while the setting is 'system'.
  useEffect(() => {
    const mq = matchMedia('(prefers-color-scheme: dark)');
    const on = () => useApp.setState({ systemTheme: mq.matches ? 'dark' : 'light' });
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);

  // Keyboard shortcuts the menu may not cover. Main handles New/Open/Export/Close itself.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 's' && !e.shiftKey && useApp.getState().project) { e.preventDefault(); void saveProject(); }
      else if (k === 'b') { e.preventDefault(); void toggleRail(); }
      else if (k === 'j' && e.shiftKey) { e.preventDefault(); void toggleTheme(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div className="app">
      <StatusBar />
      <div className="body">
        <Rail />
        <div className="workspace"><Workspace /></div>
      </div>
      <Toasts />
      <Busy />
    </div>
  );
}
