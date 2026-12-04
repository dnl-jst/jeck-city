import { describe, expect, test } from 'vitest';
import { ActiveSet } from './active';
import { ChunkDirectory, type ChunkEntry } from './directory';

const entry = (ix: number, iz: number): ChunkEntry => ({
  key: `${ix}_${iz}`, ix, iz, glb: null, sim: { file: `sim_${ix}_${iz}.bin`, bytes: 0 }, obj: null, cars: 0, bikes: 0, lamps: 0,
});

/** Chunks −5..5 × −5..5. */
function dir(): ChunkDirectory {
  const out: ChunkEntry[] = [];
  for (let iz = -5; iz <= 5; iz++) for (let ix = -5; ix <= 5; ix++) out.push(entry(ix, iz));
  return new ChunkDirectory(out);
}

/** Distance from (x, z) to chunk key's square. */
function rect(key: string, x: number, z: number): number {
  const [ix, iz] = key.split('_').map(Number) as [number, number];
  return Math.hypot(Math.max(ix * 200 - x, 0, x - (ix + 1) * 200), Math.max(iz * 200 - z, 0, z - (iz + 1) * 200));
}

describe('ActiveSet', () => {
  test('need: every chunk within 160 m of a point (to its square); want: up to 260 m, nearest first', () => {
    const a = new ActiveSet(dir());
    const p = { x: 50, z: 30 };
    const { need, want, drop } = a.plan([p]);
    const all = dir().chunks.map((e) => e.key);
    expect(new Set(need)).toEqual(new Set(all.filter((k) => rect(k, p.x, p.z) <= 160)));
    expect(new Set(want)).toEqual(new Set(all.filter((k) => rect(k, p.x, p.z) > 160 && rect(k, p.x, p.z) <= 260)));
    const d = want.map((k) => rect(k, p.x, p.z));
    expect(d).toEqual([...d].sort((x, y) => x - y));
    expect(drop).toEqual([]);
    expect(need).toContain('0_0');
    expect(need).toContain('-1_0'); // 50 m away
    expect(want).toContain('1_1'); // 150 m in x and 170 m in z: 226 m
  });

  test('several points: the union, each chunk once, by its distance to the nearest point', () => {
    const a = new ActiveSet(dir());
    const pts = [{ x: 100, z: 100 }, { x: 700, z: 100 }];
    const { need, want } = a.plan(pts);
    const near = (k: string) => Math.min(...pts.map((p) => rect(k, p.x, p.z)));
    expect(new Set(need).size).toBe(need.length);
    expect(new Set(want).size).toBe(want.length);
    for (const k of dir().chunks.map((e) => e.key)) {
      expect(need.includes(k)).toBe(near(k) <= 160);
      expect(want.includes(k)).toBe(near(k) > 160 && near(k) <= 260);
    }
    const d = want.map(near);
    expect(d).toEqual([...d].sort((x, y) => x - y));
  });

  test('drop: the loaded chunks beyond 400 m of every point; between 260 and 400 m they stay', () => {
    const a = new ActiveSet(dir());
    const loaded = ['0_0', '2_0', '3_0', '-5_-5'];
    // (2_0 is 300 m from x = 100: kept; 3_0 500 m: dropped)
    expect(a.plan([{ x: 100, z: 100 }], loaded).drop).toEqual(['3_0', '-5_-5']);
  });

  test('no points: nothing is dropped (and nothing needed); a point far outside drops every loaded chunk', () => {
    const a = new ActiveSet(dir());
    const loaded = ['0_0', '2_0', '-5_-5'];
    expect(a.plan([], loaded)).toEqual({ need: [], want: [], drop: [] });
    expect(a.plan([{ x: 50_000, z: 50_000 }], loaded).drop).toEqual(loaded);
  });

  test('distances can be set', () => {
    const a = new ActiveSet(dir(), { need: 0, want: 10, drop: 20 });
    const { need, want } = a.plan([{ x: 100, z: 100 }]);
    expect(need).toEqual(['0_0']);
    expect(want).toEqual([]);
    expect(a.plan([{ x: 195, z: 100 }]).want).toEqual(['1_0']);
  });

  test('a point outside the directory plans nothing to load', () => {
    const a = new ActiveSet(dir());
    expect(a.plan([{ x: 5000, z: 5000 }])).toEqual({ need: [], want: [], drop: [] });
  });
});
