import { expect, test } from 'vitest';
import { ChunkDirectory, type ChunkEntry } from './directory';

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const entry = (ix: number, iz: number, cars: number, bikes: number, lamps: number): ChunkEntry => ({
  key: `${ix}_${iz}`, ix, iz, glb: { file: `chunk_${ix}_${iz}.glb`, bytes: 10 }, sim: { file: `sim_${ix}_${iz}.bin`, bytes: 20 }, obj: null, cars, bikes, lamps,
});

/** A ragged set of chunks in pipeline order (iz, then ix), with random counts, many of them zero. */
function chunks(seed: number, big = false): ChunkEntry[] {
  const r = rng(seed), out: ChunkEntry[] = [];
  for (let iz = -6; iz <= 6; iz++) for (let ix = -8; ix <= 9; ix++) {
    if (r() < 0.25) continue;
    const c = () => (r() < 0.3 ? 0 : Math.floor(r() * (big ? 2000 : 12)));
    out.push(entry(ix, iz, c(), c(), c()));
  }
  return out;
}

const KINDS = ['car', 'bike', 'lamp'] as const;
const count = (e: ChunkEntry, k: (typeof KINDS)[number]) => (k === 'car' ? e.cars : k === 'bike' ? e.bikes : e.lamps);

test('firstId and locate are inverse of each other (zero-count chunks, totals above 65 535)', () => {
  for (const [seed, big] of [[1, false], [2, false], [3, true]] as const) {
    const list = chunks(seed, big);
    const dir = new ChunkDirectory(list);
    for (const k of KINDS) {
      let id = 0;
      for (const e of list) {
        expect(dir.firstId(k, e.key)).toBe(id);
        for (let i = 0; i < count(e, k); i++) {
          if (!big || i % 97 === 0 || i === count(e, k) - 1) expect(dir.locate(k, id + i)).toEqual({ key: e.key, index: i });
        }
        id += count(e, k);
      }
      expect(dir.total(k)).toBe(id);
      if (big) expect(id).toBeGreaterThan(65535);
    }
  }
});

test('locate rejects ids outside [0, total)', () => {
  const dir = new ChunkDirectory(chunks(4));
  for (const k of KINDS) {
    expect(() => dir.locate(k, dir.total(k))).toThrow();
    expect(() => dir.locate(k, -1)).toThrow();
    expect(() => dir.locate(k, 0.5)).toThrow();
  }
  const none = new ChunkDirectory([entry(0, 0, 0, 0, 0)]);
  expect(none.total('car')).toBe(0);
  expect(() => none.locate('car', 0)).toThrow();
});

test('entry, firstId of an unknown key, duplicate keys', () => {
  const list = chunks(5);
  const dir = new ChunkDirectory(list);
  expect(dir.chunks).toEqual(list);
  expect(dir.entry(list[3]!.key)).toBe(list[3]);
  expect(dir.entry('99_99')).toBeUndefined();
  expect(() => dir.firstId('car', '99_99')).toThrow(/99_99/);
  expect(() => new ChunkDirectory([entry(0, 0, 1, 1, 1), entry(0, 0, 1, 1, 1)])).toThrow(/0_0/);
  expect(() => new ChunkDirectory([{ ...entry(0, 0, 1, 1, 1), key: '1_0' }])).toThrow();
  expect(() => new ChunkDirectory([entry(0, 0, -1, 1, 1)])).toThrow();
});

test('near equals a brute-force scan of the chunk rectangles', () => {
  const list = chunks(6);
  const dir = new ChunkDirectory(list);
  const r = rng(9);
  const brute = (x: number, z: number, radius: number) => list.filter((e) => {
    const dx = Math.max(e.ix * 200 - x, 0, x - (e.ix * 200 + 200)), dz = Math.max(e.iz * 200 - z, 0, z - (e.iz * 200 + 200));
    return Math.hypot(dx, dz) <= radius;
  });
  const cases: [number, number, number][] = [[0, 0, 0], [400, 400, 0], [400, 600, 200], [-1600, -1200, 1], [100, 100, 5000], [3000, 3000, 10]];
  for (let i = 0; i < 300; i++) {
    // grid-aligned points and radii hit the rectangle borders exactly
    const snap = r() < 0.3;
    const x = snap ? Math.round(r() * 20 - 10) * 200 : r() * 4000 - 2000;
    const z = snap ? Math.round(r() * 16 - 8) * 200 : r() * 3000 - 1500;
    cases.push([x, z, snap ? Math.round(r() * 4) * 200 : r() * 700]);
  }
  for (const [x, z, radius] of cases) expect(dir.near(x, z, radius)).toEqual(brute(x, z, radius));
});
