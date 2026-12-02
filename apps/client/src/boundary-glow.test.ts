import { describe, expect, test } from 'vitest';
import { Scene } from 'three';
import { BoundaryGlow, boundaryCurtain, GLOW_HEIGHT, GLOW_REACH, GLOW_REBUILD_MOVE } from './boundary-glow';

describe('boundaryCurtain', () => {
  // a 10 m square ring, on a slope y = x / 10
  const ring = new Float32Array([0, 0, 10, 0, 10, 10, 0, 10]);
  const g = boundaryCurtain(ring, (x) => x / 10, 4, 4);
  const pos = g.getAttribute('position');
  const uv = g.getAttribute('uv');

  test('pieces at most `step` long, closed back onto the first column', () => {
    // 4 edges of 10 m → 3 pieces each, plus the closing column; two vertices (foot, top) per column
    expect(pos.count).toBe((4 * 3 + 1) * 2);
    expect(g.getIndex()!.count).toBe(4 * 3 * 6);
    const last = pos.count - 2;
    expect([pos.getX(last), pos.getZ(last)]).toEqual([0, 0]);
    expect(uv.getX(last)).toBeCloseTo(40); // u: metres along the ring
  });

  test('follows the terrain: foot just under the ground, top `height` above it', () => {
    for (let c = 0; c < pos.count / 2; c++) {
      const ground = pos.getX(2 * c) / 10;
      expect(pos.getY(2 * c)).toBeLessThan(ground);
      expect(pos.getY(2 * c + 1)).toBeCloseTo(ground + 4);
      expect(uv.getY(2 * c + 1)).toBe(1);
    }
  });

  test('repeated closing point adds no zero-length piece', () => {
    const closed = boundaryCurtain(new Float32Array([0, 0, 10, 0, 10, 10, 0, 10, 0, 0]), () => 0, 4, 4);
    expect(closed.getAttribute('position').count).toBe(pos.count);
  });

  test('where the ground is not loaded the foot follows the ring\'s own heights', () => {
    // the ring at y 0, 10, 20, 30 at its corners; ground known only for x < 5
    const g2 = boundaryCurtain(ring, (x) => (x < 5 ? 100 : null), 5, 4, new Float32Array([0, 10, 20, 30]));
    const p = g2.getAttribute('position');
    const at = (x: number, z: number) => {
      for (let c = 0; c < p.count / 2; c++) if (p.getX(2 * c) === x && p.getZ(2 * c) === z) return p.getY(2 * c + 1) - 4;
      return NaN;
    };
    expect(at(0, 0)).toBeCloseTo(100); // known
    expect(at(10, 0)).toBeCloseTo(10); // the corner's height
    expect(at(10, 5)).toBeCloseTo(15); // half way between 10 and 20
  });
});

describe('BoundaryGlow near the focus only', () => {
  // a 20 km × 20 km square ring with a point every 25 m (3200 pieces), heights 7 m
  const ring: [number, number, number][] = [];
  for (let k = 0; k < 800; k++) ring.push([k * 25, 7, 0]);
  for (let k = 0; k < 800; k++) ring.push([20_000, 7, k * 25]);
  for (let k = 0; k < 800; k++) ring.push([20_000 - k * 25, 7, 20_000]);
  for (let k = 0; k < 800; k++) ring.push([0, 7, 20_000 - k * 25]);

  test('builds only the pieces within GLOW_REACH of the focus, looking only at those around it; none far from the ring', () => {
    const glow = new BoundaryGlow(new Scene(), ring, () => null);
    glow.update(0.016, 10_000, 30, 0);
    const s = glow.stats();
    // within 120 m of (10000, 30) along z = 0: ±117 m of ring, ~10 pieces of 25 m
    expect(s.pieces).toBeGreaterThanOrEqual(9);
    expect(s.pieces).toBeLessThanOrEqual(11);
    expect(s.visited).toBeLessThanOrEqual(20); // the cells around: not the 3200 pieces
    const pos = glow.mesh.geometry.getAttribute('position');
    for (let c = 0; c < pos.count; c++) expect(Math.abs(pos.getX(c) - 10_000)).toBeLessThanOrEqual(GLOW_REACH + 25);
    expect(pos.getY(1)).toBeCloseTo(7 + GLOW_HEIGHT); // (no ground loaded: the ring's height)
    glow.update(0.016, 10_000, 10_000, 0); // the middle of the city: nothing to build
    expect(glow.stats().pieces).toBe(0);
    expect(glow.mesh.visible).toBe(false);
  });

  test('builds again when the focus moved GLOW_REBUILD_MOVE, or the ground changed (refresh)', () => {
    let ground: number | null = null;
    const glow = new BoundaryGlow(new Scene(), ring, () => ground);
    glow.update(0.016, 10_000, 30, 0);
    const first = glow.mesh.geometry;
    glow.update(0.016, 10_000 + GLOW_REBUILD_MOVE - 1, 30, 0);
    expect(glow.mesh.geometry).toBe(first);
    ground = 3;
    glow.refresh();
    glow.update(0.016, 10_000 + GLOW_REBUILD_MOVE - 1, 30, 0);
    expect(glow.mesh.geometry).not.toBe(first);
    expect(glow.mesh.geometry.getAttribute('position').getY(1)).toBeCloseTo(3 + GLOW_HEIGHT);
    const second = glow.mesh.geometry;
    glow.update(0.016, 10_000 + 2 * GLOW_REBUILD_MOVE, 30, 0);
    expect(glow.mesh.geometry).not.toBe(second);
  });
});
