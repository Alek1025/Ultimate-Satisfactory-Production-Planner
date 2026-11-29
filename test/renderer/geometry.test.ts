import { describe, expect, it } from 'vitest';
import {
  MAX_SCALE, MIN_SCALE, PointIndex, WORLD_FRAME, boundsOf, fitCamera, formatDistance, formatPosition, gridStep, panBy, screenToWorld,
  tileLevel, tileWorldSize, visibleTiles, worldToScreen, zoomAt,
} from '../../desktop/src/atlas/geometry';

const vp = { width: 800, height: 600 };

describe('atlas camera', () => {
  it('round-trips world and screen coordinates', () => {
    const cam = { cx: 12_345, cy: -67_890, scale: 0.0021 };
    for (const [x, y] of [[0, 0], [WORLD_FRAME.minX, WORLD_FRAME.maxY], [100_000, -250_000]] as const) {
      const [sx, sy] = worldToScreen(cam, vp, x, y);
      const [wx, wy] = screenToWorld(cam, vp, sx, sy);
      expect(wx).toBeCloseTo(x, 6);
      expect(wy).toBeCloseTo(y, 6);
    }
  });

  it('puts north (negative world Y) at the top of the screen', () => {
    const cam = { cx: 0, cy: 0, scale: 0.001 };
    expect(worldToScreen(cam, vp, 0, -100_000)[1]).toBeLessThan(worldToScreen(cam, vp, 0, 100_000)[1]);
  });

  it('keeps the point under the cursor fixed while zooming', () => {
    const cam = { cx: 5_000, cy: 7_000, scale: 0.001 };
    const before = screenToWorld(cam, vp, 130, 470);
    const after = zoomAt(cam, vp, 2.5, 130, 470);
    expect(after.scale).toBeCloseTo(0.0025);
    const [wx, wy] = screenToWorld(after, vp, 130, 470);
    expect(wx).toBeCloseTo(before[0], 6);
    expect(wy).toBeCloseTo(before[1], 6);
  });

  it('clamps zoom to the scale limits', () => {
    expect(zoomAt({ cx: 0, cy: 0, scale: 0.4 }, vp, 100, 0, 0).scale).toBe(MAX_SCALE);
    expect(zoomAt({ cx: 0, cy: 0, scale: 2e-5 }, vp, 1e-4, 0, 0).scale).toBe(MIN_SCALE);
  });

  it('pans opposite to the drag in world space', () => {
    const cam = panBy({ cx: 0, cy: 0, scale: 0.01 }, 50, -20);
    expect(cam.cx).toBeCloseTo(-5_000);
    expect(cam.cy).toBeCloseTo(2_000);
  });

  it('fits bounds inside the viewport with the margin', () => {
    const cam = fitCamera(WORLD_FRAME, vp, 40);
    const [x0, y0] = worldToScreen(cam, vp, WORLD_FRAME.minX, WORLD_FRAME.minY);
    const [x1, y1] = worldToScreen(cam, vp, WORLD_FRAME.maxX, WORLD_FRAME.maxY);
    expect(x0).toBeGreaterThanOrEqual(39.999);
    expect(y0).toBeGreaterThanOrEqual(39.999);
    expect(x1).toBeLessThanOrEqual(760.001);
    expect(y1).toBeLessThanOrEqual(560.001);
    // A single point still gets a usable view.
    expect(fitCamera({ minX: 5, maxX: 5, minY: 5, maxY: 5 }, vp).scale).toBeGreaterThan(0);
  });

  it('computes bounds and ignores non-finite points', () => {
    expect(boundsOf([])).toBeNull();
    expect(boundsOf([{ x: 1, y: 2 }, { x: -3, y: 9 }, { x: NaN, y: 0 }])).toEqual({ minX: -3, maxX: 1, minY: 2, maxY: 9 });
  });
});

describe('grid steps and labels', () => {
  it('picks 1-2-5 metre steps at least minPx apart', () => {
    for (const scale of [1e-5, 3e-4, 0.001, 0.0137, 0.2]) {
      const { minor, major } = gridStep(scale, 72);
      expect(minor * scale).toBeGreaterThanOrEqual(72);
      const mantissa = minor / 10 ** Math.floor(Math.log10(minor) + 1e-9);
      expect([1, 2, 5]).toContain(Math.round(mantissa));
      expect(major / minor === 5 || major / minor === 2).toBe(true);
    }
  });

  it('labels distances in m or km with a true minus sign', () => {
    expect(formatDistance(0)).toBe('0');
    expect(formatDistance(50_000)).toBe('+500 m');
    expect(formatDistance(-150_000, 50_000)).toBe('−1.5 km');
    expect(formatDistance(300_000, 100_000)).toBe('+3 km');
    expect(formatPosition(-110_400, 241_600)).toBe('−1,104 / +2,416 m');
  });
});

describe('tiles', () => {
  it('chooses the nearest power-of-two level and covers the viewport', () => {
    const cam = { cx: 0, cy: 0, scale: 0.001 };
    const level = tileLevel(cam.scale);
    expect([tileLevel(1e-5), tileLevel(2e-5), level]).toEqual([0, 1, 7]);
    const tiles = visibleTiles(cam, vp);
    const size = tileWorldSize(level);
    const xs = tiles.map((t) => t.tx), ys = tiles.map((t) => t.ty);
    const [wx0, wy0] = screenToWorld(cam, vp, 0, 0);
    const [wx1, wy1] = screenToWorld(cam, vp, vp.width, vp.height);
    expect(Math.min(...xs) * size).toBeLessThanOrEqual(wx0);
    expect((Math.max(...xs) + 1) * size).toBeGreaterThanOrEqual(wx1);
    expect(Math.min(...ys) * size).toBeLessThanOrEqual(wy0);
    expect((Math.max(...ys) + 1) * size).toBeGreaterThanOrEqual(wy1);
  });
});

describe('PointIndex', () => {
  const pts = Array.from({ length: 400 }, (_, i) => ({ id: `n${i}`, x: (i % 20) * 37_000 - 300_000, y: Math.floor(i / 20) * 41_000 - 350_000 }));
  const index = new PointIndex(pts);

  it('finds the nearest point within the radius, matching brute force', () => {
    for (const [x, y] of [[0, 0], [-299_000, -349_000], [123_456, -7_890], [400_000, 500_000]] as const) {
      const radius = 30_000;
      const brute = pts
        .map((p) => ({ p, d: Math.hypot(p.x - x, p.y - y) }))
        .filter((e) => e.d <= radius)
        .sort((a, b) => a.d - b.d)[0]?.p ?? null;
      expect(index.nearest(x, y, radius)).toBe(brute);
    }
  });

  it('returns exactly the points inside a box', () => {
    const box = { minX: -100_000, maxX: 50_000, minY: -200_000, maxY: 0 };
    const expected = pts.filter((p) => p.x >= box.minX && p.x <= box.maxX && p.y >= box.minY && p.y <= box.maxY).map((p) => p.id).sort();
    expect(index.within(box).map((p) => p.id).sort()).toEqual(expected);
  });
});
