import { describe, expect, it } from 'vitest';
import {
  angleToValue, corridorWidth, dialMax, dialPoint, pointerAngle, polylineDistance, polylineLength, polylineMidpoint, snapToDetent, tierFor, valueToAngle,
} from '../../desktop/src/atlas/plan-geometry';
import { pickOverlay, siteBox, type PlanOverlay } from '../../desktop/src/atlas/plan-layer';

describe('corridor geometry', () => {
  const route = [[0, 0], [100, 0], [100, 100]] as const;

  it('measures distance to a polyline, including its ends', () => {
    expect(polylineDistance([50, 10], route)).toBeCloseTo(10);
    expect(polylineDistance([110, 50], route)).toBeCloseTo(10);
    expect(polylineDistance([-30, -40], route)).toBeCloseTo(50);
    expect(polylineDistance([0, 0], [])).toBe(Infinity);
    expect(polylineDistance([3, 4], [[0, 0]])).toBeCloseTo(5);
  });

  it('anchors labels halfway along the route by length', () => {
    expect(polylineLength(route)).toBe(200);
    expect(polylineMidpoint(route)!.at).toEqual([100, 0]);
    expect(polylineMidpoint([[0, 0], [10, 0]])!.at).toEqual([5, 0]);
    expect(polylineMidpoint([])).toBeNull();
  });

  it('draws width proportional to budget within a floor and a ceiling', () => {
    expect(corridorWidth(null, 600)).toBe(2);
    expect(corridorWidth(0, 600)).toBe(2);
    expect(corridorWidth(600, 600)).toBe(14);
    const a = corridorWidth(120, 600), b = corridorWidth(480, 600);
    expect(a).toBeGreaterThan(2);
    expect(b).toBeGreaterThan(a);
    expect(corridorWidth(10_000, 600)).toBe(14);
  });
});

describe('budget dial', () => {
  const detents = [{ rate: 60, label: 'Mk1' }, { rate: 120, label: 'Mk2' }, { rate: 270, label: 'Mk3' }, { rate: 480, label: 'Mk4' }];

  it('spans the largest detent, budget and cap with headroom', () => {
    const max = dialMax(detents, 300, 480);
    expect(max).toBeGreaterThanOrEqual(480 * 1.1);
    expect(max).toBeLessThan(1000);
    // Nothing known still gives a range a drag can use (not 0–2).
    expect(dialMax([], null, null)).toBe(1000);
    expect(dialMax([], 1, null)).toBeGreaterThanOrEqual(10);
  });

  it('maps values to angles and back', () => {
    expect(valueToAngle(0, 600)).toBe(0);
    expect(valueToAngle(600, 600)).toBeCloseTo(Math.PI);
    expect(valueToAngle(900, 600)).toBeCloseTo(Math.PI);
    expect(angleToValue(Math.PI / 2, 600)).toBeCloseTo(300);
    const [x, y] = dialPoint(300, 600, 110, 112, 80);
    expect(x).toBeCloseTo(110);
    expect(y).toBeCloseTo(32);
  });

  it('reads the pointer angle on the upper half only', () => {
    expect(pointerAngle(30, 112, 110, 112)).toBeCloseTo(0);
    expect(pointerAngle(110, 32, 110, 112)).toBeCloseTo(Math.PI / 2);
    expect(pointerAngle(190, 112, 110, 112)).toBeCloseTo(Math.PI);
    expect(pointerAngle(20, 150, 110, 112)).toBe(0);
    expect(pointerAngle(200, 150, 110, 112)).toBe(Math.PI);
  });

  it('snaps to a nearby detent and otherwise rounds', () => {
    expect(snapToDetent(268, detents, 600)).toBe(270);
    expect(snapToDetent(200.4, detents, 600)).toBe(200);
    expect(snapToDetent(3.14, [], 600)).toBe(3.1);
  });

  it('finds the smallest tier that carries a value', () => {
    expect(tierFor(100, detents)?.label).toBe('Mk2');
    expect(tierFor(120, detents)?.label).toBe('Mk2');
    expect(tierFor(500, detents)).toBeNull();
  });
});

describe('overlay picking', () => {
  const overlay: PlanOverlay = {
    sites: [{ id: 's1', name: 'North Pit', sub: '1 corridor', x: 0, y: 0 }],
    corridors: [{ id: 'c1', kind: 'belt', label: 'C1', points: [[0, 0], [100_000, 0]], budget: 240, load: null, state: 'na' }],
    contended: [], flags: [],
  };
  const cam = { cx: 0, cy: 0, scale: 0.001 };
  const vp = { width: 800, height: 600 };
  const all = { corridors: true, sites: true, contention: true, elevation: true };

  it('picks sites over corridors and corridors by stroke distance', () => {
    expect(pickOverlay(overlay, all, cam, vp, 400, 300)).toEqual({ kind: 'site', id: 's1' });
    expect(pickOverlay(overlay, all, cam, vp, 470, 303)).toEqual({ kind: 'corridor', id: 'c1' });
    expect(pickOverlay(overlay, all, cam, vp, 470, 340)).toBeNull();
    expect(pickOverlay(overlay, { ...all, corridors: false }, cam, vp, 470, 303)).toBeNull();
  });

  it('sizes site boxes for their text, within limits', () => {
    expect(siteBox({ id: 'a', name: 'X', sub: '', x: 0, y: 0 }).w).toBe(90);
    expect(siteBox({ id: 'a', name: 'X'.repeat(80), sub: '', x: 0, y: 0 }).w).toBe(240);
  });
});
