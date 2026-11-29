// The plan overlay of the Atlas: corridors, sites, contended nodes and elevation flags.
//
// These are renderer view-models (world cm, display strings already resolved). The adapter in
// plan/view.ts builds them from the Charter, the network and the last Draft allocation, so the
// canvas code never depends on the planning module's types.
import { type Pt, corridorWidth, polylineDistance, polylineMidpoint } from './plan-geometry';
import { type Camera, type Viewport, worldToScreen } from './geometry';

export type CorridorKind = 'belt' | 'pipe';
/** ok: within budget and cap. over: above budget or hardware cap. na: load unknown (no allocation). */
export type LoadState = 'ok' | 'over' | 'na';

export interface CorridorView {
  id: string;
  kind: CorridorKind;
  /** Short label drawn on the map, e.g. "C3 · Crude Oil 540 m³". */
  label: string;
  points: Pt[];
  budget: number | null;
  /** Planned load for the active phase (from the last Draft allocation), if known. */
  load: number | null;
  state: LoadState;
}

export interface SiteView {
  id: string;
  name: string;
  /** Second line: what the player declared it makes, or its port count. */
  sub: string;
  x: number;
  y: number;
}

/** A node that more than one site or corridor claims in the active phase. */
export interface ContentionView { nodeId: string; x: number; y: number; label: string }

/** Node flagged by its own Z (owner decision 3): underground or very high. */
export interface ElevationFlagView { nodeId: string; x: number; y: number; kind: 'underground' | 'high' }

export interface PlanOverlay {
  corridors: CorridorView[];
  sites: SiteView[];
  contended: ContentionView[];
  flags: ElevationFlagView[];
}

export const EMPTY_OVERLAY: PlanOverlay = { corridors: [], sites: [], contended: [], flags: [] };

export interface OverlayLayers { corridors: boolean; sites: boolean; contention: boolean; elevation: boolean }

export type Hit = { kind: 'node' | 'site' | 'corridor'; id: string };

/** Screen-space size of a site box (fixed size; labels never scale with zoom). */
export function siteBox(s: SiteView): { w: number; h: number } {
  const chars = Math.max(s.name.length, s.sub.length);
  return { w: Math.min(240, Math.max(90, chars * 7.4 + 22)), h: 44 };
}

/** Pick a site or corridor under a screen point (sites win; corridors within `tol` px). */
export function pickOverlay(o: PlanOverlay, layers: OverlayLayers, cam: Camera, vp: Viewport, sx: number, sy: number, tol = 7): Hit | null {
  if (layers.sites) {
    for (let i = o.sites.length - 1; i >= 0; i--) {
      const s = o.sites[i]!;
      const [x, y] = worldToScreen(cam, vp, s.x, s.y);
      const { w, h } = siteBox(s);
      if (sx >= x - w / 2 && sx <= x + w / 2 && sy >= y - h / 2 && sy <= y + h / 2) return { kind: 'site', id: s.id };
    }
  }
  if (layers.corridors) {
    const maxBudget = Math.max(0, ...o.corridors.map((c) => c.budget ?? 0));
    let best: { id: string; d: number } | null = null;
    for (const c of o.corridors) {
      const pts = c.points.map((p) => worldToScreen(cam, vp, p[0], p[1]) as Pt);
      const d = polylineDistance([sx, sy], pts);
      const reach = tol + corridorWidth(c.budget, maxBudget) / 2;
      if (d <= reach && (!best || d < best.d)) best = { id: c.id, d };
    }
    if (best) return { kind: 'corridor', id: best.id };
  }
  return null;
}

export interface OverlayPalette { bg: string; panel: string; line: string; ink: string; muted: string; accent: string; warn: string; bad: string; ok: string; plan: string }

const MONO = '12px ui-monospace, Consolas, monospace';

function pill(ctx: CanvasRenderingContext2D, p: OverlayPalette, x: number, y: number, text: string, border: string) {
  ctx.font = MONO;
  const w = ctx.measureText(text).width + 14;
  ctx.beginPath();
  ctx.roundRect(x - w / 2, y - 11, w, 22, 6);
  ctx.globalAlpha = 0.94; ctx.fillStyle = p.panel; ctx.fill(); ctx.globalAlpha = 1;
  ctx.strokeStyle = border; ctx.lineWidth = 1; ctx.stroke();
  ctx.fillStyle = p.ink; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText(text, x, y + 0.5);
}

/**
 * Draw the overlay in screen space (every frame; plans have tens of items, not thousands).
 * Order: corridors, contention rings, elevation flags, sites, then labels on top.
 */
export function drawOverlay(
  ctx: CanvasRenderingContext2D, p: OverlayPalette, o: PlanOverlay, layers: OverlayLayers, cam: Camera, vp: Viewport,
  sel: { selected: Hit | null; hovered: Hit | null; draft: Pt[] | null },
) {
  const toS = (x: number, y: number) => worldToScreen(cam, vp, x, y);
  const maxBudget = Math.max(0, ...o.corridors.map((c) => c.budget ?? 0));
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';

  const path = (pts: readonly Pt[]) => {
    ctx.beginPath();
    pts.forEach((q, i) => { const [x, y] = toS(q[0], q[1]); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
  };

  if (layers.corridors) {
    for (const c of o.corridors) {
      if (c.points.length < 2) continue;
      const w = corridorWidth(c.budget, maxBudget);
      const on = sel.selected?.kind === 'corridor' && sel.selected.id === c.id;
      const hov = sel.hovered?.kind === 'corridor' && sel.hovered.id === c.id;
      if (on || hov) {
        path(c.points); ctx.strokeStyle = p.accent; ctx.globalAlpha = on ? 0.25 : 0.14; ctx.lineWidth = w + 16; ctx.stroke(); ctx.globalAlpha = 1;
      }
      const tone = c.state === 'over' ? p.bad : null;
      if (c.kind === 'belt') {
        path(c.points); ctx.strokeStyle = tone ?? p.ink; ctx.globalAlpha = 0.82; ctx.lineWidth = w; ctx.stroke(); ctx.globalAlpha = 1;
      } else {
        // Pipes: a hollow stroke, so belts and pipes differ by shape as well as colour.
        path(c.points); ctx.strokeStyle = tone ?? p.accent; ctx.lineWidth = w + 3; ctx.stroke();
        path(c.points); ctx.strokeStyle = p.bg; ctx.lineWidth = Math.max(1, w - 1.5); ctx.stroke();
      }
    }
  }

  if (sel.draft && sel.draft.length) {
    path(sel.draft); ctx.setLineDash([6, 5]); ctx.strokeStyle = p.accent; ctx.lineWidth = 2; ctx.stroke(); ctx.setLineDash([]);
    for (const q of sel.draft) { const [x, y] = toS(q[0], q[1]); ctx.beginPath(); ctx.arc(x, y, 3.5, 0, Math.PI * 2); ctx.fillStyle = p.accent; ctx.fill(); }
  }

  if (layers.contention) {
    ctx.setLineDash([8, 5]); ctx.lineWidth = 2.5; ctx.strokeStyle = p.warn;
    for (const c of o.contended) {
      const [x, y] = toS(c.x, c.y);
      ctx.beginPath(); ctx.arc(x, y, 18, 0, Math.PI * 2);
      ctx.globalAlpha = 0.1; ctx.fillStyle = p.warn; ctx.fill(); ctx.globalAlpha = 1; ctx.stroke();
    }
    ctx.setLineDash([]);
  }

  if (layers.elevation) {
    for (const f of o.flags) {
      const [x, y] = toS(f.x, f.y);
      const ox = x + 10, oy = y - 10;
      ctx.beginPath();
      if (f.kind === 'high') { ctx.moveTo(ox, oy - 5); ctx.lineTo(ox + 5, oy + 4); ctx.lineTo(ox - 5, oy + 4); }
      else { ctx.moveTo(ox, oy + 5); ctx.lineTo(ox + 5, oy - 4); ctx.lineTo(ox - 5, oy - 4); }
      ctx.closePath(); ctx.fillStyle = p.warn; ctx.fill(); ctx.strokeStyle = p.bg; ctx.lineWidth = 1; ctx.stroke();
    }
  }

  if (layers.sites) {
    for (const s of o.sites) {
      const [x, y] = toS(s.x, s.y);
      if (x < -260 || y < -60 || x > vp.width + 260 || y > vp.height + 60) continue;
      const { w, h } = siteBox(s);
      const on = sel.selected?.kind === 'site' && sel.selected.id === s.id;
      const hov = sel.hovered?.kind === 'site' && sel.hovered.id === s.id;
      const bx = x - w / 2, by = y - h / 2;
      if (on) { ctx.beginPath(); ctx.roundRect(bx - 5, by - 5, w + 10, h + 10, 10); ctx.globalAlpha = 0.18; ctx.fillStyle = p.accent; ctx.fill(); ctx.globalAlpha = 1; }
      ctx.beginPath(); ctx.roundRect(bx, by, w, h, 6); ctx.fillStyle = p.panel; ctx.fill();
      ctx.strokeStyle = on || hov ? p.accent : p.ink; ctx.globalAlpha = on ? 1 : hov ? 0.9 : 0.55; ctx.lineWidth = on ? 2.5 : 1.2; ctx.stroke(); ctx.globalAlpha = 1;
      // Folded corner: a black box whose contents are not modelled.
      ctx.beginPath(); ctx.moveTo(bx + w - 14, by); ctx.lineTo(bx + w, by + 14); ctx.moveTo(bx + w - 8, by); ctx.lineTo(bx + w, by + 8);
      ctx.strokeStyle = p.muted; ctx.lineWidth = 1.2; ctx.stroke();
      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
      ctx.font = '600 14px system-ui, "Segoe UI", sans-serif'; ctx.fillStyle = p.ink;
      ctx.fillText(clip(ctx, s.name, w - 26), bx + 10, by + 19);
      ctx.font = MONO; ctx.fillStyle = p.muted;
      ctx.fillText(clip(ctx, s.sub, w - 16), bx + 10, by + 36);
    }
  }

  if (layers.corridors) {
    for (const c of o.corridors) {
      const m = polylineMidpoint(c.points);
      if (!m) continue;
      const [x, y] = toS(m.at[0], m.at[1]);
      if (x < -200 || y < -30 || x > vp.width + 200 || y > vp.height + 30) continue;
      const on = sel.selected?.kind === 'corridor' && sel.selected.id === c.id;
      pill(ctx, p, x, y, c.label, c.state === 'over' ? p.bad : on ? p.accent : p.line);
    }
  }
  if (layers.contention) {
    for (const c of o.contended) {
      const [x, y] = toS(c.x, c.y);
      pill(ctx, p, x, y + 32, c.label, p.warn);
    }
  }
}

function clip(ctx: CanvasRenderingContext2D, text: string, max: number): string {
  if (ctx.measureText(text).width <= max) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(`${t}…`).width > max) t = t.slice(0, -1);
  return `${t}…`;
}
