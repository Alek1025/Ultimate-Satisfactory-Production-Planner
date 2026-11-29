// Pure map math for the plan overlay on the Atlas: corridor strokes, hit testing, label anchors and
// the budget dial. World units are cm, as in geometry.ts. Nothing here touches the DOM.

export type Pt = readonly [number, number];

/** Squared distance from p to the segment a-b. */
export function segmentDistance2(p: Pt, a: Pt, b: Pt): number {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const x = a[0] + t * dx - p[0], y = a[1] + t * dy - p[1];
  return x * x + y * y;
}

/** Distance from p to a polyline (Infinity for fewer than one point). */
export function polylineDistance(p: Pt, pts: readonly Pt[]): number {
  if (pts.length === 0) return Infinity;
  if (pts.length === 1) return Math.hypot(p[0] - pts[0]![0], p[1] - pts[0]![1]);
  let best = Infinity;
  for (let i = 1; i < pts.length; i++) best = Math.min(best, segmentDistance2(p, pts[i - 1]!, pts[i]!));
  return Math.sqrt(best);
}

export function polylineLength(pts: readonly Pt[]): number {
  let L = 0;
  for (let i = 1; i < pts.length; i++) L += Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1]);
  return L;
}

/** The point halfway along a polyline by length (label anchor), and the direction there. */
export function polylineMidpoint(pts: readonly Pt[]): { at: Pt; angle: number } | null {
  if (pts.length === 0) return null;
  if (pts.length === 1) return { at: pts[0]!, angle: 0 };
  const half = polylineLength(pts) / 2;
  let run = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!, b = pts[i]!;
    const seg = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (run + seg >= half || i === pts.length - 1) {
      const t = seg > 0 ? Math.min(1, (half - run) / seg) : 0;
      return { at: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], angle: Math.atan2(b[1] - a[1], b[0] - a[0]) };
    }
    run += seg;
  }
  return { at: pts[pts.length - 1]!, angle: 0 };
}

/**
 * Screen stroke width of a corridor: proportional to its budget (legend "width ∝ budget"), with a
 * floor so a zero budget stays visible and a ceiling so trunks never swamp the map.
 */
export function corridorWidth(budget: number | null, maxBudget: number): number {
  if (budget === null || !Number.isFinite(budget) || budget <= 0) return 2;
  const ref = Math.max(maxBudget, 1);
  return Math.min(14, 2 + 12 * Math.sqrt(budget / ref));
}

// ---------------------------------------------------------------- budget dial

export interface Detent { rate: number; label: string }

/**
 * Semicircular dial. Angle 0 is the left end (value 0) and π the right end (value `max`).
 * `max` is chosen so the largest detent and the budget fit with some headroom.
 */
export function dialMax(detents: readonly Detent[], budget: number | null, cap: number | null): number {
  const known = Math.max(0, budget ?? 0, cap ?? 0, ...detents.map((d) => d.rate));
  // Nothing known (no budget, no tier from the Docs file): a plain 0–1,000 range to drag in.
  if (known <= 0) return 1000;
  const top = Math.max(10, known);
  const mag = 10 ** Math.floor(Math.log10(top * 1.1));
  return Math.ceil((top * 1.1) / mag) * mag;
}

export function valueToAngle(value: number, max: number): number {
  return Math.PI * Math.max(0, Math.min(1, value / max));
}

export function angleToValue(angle: number, max: number): number {
  return Math.max(0, Math.min(max, (angle / Math.PI) * max));
}

/** Point on the dial arc for a value; `cy` is the dial's centre (bottom of the semicircle). */
export function dialPoint(value: number, max: number, cx: number, cy: number, r: number): [number, number] {
  const a = valueToAngle(value, max);
  return [cx - r * Math.cos(a), cy - r * Math.sin(a)];
}

/** The angle of a pointer at (x, y) relative to the dial centre, clamped to the upper half. */
export function pointerAngle(x: number, y: number, cx: number, cy: number): number {
  const a = Math.atan2(cy - y, cx - x); // 0 at the left, π/2 straight up, π at the right
  if (a < 0) return x < cx ? 0 : Math.PI;
  return a;
}

/**
 * Snap a dragged value to the nearest detent when it is within `tolerance` of the dial range,
 * otherwise round to a step of 1 (or 0.1 below 10). Detents are tier rates from the Docs file.
 */
export function snapToDetent(value: number, detents: readonly Detent[], max: number, tolerance = 0.025): number {
  let best: Detent | null = null;
  for (const d of detents) if (!best || Math.abs(d.rate - value) < Math.abs(best.rate - value)) best = d;
  if (best && Math.abs(best.rate - value) <= tolerance * max) return best.rate;
  return value < 10 ? Math.round(value * 10) / 10 : Math.round(value);
}

/** The smallest detent at or above a value (the hardware tier the budget needs), or null. */
export function tierFor(value: number, detents: readonly Detent[]): Detent | null {
  let best: Detent | null = null;
  for (const d of detents) if (d.rate >= value - 1e-9 && (!best || d.rate < best.rate)) best = d;
  return best;
}
