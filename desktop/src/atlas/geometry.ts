// Pure map math for the Atlas coordinate grid: camera, grid steps, tiles and hit testing.
// World units are centimetres (save positions), north up, so screen y grows with world Y.
// Nothing here touches the DOM, so it is unit-tested in Node.

/**
 * The coordinate frame used to frame an empty grid: the world square in cm (rewrite notes §7).
 * Only a frame for the default view; no map image or terrain is drawn.
 */
export const WORLD_FRAME = { minX: -324698.832, maxX: 425301.832, minY: -375000, maxY: 375000 } as const;

export interface Bounds { minX: number; maxX: number; minY: number; maxY: number }
export interface Viewport { width: number; height: number }
/** cx/cy: world point (cm) at the viewport centre. scale: screen px per cm. */
export interface Camera { cx: number; cy: number; scale: number }

/** 1 px = 1 km at the far end, 1 px = 2 cm at the near end. */
export const MIN_SCALE = 1e-5;
export const MAX_SCALE = 0.5;

export const clampScale = (s: number): number => Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));

export function worldToScreen(cam: Camera, vp: Viewport, x: number, y: number): [number, number] {
  return [(x - cam.cx) * cam.scale + vp.width / 2, (y - cam.cy) * cam.scale + vp.height / 2];
}

export function screenToWorld(cam: Camera, vp: Viewport, sx: number, sy: number): [number, number] {
  return [(sx - vp.width / 2) / cam.scale + cam.cx, (sy - vp.height / 2) / cam.scale + cam.cy];
}

/** Fit bounds into the viewport with a screen-pixel margin. Degenerate bounds get a 1 km box. */
export function fitCamera(b: Bounds, vp: Viewport, marginPx = 40): Camera {
  const w = Math.max(b.maxX - b.minX, 100_000);
  const h = Math.max(b.maxY - b.minY, 100_000);
  const availW = Math.max(vp.width - 2 * marginPx, 1);
  const availH = Math.max(vp.height - 2 * marginPx, 1);
  return { cx: (b.minX + b.maxX) / 2, cy: (b.minY + b.maxY) / 2, scale: clampScale(Math.min(availW / w, availH / h)) };
}

/** Zoom by `factor` keeping the world point under (sx, sy) fixed on screen. */
export function zoomAt(cam: Camera, vp: Viewport, factor: number, sx: number, sy: number): Camera {
  const scale = clampScale(cam.scale * factor);
  const [wx, wy] = screenToWorld(cam, vp, sx, sy);
  return { scale, cx: wx - (sx - vp.width / 2) / scale, cy: wy - (sy - vp.height / 2) / scale };
}

export function panBy(cam: Camera, dxPx: number, dyPx: number): Camera {
  return { ...cam, cx: cam.cx - dxPx / cam.scale, cy: cam.cy - dyPx / cam.scale };
}

export function visibleBounds(cam: Camera, vp: Viewport): Bounds {
  const [minX, minY] = screenToWorld(cam, vp, 0, 0);
  const [maxX, maxY] = screenToWorld(cam, vp, vp.width, vp.height);
  return { minX, minY, maxX, maxY };
}

export function boundsOf(points: Iterable<{ x: number; y: number }>): Bounds | null {
  let b: Bounds | null = null;
  for (const p of points) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    if (!b) b = { minX: p.x, maxX: p.x, minY: p.y, maxY: p.y };
    else {
      if (p.x < b.minX) b.minX = p.x;
      if (p.x > b.maxX) b.maxX = p.x;
      if (p.y < b.minY) b.minY = p.y;
      if (p.y > b.maxY) b.maxY = p.y;
    }
  }
  return b;
}

/**
 * Grid line spacing in cm: the smallest 1-2-5 × 10ⁿ metre step whose on-screen spacing is at least
 * `minPx`. `major` is every fifth (or second, for a 2-step) line.
 */
export function gridStep(scale: number, minPx = 72): { minor: number; major: number } {
  const minCm = minPx / scale;
  let p = 10 ** Math.floor(Math.log10(minCm));
  for (;;) {
    for (const m of [1, 2, 5]) {
      const step = m * p;
      if (step >= minCm) return { minor: step, major: step * (m === 2 ? 5 : m === 5 ? 2 : 5) };
    }
    p *= 10;
  }
}

/** Grid label for a coordinate in cm: "0", "+500 m", "−1.5 km". Uses a true minus sign. */
export function formatDistance(cm: number, step = 0): string {
  const m = cm / 100;
  if (Math.abs(m) < 1e-6) return '0';
  const sign = m > 0 ? '+' : '−';
  const abs = Math.abs(m);
  if (abs >= 1000 || step >= 100_000) {
    // Enough decimals that neighbouring grid lines get distinct labels.
    const digits = step <= 0 || step >= 100_000 ? (Number.isInteger(abs / 1000) ? 0 : 1) : step >= 10_000 ? 1 : step >= 1_000 ? 2 : 3;
    return `${sign}${trim((abs / 1000).toFixed(digits))} km`;
  }
  return `${sign}${trim(abs.toFixed(abs < 10 ? 1 : 0))} m`;
}

const trim = (s: string) => (s.includes('.') ? s.replace(/\.?0+$/, '') : s);

/** Readout like "−1,104 / +2,416 m" for a world point (cm). */
export function formatPosition(x: number, y: number): string {
  const f = (cm: number) => {
    const m = Math.round(cm / 100);
    return (m > 0 ? '+' : m < 0 ? '−' : '') + Math.abs(m).toLocaleString('en-US');
  };
  return `${f(x)} / ${f(y)} m`;
}

/** First multiple of `step` at or after `from`. */
export function firstLine(from: number, step: number): number {
  return Math.ceil(from / step) * step;
}

// ---------- tiles ----------

/** Tiles are TILE_PX square on screen at their own level's scale. */
export const TILE_PX = 256;
/** Level 0 scale: 1 px = 1 km. Each level doubles. */
export const BASE_SCALE = 1e-5;

/** The tile level whose scale is nearest the camera scale (in log space). */
export function tileLevel(scale: number): number {
  return Math.round(Math.log2(scale / BASE_SCALE));
}

export const levelScale = (level: number): number => BASE_SCALE * 2 ** level;
/** World size (cm) of one tile edge at a level. */
export const tileWorldSize = (level: number): number => TILE_PX / levelScale(level);

export interface TileKey { level: number; tx: number; ty: number }
export const tileId = (k: TileKey): string => `${k.level}/${k.tx}/${k.ty}`;

export function visibleTiles(cam: Camera, vp: Viewport, level = tileLevel(cam.scale)): TileKey[] {
  const b = visibleBounds(cam, vp);
  const size = tileWorldSize(level);
  const out: TileKey[] = [];
  const x0 = Math.floor(b.minX / size), x1 = Math.floor(b.maxX / size);
  const y0 = Math.floor(b.minY / size), y1 = Math.floor(b.maxY / size);
  for (let ty = y0; ty <= y1; ty++) for (let tx = x0; tx <= x1; tx++) out.push({ level, tx, ty });
  return out;
}

// ---------- hit testing ----------

export interface Located { x: number; y: number }

/** A uniform-bucket spatial index over world points for nearest-point picking. */
export class PointIndex<T extends Located> {
  private readonly buckets = new Map<string, T[]>();
  constructor(readonly items: readonly T[], private readonly cell = 50_000) {
    for (const it of items) {
      if (!Number.isFinite(it.x) || !Number.isFinite(it.y)) continue;
      const k = this.key(Math.floor(it.x / cell), Math.floor(it.y / cell));
      const list = this.buckets.get(k);
      if (list) list.push(it);
      else this.buckets.set(k, [it]);
    }
  }
  private key(i: number, j: number) { return `${i},${j}`; }

  /** Nearest item within `radius` cm of (x, y), or null. Ties go to the earlier item. */
  nearest(x: number, y: number, radius: number): T | null {
    const r = Math.ceil(radius / this.cell);
    const ci = Math.floor(x / this.cell), cj = Math.floor(y / this.cell);
    let best: T | null = null;
    let bestD = radius * radius;
    for (let j = cj - r; j <= cj + r; j++) {
      for (let i = ci - r; i <= ci + r; i++) {
        for (const it of this.buckets.get(this.key(i, j)) ?? []) {
          const d = (it.x - x) ** 2 + (it.y - y) ** 2;
          if (d <= bestD && (best === null || d < bestD)) { best = it; bestD = d; }
        }
      }
    }
    return best;
  }

  /** Items whose point lies inside the bounds (for drawing a tile). */
  within(b: Bounds): T[] {
    const out: T[] = [];
    const i0 = Math.floor(b.minX / this.cell), i1 = Math.floor(b.maxX / this.cell);
    const j0 = Math.floor(b.minY / this.cell), j1 = Math.floor(b.maxY / this.cell);
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        for (const it of this.buckets.get(this.key(i, j)) ?? []) {
          if (it.x >= b.minX && it.x <= b.maxX && it.y >= b.minY && it.y <= b.maxY) out.push(it);
        }
      }
    }
    return out;
  }
}
