// Canvas 2D drawing for the coordinate-grid Atlas.
//
// Static content (grid lines and node markers) is drawn into 256 px tiles at the camera scale and
// cached, so panning only blits. While a zoom is in progress the old tiles are stretched as a
// placeholder; once the scale settles they are rebuilt crisp. Screen-fixed content (grid labels,
// selection, hover) is drawn on top every frame.
import { resourceColor } from './resource-color';
import { EMPTY_OVERLAY, drawOverlay, type Hit, type OverlayLayers, type PlanOverlay } from './plan-layer';
import type { Pt } from './plan-geometry';
import {
  type Bounds, type Camera, type Viewport, PointIndex, TILE_PX, firstLine, formatDistance, gridStep, visibleBounds, worldToScreen,
} from './geometry';

export type Purity = 'impure' | 'normal' | 'pure';
export type MarkerKind = 'resource-node' | 'well-satellite' | 'well-core' | 'geyser' | 'other';

export interface MapPoint {
  id: string;
  x: number;
  y: number;
  kind: MarkerKind;
  purity: Purity | null;
  resource: string | null;
}

export interface Palette {
  dark: boolean;
  bg: string; panel: string; line: string; ink: string; muted: string; accent: string; warn: string; bad: string; ok: string; plan: string;
}

export function readPalette(el: Element = document.documentElement): Palette {
  const cs = getComputedStyle(el);
  const t = (n: string) => cs.getPropertyValue(n).trim();
  return { dark: el.getAttribute('data-theme') === 'dark', bg: t('--bg'), panel: t('--panel'), line: t('--line'), ink: t('--ink'), muted: t('--muted'), accent: t('--accent'), warn: t('--warn'), bad: t('--bad'), ok: t('--ok'), plan: t('--plan') };
}

export interface Layers { grid: boolean; nodes: boolean }

export const DEFAULT_OVERLAY_LAYERS: OverlayLayers = { corridors: true, sites: true, contention: true, elevation: true };

export interface FrameOverlay {
  selected: string | null;
  hovered: string | null;
  /** Plan selection and hover (sites, corridors). */
  planSelected?: Hit | null;
  planHovered?: Hit | null;
  /** Corridor being drawn (world points). */
  draft?: Pt[] | null;
}

const markerRadius = (scale: number) => (scale < 6e-4 ? 4 : scale < 2e-3 ? 5.5 : 7);

function markerPath(ctx: CanvasRenderingContext2D, kind: MarkerKind, x: number, y: number, r: number) {
  ctx.beginPath();
  if (kind === 'well-core') {
    ctx.arc(x, y, r, 0, Math.PI * 2);
  } else if (kind === 'geyser') {
    ctx.moveTo(x, y - r); ctx.lineTo(x + r, y + r * 0.8); ctx.lineTo(x - r, y + r * 0.8); ctx.closePath();
  } else {
    const rr = kind === 'well-satellite' ? r * 0.75 : r;
    ctx.moveTo(x, y - rr); ctx.lineTo(x + rr, y); ctx.lineTo(x, y + rr); ctx.lineTo(x - rr, y); ctx.closePath();
  }
}

/** Purity is encoded by fill, never by colour alone: pure filled, normal outline, impure dashed, unknown faint. */
export function drawMarker(ctx: CanvasRenderingContext2D, p: Palette, pt: MapPoint, x: number, y: number, r: number) {
  markerPath(ctx, pt.kind, x, y, r);
  ctx.lineWidth = 1.5;
  ctx.setLineDash(pt.purity === 'impure' ? [2, 2] : pt.purity === null ? [1.5, 2.5] : []);
  const color = resourceColor(pt.resource, p.dark);
  ctx.strokeStyle = color ?? (pt.purity === null ? p.muted : p.ink);
  if (pt.purity === 'pure') { ctx.fillStyle = color ?? p.ink; ctx.fill(); }
  else { ctx.fillStyle = p.bg; ctx.fill(); }
  ctx.stroke();
  ctx.setLineDash([]);
}

function drawGridLines(ctx: CanvasRenderingContext2D, p: Palette, scale: number, b: Bounds, toX: (x: number) => number, toY: (y: number) => number) {
  const { minor, major } = gridStep(scale);
  const line = (isMajor: boolean, isAxis: boolean) => {
    ctx.strokeStyle = isAxis ? p.muted : p.line;
    ctx.globalAlpha = isAxis ? 0.55 : isMajor ? 1 : 0.55;
    ctx.lineWidth = isAxis ? 1.25 : 1;
  };
  for (let x = firstLine(b.minX, minor); x <= b.maxX; x += minor) {
    const sx = Math.round(toX(x)) + 0.5;
    line(Math.abs(x % major) < 1e-6, Math.abs(x) < 1e-6);
    ctx.beginPath(); ctx.moveTo(sx, toY(b.minY)); ctx.lineTo(sx, toY(b.maxY)); ctx.stroke();
  }
  for (let y = firstLine(b.minY, minor); y <= b.maxY; y += minor) {
    const sy = Math.round(toY(y)) + 0.5;
    line(Math.abs(y % major) < 1e-6, Math.abs(y) < 1e-6);
    ctx.beginPath(); ctx.moveTo(toX(b.minX), sy); ctx.lineTo(toX(b.maxX), sy); ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

interface Tile { canvas: HTMLCanvasElement | OffscreenCanvas; tx: number; ty: number }

const createCanvas = (w: number, h: number): HTMLCanvasElement | OffscreenCanvas => {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
};

/** Grid and node tiles built for one scale. */
class TileSet {
  readonly tiles = new Map<string, Tile>();
  readonly worldSize: number;
  constructor(readonly scale: number, readonly dpr: number) { this.worldSize = TILE_PX / scale; }
}

export class AtlasRenderer {
  private current: TileSet | null = null;
  private stale: TileSet | null = null;
  private index: PointIndex<MapPoint> = new PointIndex([]);
  private palette: Palette | null = null;
  private layers: Layers = { grid: true, nodes: true };
  private overlay: PlanOverlay = EMPTY_OVERLAY;
  private overlayLayers: OverlayLayers = DEFAULT_OVERLAY_LAYERS;
  /** Tiles built per frame at most, so a big jump in view never stalls a frame. */
  private readonly budget = 48;

  setPoints(points: readonly MapPoint[]) { this.index = new PointIndex(points); this.invalidate(); }
  get points(): PointIndex<MapPoint> { return this.index; }
  setPalette(p: Palette) { this.palette = p; this.invalidate(); }
  setLayers(l: Layers) { this.layers = l; this.invalidate(); }
  /** The plan overlay is drawn every frame, so changing it never rebuilds tiles. */
  setOverlay(o: PlanOverlay) { this.overlay = o; }
  get planOverlay(): PlanOverlay { return this.overlay; }
  setOverlayLayers(l: OverlayLayers) { this.overlayLayers = l; }
  get planLayers(): OverlayLayers { return this.overlayLayers; }
  invalidate() { this.current = null; this.stale = null; }

  /** Rebuild at the camera scale (call when a zoom gesture settles). */
  settle(cam: Camera, dpr: number) {
    if (this.current && this.current.scale === cam.scale && this.current.dpr === dpr) return;
    this.stale = this.current ?? this.stale;
    this.current = new TileSet(cam.scale, dpr);
  }

  /** Draws one frame. Returns true when tiles are still missing and another frame is needed. */
  draw(ctx: CanvasRenderingContext2D, cam: Camera, vp: Viewport, dpr: number, overlay: FrameOverlay): boolean {
    const p = this.palette;
    if (!p) return false;
    if (!this.current) this.current = new TileSet(cam.scale, dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = p.bg;
    ctx.fillRect(0, 0, vp.width, vp.height);

    const set = this.current;
    const exact = set.scale === cam.scale && set.dpr === dpr;
    let pending: boolean;
    if (exact) {
      // While rebuilding after a zoom, the stretched old tiles sit underneath the opaque new ones.
      if (this.stale && this.stale.dpr === dpr) this.blit(ctx, this.stale, cam, vp, false);
      pending = this.blit(ctx, set, cam, vp, true);
      if (!pending) this.stale = null;
    } else {
      // Mid-zoom: stretch what we have; the caller calls settle() once the scale stops changing.
      const fallback = this.stale && this.stale.dpr === dpr ? this.stale : set;
      this.blit(ctx, fallback, cam, vp, false);
      pending = true;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (this.layers.grid) this.drawGridLabels(ctx, p, cam, vp);
    drawOverlay(ctx, p, this.overlay, this.overlayLayers, cam, vp, {
      selected: overlay.planSelected ?? null, hovered: overlay.planHovered ?? null, draft: overlay.draft ?? null,
    });
    this.drawHighlights(ctx, p, cam, vp, overlay);
    return pending;
  }

  private blit(ctx: CanvasRenderingContext2D, set: TileSet, cam: Camera, vp: Viewport, build: boolean): boolean {
    const b = visibleBounds(cam, vp);
    const size = set.worldSize;
    const k = cam.scale / set.scale;
    let built = 0;
    let missing = false;
    for (let ty = Math.floor(b.minY / size); ty <= Math.floor(b.maxY / size); ty++) {
      for (let tx = Math.floor(b.minX / size); tx <= Math.floor(b.maxX / size); tx++) {
        const id = `${tx},${ty}`;
        let tile = set.tiles.get(id);
        if (!tile && build) {
          if (built < this.budget) { tile = this.buildTile(set, tx, ty); set.tiles.set(id, tile); built++; }
          else missing = true;
        }
        if (!tile) continue;
        const [sx, sy] = worldToScreen(cam, vp, tx * size, ty * size);
        // Draw in device pixels, snapped, so adjacent tiles meet without seams.
        const dx = Math.round(sx * set.dpr), dy = Math.round(sy * set.dpr);
        const dw = Math.round((sx + TILE_PX * k) * set.dpr) - dx, dh = Math.round((sy + TILE_PX * k) * set.dpr) - dy;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.drawImage(tile.canvas, dx, dy, dw, dh);
      }
    }
    if (set.tiles.size > 600) this.prune(set, b);
    return missing;
  }

  private prune(set: TileSet, keep: Bounds) {
    const size = set.worldSize;
    for (const [id, t] of set.tiles) {
      const x = t.tx * size, y = t.ty * size;
      if (x + size < keep.minX - size * 4 || x > keep.maxX + size * 4 || y + size < keep.minY - size * 4 || y > keep.maxY + size * 4) set.tiles.delete(id);
    }
  }

  private buildTile(set: TileSet, tx: number, ty: number): Tile {
    const p = this.palette!;
    const px = Math.round(TILE_PX * set.dpr);
    const canvas = createCanvas(px, px);
    const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
    ctx.setTransform(set.dpr, 0, 0, set.dpr, 0, 0);
    const size = set.worldSize;
    const ox = tx * size, oy = ty * size;
    const toX = (x: number) => (x - ox) * set.scale, toY = (y: number) => (y - oy) * set.scale;
    const b: Bounds = { minX: ox, minY: oy, maxX: ox + size, maxY: oy + size };
    ctx.fillStyle = p.bg;
    ctx.fillRect(0, 0, TILE_PX, TILE_PX);
    if (this.layers.grid) drawGridLines(ctx, p, set.scale, b, toX, toY);
    if (this.layers.nodes) {
      const r = markerRadius(set.scale);
      const pad = (r + 2) / set.scale; // markers straddling the tile edge are drawn in both tiles
      for (const pt of this.index.within({ minX: b.minX - pad, minY: b.minY - pad, maxX: b.maxX + pad, maxY: b.maxY + pad })) {
        drawMarker(ctx, p, pt, toX(pt.x), toY(pt.y), r);
      }
    }
    return { canvas, tx, ty };
  }

  private drawGridLabels(ctx: CanvasRenderingContext2D, p: Palette, cam: Camera, vp: Viewport) {
    const { minor, major } = gridStep(cam.scale);
    const b = visibleBounds(cam, vp);
    ctx.font = '12px ui-monospace, Consolas, monospace';
    ctx.fillStyle = p.muted;
    ctx.textAlign = 'left';
    const step = major / minor >= 5 && major * cam.scale < 400 ? major : minor;
    // Labels are save coordinates (X east, Y south), matching every position readout.
    // Eastings run along the bottom edge, above the readouts; map cards sit along the top.
    ctx.textBaseline = 'bottom';
    const xRow = vp.height - 46;
    for (let x = firstLine(b.minX, step); x <= b.maxX; x += step) {
      const [sx] = worldToScreen(cam, vp, x, 0);
      if (sx < 40) continue;
      ctx.fillText(formatDistance(x, step), sx + 4, xRow);
    }
    for (let y = firstLine(b.minY, step); y <= b.maxY; y += step) {
      const [, sy] = worldToScreen(cam, vp, 0, y);
      if (sy < 30 || sy > xRow - 16) continue;
      ctx.fillText(formatDistance(y, step), 6, sy - 3);
    }
  }

  private drawHighlights(ctx: CanvasRenderingContext2D, p: Palette, cam: Camera, vp: Viewport, o: FrameOverlay) {
    const r = markerRadius(cam.scale);
    for (const [id, isSel] of [[o.hovered, false], [o.selected, true]] as const) {
      if (!id) continue;
      const pt = this.index.items.find((it) => it.id === id);
      if (!pt) continue;
      const [x, y] = worldToScreen(cam, vp, pt.x, pt.y);
      if (x < -20 || y < -20 || x > vp.width + 20 || y > vp.height + 20) continue;
      if (isSel) {
        ctx.beginPath(); ctx.arc(x, y, r + 9, 0, Math.PI * 2);
        ctx.fillStyle = p.accent; ctx.globalAlpha = 0.18; ctx.fill(); ctx.globalAlpha = 1;
      }
      drawMarker(ctx, p, pt, x, y, r);
      markerPath(ctx, pt.kind, x, y, r + 3);
      ctx.strokeStyle = p.accent; ctx.lineWidth = isSel ? 2.5 : 1.5;
      ctx.stroke();
    }
  }
}
