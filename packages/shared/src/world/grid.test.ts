import { describe, expect, test } from 'vitest';
import { SortedIds, SpatialGrid } from './grid';

describe('SpatialGrid', () => {
  test('near() equals a pass over every point, ascending, through moves and deletes (negative and cell-edge points too)', () => {
    let s = 1;
    const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
    const g = new SpatialGrid<number>(32), at = new Map<number, [number, number]>();
    const put = (id: number, x: number, z: number) => { g.set(id, x, z); at.set(id, [x, z]); };
    for (let id = 0; id < 2000; id++) put(id, (rnd() - 0.5) * 1000, (rnd() - 0.5) * 1000);
    put(5000, 64, -32); // on cell corners
    put(5001, 0, 0);
    const check = (x: number, z: number, r: number) => {
      const want = [...at].filter(([, [px, pz]]) => Math.hypot(px - x, pz - z) <= r).map(([id]) => id).sort((a, b) => a - b);
      expect(g.near(x, z, r)).toEqual(want);
    };
    for (let k = 0; k < 200; k++) {
      check((rnd() - 0.5) * 1100, (rnd() - 0.5) * 1100, [0, 3, 32, 60, 150][k % 5]!);
      const id = Math.floor(rnd() * 2000);
      if (k % 3 === 0) { g.delete(id); at.delete(id); } else put(id, at.get(id)?.[0] ?? 0 + rnd() * 40, (at.get(id)?.[1] ?? 0) + rnd() * 40);
    }
    check(64, -32, 0);
    check(0, 0, 32);
    g.delete(424242); // not in it: no-op
  });

  test('a query from infinitely or absurdly far away, or with NaN, ends and gives what a pass gives', () => {
    const g = new SpatialGrid<number>(32);
    g.set(1, 0, 0);
    g.set(2, 1e300, 5);
    expect(g.near(Infinity, 0, 150)).toEqual([]);
    expect(g.near(NaN, 0, 150)).toEqual([]);
    expect(g.near(1e300, 0, 150)).toEqual([2]);
    expect(g.near(0, 0, Infinity)).toEqual([1, 2]);
  });
});

describe('SortedIds', () => {
  test('ascending, no duplicates, has/delete', () => {
    const s = new SortedIds();
    for (const i of [5, 1, 9, 5, 3, 1]) s.add(i);
    expect(s.list).toEqual([1, 3, 5, 9]);
    s.delete(5);
    s.delete(7);
    expect([s.list, s.has(3), s.has(5)]).toEqual([[1, 3, 9], true, false]);
  });
});
