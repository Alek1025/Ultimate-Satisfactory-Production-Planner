// The coordinate-grid map surface. React only mounts it and passes data; camera, cursor, drawing
// and readouts run outside React so pan and zoom never re-render components.
import { useEffect, useRef, type ReactNode } from 'react';
import { CameraStore } from './camera-store';
import {
  type Bounds, type Camera, type Viewport, WORLD_FRAME, fitCamera, formatDistance, formatPosition, gridStep, panBy, screenToWorld, worldToScreen, zoomAt,
} from './geometry';
import { AtlasRenderer, DEFAULT_OVERLAY_LAYERS, readPalette, type Layers, type MapPoint } from './render';
import { EMPTY_OVERLAY, pickOverlay, type Hit, type OverlayLayers, type PlanOverlay } from './plan-layer';
import type { Pt } from './plan-geometry';

/** select: click picks. place: a click reports the world point (and what is under it) to `onPlace`. */
export type MapTool = 'select' | 'place';

export interface AtlasCanvasProps {
  camera: CameraStore;
  points: readonly MapPoint[];
  /** Framed when the camera has never been set, or when `fitKey` changes. */
  bounds: Bounds | null;
  fitKey: string;
  theme: string;
  layers?: Layers;
  /** What is selected: a node, site or corridor. */
  selected?: Hit | null;
  onPick?: (hit: Hit | null) => void;
  overlay?: PlanOverlay;
  overlayLayers?: OverlayLayers;
  tool?: MapTool;
  /** In 'place' mode: a click at a world point, with the node or site under it (for snapping). */
  onPlace?: (x: number, y: number, hit: Hit | null) => void;
  /** Enter or a double click (commit) and Escape (abandon) in 'place' mode. */
  onPlaceEnd?: (commit: boolean) => void;
  /** Corridor being drawn (world points), drawn dashed. */
  draft?: Pt[] | null;
  interactive?: boolean;
  label: string;
  children?: ReactNode;
}

const DRAG_PX = 4;
const PICK_PX = 9;

export function AtlasCanvas(props: AtlasCanvasProps) {
  const {
    camera, points, bounds, fitKey, theme, layers, selected = null, onPick, interactive = true, label, children,
    overlay = EMPTY_OVERLAY, overlayLayers = DEFAULT_OVERLAY_LAYERS, tool = 'select', onPlace, onPlaceEnd, draft = null,
  } = props;
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const readout = useRef<HTMLSpanElement>(null);
  const scaleText = useRef<HTMLSpanElement>(null);
  const scaleBar = useRef<HTMLSpanElement>(null);
  const renderer = useRef(new AtlasRenderer());
  const vp = useRef<Viewport>({ width: 0, height: 0 });
  const hovered = useRef<Hit | null>(null);
  const selectedRef = useRef(selected);
  const onPickRef = useRef(onPick);
  const onPlaceRef = useRef(onPlace);
  const onPlaceEndRef = useRef(onPlaceEnd);
  const toolRef = useRef(tool);
  const draftRef = useRef(draft);
  onPlaceRef.current = onPlace;
  onPlaceEndRef.current = onPlaceEnd;
  toolRef.current = tool;
  const frame = useRef(0);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const boundsRef = useRef(bounds);
  const pointsRef = useRef(points);
  pointsRef.current = points;
  boundsRef.current = bounds;
  onPickRef.current = onPick;

  const fit = () => {
    if (vp.current.width > 0) camera.set(fitCamera(boundsRef.current ?? WORLD_FRAME, vp.current, 48));
  };

  const draw = () => {
    frame.current = 0;
    const c = canvas.current, cam = camera.camera;
    if (!c || !cam || vp.current.width === 0) return;
    const ctx = c.getContext('2d');
    if (!ctx) return;
    const dpr = window.devicePixelRatio || 1;
    const sel = selectedRef.current, hov = hovered.current;
    const more = renderer.current.draw(ctx, cam, vp.current, dpr, {
      selected: sel?.kind === 'node' ? sel.id : null,
      hovered: hov?.kind === 'node' ? hov.id : null,
      planSelected: sel && sel.kind !== 'node' ? sel : null,
      planHovered: hov && hov.kind !== 'node' ? hov : null,
      draft: draftRef.current,
    });
    updateScale(cam);
    if (more && !settleTimer.current) {
      // Tiles still building (or a zoom that has settled since): keep drawing.
      renderer.current.settle(cam, dpr);
      request();
    }
  };
  const request = () => { if (!frame.current) frame.current = requestAnimationFrame(draw); };

  const updateScale = (cam: Camera) => {
    const step = gridStep(cam.scale, 70).minor;
    if (scaleBar.current) scaleBar.current.style.width = `${Math.round(step * cam.scale)}px`;
    if (scaleText.current) scaleText.current.textContent = formatDistance(step).replace(/^\+/, '');
  };

  // data and theme
  useEffect(() => { renderer.current.setPoints(points); request(); }, [points]);
  useEffect(() => { renderer.current.setPalette(readPalette()); request(); }, [theme]);
  useEffect(() => { if (layers) { renderer.current.setLayers(layers); request(); } }, [layers?.grid, layers?.nodes]);
  useEffect(() => { selectedRef.current = selected; request(); }, [selected?.kind, selected?.id]);
  useEffect(() => { renderer.current.setOverlay(overlay); request(); }, [overlay]);
  useEffect(() => { renderer.current.setOverlayLayers(overlayLayers); request(); }, [overlayLayers.corridors, overlayLayers.sites, overlayLayers.contention, overlayLayers.elevation]);
  useEffect(() => { draftRef.current = draft; request(); }, [draft]);
  useEffect(() => { if (camera.camera) fit(); }, [fitKey]);

  // camera subscription, resize, input
  useEffect(() => {
    const el = wrap.current!, c = canvas.current!;
    const offCam = camera.subscribe(request);
    const offCursor = camera.subscribeCursor(() => {
      if (readout.current) readout.current.textContent = camera.cursor ? formatPosition(camera.cursor[0], camera.cursor[1]) : '';
    });

    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const first = vp.current.width === 0;
      vp.current = { width: r.width, height: r.height };
      c.width = Math.max(1, Math.round(r.width * dpr));
      c.height = Math.max(1, Math.round(r.height * dpr));
      if (first && !camera.camera) fit();
      if (first) reveal();
      request();
    });
    ro.observe(el);

    const settleSoon = () => {
      if (settleTimer.current) clearTimeout(settleTimer.current);
      settleTimer.current = setTimeout(() => {
        settleTimer.current = null;
        if (camera.camera) renderer.current.settle(camera.camera, window.devicePixelRatio || 1);
        request();
      }, 140);
    };

    const local = (e: { clientX: number; clientY: number }): [number, number] => {
      const r = el.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    };
    /** Sites first (they sit on top), then nodes, then corridors. */
    const pick = (sx: number, sy: number): Hit | null => {
      const cam = camera.camera;
      if (!cam) return null;
      const r = renderer.current;
      const site = pickOverlay(r.planOverlay, { ...r.planLayers, corridors: false }, cam, vp.current, sx, sy);
      if (site) return site;
      const [wx, wy] = screenToWorld(cam, vp.current, sx, sy);
      const node = r.points.nearest(wx, wy, PICK_PX / cam.scale);
      if (node) return { kind: 'node', id: node.id };
      return pickOverlay(r.planOverlay, { ...r.planLayers, sites: false }, cam, vp.current, sx, sy);
    };
    const same = (a: Hit | null, b: Hit | null) => a?.kind === b?.kind && a?.id === b?.id;

    // Native, non-passive: React's wheel listener is passive and cannot stop the page scrolling.
    const onWheel = (e: WheelEvent) => {
      if (!interactive || !camera.camera) return;
      e.preventDefault();
      const [sx, sy] = local(e);
      const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      camera.set(zoomAt(camera.camera, vp.current, Math.exp(-delta * 0.0015), sx, sy));
      settleSoon();
    };
    el.addEventListener('wheel', onWheel, { passive: false });

    let down: { x: number; y: number; id: number; dragging: boolean } | null = null;
    const onDown = (e: PointerEvent) => {
      // Only the canvas starts a drag; overlay cards and buttons keep their own clicks.
      if (!interactive || e.button !== 0 || e.target !== c) return;
      const [x, y] = local(e);
      down = { x, y, id: e.pointerId, dragging: false };
      el.setPointerCapture(e.pointerId);
    };
    const onMove = (e: PointerEvent) => {
      const [x, y] = local(e);
      const cam = camera.camera;
      if (cam) camera.setCursor(screenToWorld(cam, vp.current, x, y));
      if (down && down.id === e.pointerId) {
        if (!down.dragging && Math.hypot(x - down.x, y - down.y) >= DRAG_PX) { down.dragging = true; el.classList.add('grabbing'); }
        if (down.dragging && cam) { camera.set(panBy(cam, x - down.x, y - down.y)); down.x = x; down.y = y; }
        return;
      }
      if (!interactive) return;
      const h = e.target === c ? pick(x, y) : null;
      if (toolRef.current === 'place') el.style.cursor = 'crosshair';
      if (!same(h, hovered.current)) {
        hovered.current = h;
        if (toolRef.current !== 'place') el.style.cursor = h ? 'pointer' : '';
        request();
      }
    };
    const onUp = (e: PointerEvent) => {
      if (!down || down.id !== e.pointerId) return;
      const wasDrag = down.dragging;
      down = null;
      el.classList.remove('grabbing');
      if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
      // A drag swallows the click that would follow it.
      if (wasDrag) return;
      const [x, y] = local(e);
      const cam = camera.camera;
      if (toolRef.current === 'place' && cam) {
        const [wx, wy] = screenToWorld(cam, vp.current, x, y);
        onPlaceRef.current?.(wx, wy, pick(x, y));
      } else onPickRef.current?.(pick(x, y));
    };
    const onDbl = (e: MouseEvent) => {
      if (toolRef.current === 'place' && e.target === c) { e.preventDefault(); onPlaceEndRef.current?.(true); }
    };
    const onLeave = () => {
      camera.setCursor(null);
      if (hovered.current) { hovered.current = null; el.style.cursor = ''; request(); }
    };
    const onKey = (e: KeyboardEvent) => {
      const cam = camera.camera;
      if (!interactive || !cam) return;
      const step = 80;
      const k: Record<string, () => Camera> = {
        ArrowLeft: () => panBy(cam, step, 0), ArrowRight: () => panBy(cam, -step, 0),
        ArrowUp: () => panBy(cam, 0, step), ArrowDown: () => panBy(cam, 0, -step),
        '+': () => zoomAt(cam, vp.current, 1.4, vp.current.width / 2, vp.current.height / 2),
        '=': () => zoomAt(cam, vp.current, 1.4, vp.current.width / 2, vp.current.height / 2),
        '-': () => zoomAt(cam, vp.current, 1 / 1.4, vp.current.width / 2, vp.current.height / 2),
      };
      if (e.key === '0') { fit(); settleSoon(); e.preventDefault(); return; }
      if (e.key === 'Escape') {
        if (toolRef.current === 'place') onPlaceEndRef.current?.(false);
        else onPickRef.current?.(null);
        return;
      }
      if (e.key === 'Enter' && toolRef.current === 'place') { onPlaceEndRef.current?.(true); return; }
      const f = k[e.key];
      if (f) { camera.set(f()); if (e.key.length === 1) settleSoon(); e.preventDefault(); }
    };
    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
    el.addEventListener('pointerleave', onLeave);
    el.addEventListener('keydown', onKey);
    el.addEventListener('dblclick', onDbl);

    // Pick up a changed device pixel ratio (moving between monitors).
    let mq = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    const onDpr = () => { mq.removeEventListener('change', onDpr); mq = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`); mq.addEventListener('change', onDpr); ro.disconnect(); ro.observe(el); };
    mq.addEventListener('change', onDpr);

    return () => {
      offCam(); offCursor(); ro.disconnect(); mq.removeEventListener('change', onDpr);
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('pointerdown', onDown);
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onUp);
      el.removeEventListener('pointerleave', onLeave);
      el.removeEventListener('keydown', onKey);
      el.removeEventListener('dblclick', onDbl);
      if (frame.current) cancelAnimationFrame(frame.current);
      frame.current = 0;
      if (settleTimer.current) clearTimeout(settleTimer.current);
      settleTimer.current = null;
    };
  }, [camera, interactive]);

  const zoomBy = (f: number) => {
    const cam = camera.camera;
    if (!cam) return;
    camera.set(zoomAt(cam, vp.current, f, vp.current.width / 2, vp.current.height / 2));
    if (settleTimer.current) clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(() => { settleTimer.current = null; if (camera.camera) renderer.current.settle(camera.camera, window.devicePixelRatio || 1); request(); }, 140);
  };

  /** Pan so the selected node is in view and not under a card (selection may come from a table). */
  const reveal = () => {
    const cam = camera.camera;
    const selected = selectedRef.current;
    if (!selected || !cam || vp.current.width === 0) return;
    let pt: { x: number; y: number } | undefined;
    if (selected.kind === 'node') pt = pointsRef.current.find((p) => p.id === selected.id);
    else if (selected.kind === 'site') pt = renderer.current.planOverlay.sites.find((s) => s.id === selected.id);
    else {
      const k = renderer.current.planOverlay.corridors.find((q) => q.id === selected.id);
      const m = k ? k.points[Math.floor((k.points.length - 1) / 2)] : undefined;
      if (m) pt = { x: m[0], y: m[1] };
    }
    if (!pt) return;
    const [x, y] = worldToScreen(cam, vp.current, pt.x, pt.y);
    const m = 60;
    const offscreen = x < m || y < m || x > vp.current.width - m || y > vp.current.height - m;
    // Overlay cards (and the map's own controls) cover parts of the canvas; a point under one counts as hidden.
    const covered = Array.from(wrap.current?.querySelectorAll<HTMLElement>('.map-card, .zoom-controls') ?? []).some((el) => {
      const r = el.getBoundingClientRect(), w = wrap.current!.getBoundingClientRect();
      return x >= r.left - w.left - 8 && x <= r.right - w.left + 8 && y >= r.top - w.top - 8 && y <= r.bottom - w.top + 8;
    });
    if (offscreen || covered) camera.set({ ...cam, cx: pt.x, cy: pt.y });
  };
  useEffect(() => { reveal(); }, [selected?.kind, selected?.id]);

  return (
    <div
      ref={wrap}
      className="atlas"
      tabIndex={interactive ? 0 : -1}
      role="application"
      aria-label={`${label}. Drag to pan, scroll or plus and minus to zoom, 0 to fit, arrow keys to pan.${tool === 'place' ? ' Click to place, Enter or double click to finish, Escape to stop.' : ''}`}
    >
      <canvas ref={canvas} aria-hidden="true" />
      {children}
      <span className="map-tag num" style={{ left: 12, bottom: 12 }}>↑ N <span ref={readout} /></span>
      <span className="map-tag num" style={{ right: 12, bottom: 12, textAlign: 'center' }}>
        <span ref={scaleText} />
        <span ref={scaleBar} style={{ display: 'block', height: 6, borderLeft: '1px solid var(--muted)', borderRight: '1px solid var(--muted)', borderBottom: '1px solid var(--muted)', margin: '2px auto 0' }} />
      </span>
      {interactive ? (
        <div className="zoom-controls">
          <button className="icon" aria-label="Zoom in" title="Zoom in (+)" onClick={() => zoomBy(1.5)}>+</button>
          <button className="icon" aria-label="Zoom out" title="Zoom out (−)" onClick={() => zoomBy(1 / 1.5)}>−</button>
          <button className="icon" aria-label="Fit to world" title="Fit (0)" onClick={() => { fit(); renderer.current.settle(camera.camera!, window.devicePixelRatio || 1); request(); }}>⤢</button>
        </div>
      ) : null}
    </div>
  );
}
