import { expect, test } from 'vitest';
import { decodeTerrain, encodeTerrain, type TerrainGrid } from '../assets/terrain';
import { BIKE_TYPES } from '../physics/biketypes';
import { CAR_TYPES } from '../physics/cartypes';
import { quantizeTileObjects, type TileObjects } from './objtile';
import { decodeSimTile, encodeSimTile, SIM_TILE_VERSION, simTileFile, TERRAIN_RING, type SimTile } from './simtile';

/** Deterministic PRNG (mulberry32). */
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

/** Terrain as a terrain file decodes it (decodeTerrain): Float32(base + cm/100). */
function terrainFromCm(cols: number, rows: number, base: number, cm: (i: number) => number, x0: number, z0: number): TerrainGrid {
  const heights = new Float32Array(cols * rows);
  for (let i = 0; i < heights.length; i++) heights[i] = base + cm(i) / 100;
  return { x0, z0, cols, rows, datum: 47.3, heights };
}

const objects = (): TileObjects => quantizeTileObjects({
  lamps: [{ x: 201.25, y: 3.5, z: -17.125 }, { x: 250, y: 4, z: 10 }],
  trees: [{ x: 210.5, y: 2.75, z: 33 }],
  parked: [{ x: 220.5, y: 1.25, z: 40.75, qx: 0, qy: Math.sin(0.25), qz: 0, qw: Math.cos(0.25), heading: 0.5, color: 0xffffff, type: 3 }],
  bikes: [{ x: 230.001, y: 1.002, z: 45.5, heading: -1.2, type: 6, color: 0x336699, down: true }, { x: 231, y: 1, z: 46, heading: 2, type: 0, color: 0, down: false }],
  racks: [{ x: 232, y: 1, z: 47, heading: 1.2, kind: 1 }],
  shops: [
    { x: 240, z: 50, label: 'Bäckerei Müller', type: 'bakery', buildingId: 'DENW1' },
    { x: 241, z: 51, label: 'Kiosk', type: 'kiosk' },
    { x: 242, z: 52, label: 'Büdchen', type: 'kiosk', buildingId: 'DENW2', sign: { x: 242.5, y: 6.1, z: 52, heading: 1.57, width: 4 } },
  ],
  tramStops: [{ name: 'Florastr.', x: 260, y: 2, z: 70, heading: -1.5 }],
});

const empty = (): TileObjects => ({ lamps: [], trees: [], parked: [], bikes: [], racks: [], shops: [], tramStops: [] });

const full = (): { tile: SimTile; base: number } => {
  const base = 41.37;
  const r = rng(1);
  const terrain = terrainFromCm(217, 217, base, () => Math.floor(r() * 65536), 200 - TERRAIN_RING, -200 - TERRAIN_RING);
  const vertices = new Float32Array([200, 1, -200, 210.5, 2.25, -190, 205, 0.01, -180.75, 399.99, -3.5, -1]);
  return {
    base,
    tile: {
      ix: 1, iz: -1, terrain, vertices,
      pieces: [{ x0: 200, z0: -200, size: 100, idx: new Uint32Array([0, 1, 2, 2, 1, 3]) }, { x0: 300, z0: -100, size: 50, idx: new Uint32Array([3, 0, 1]) }],
      objects: objects(),
    },
  };
};

test('constants and file names', () => {
  expect(SIM_TILE_VERSION).toBe(2);
  expect(TERRAIN_RING).toBe(8);
  expect(simTileFile(3, -2)).toBe('sim_3_-2.bin');
});

test('round trip of a tile with all sections', () => {
  const { tile } = full();
  const back = decodeSimTile(encodeSimTile(tile));
  expect(back).toEqual(tile);
  expect(back.terrain.heights).toEqual(tile.terrain.heights);
  expect(back.vertices).toEqual(tile.vertices);
  expect(back.objects.bikes[0]!.down).toBe(true);
  expect('buildingId' in back.objects.shops[1]!).toBe(false);
  expect('sign' in back.objects.shops[0]!).toBe(false);
});

test('round trip of a tile with empty sections (and no terrain cells)', () => {
  const tile: SimTile = { ix: 0, iz: 0, terrain: { x0: 0, z0: 0, cols: 0, rows: 0, datum: 0, heights: new Float32Array(0) }, pieces: [], vertices: new Float32Array(0), objects: empty() };
  expect(decodeSimTile(encodeSimTile(tile))).toEqual(tile);
});

test('clipped terrain at the world edge keeps x0, z0, cols, rows and datum', () => {
  const { tile, base } = full();
  tile.terrain = terrainFromCm(105, 30, base, (i) => i, 1000, 412);
  const back = decodeSimTile(encodeSimTile(tile)).terrain;
  expect([back.x0, back.z0, back.cols, back.rows, back.datum]).toEqual([1000, 412, 105, 30, 47.3]);
  expect(back.heights).toEqual(tile.terrain.heights);
});

test('decoded terrain is bit-identical to decodeTerrain of the same cells', () => {
  const r = rng(7);
  for (const base of [0, 31.42, 37.01, 41.37, -12.5, 123.45, 300.99]) {
    // the pipeline's terrain file of the whole world, written with exactly this base
    const cols = 240, rows = 230, n = cols * rows;
    const raw = new ArrayBuffer(44 + 2 * n);
    const v = new DataView(raw);
    for (let i = 0; i < 4; i++) v.setUint8(i, 'NNT1'.charCodeAt(i));
    v.setUint32(4, cols, true); v.setUint32(8, rows, true);
    v.setFloat64(12, -8, true); v.setFloat64(20, -8, true); v.setFloat64(28, 47.3, true); v.setFloat64(36, base, true);
    for (let i = 0; i < n; i++) v.setUint16(44 + 2 * i, Math.floor(r() * 65536), true);
    const world = decodeTerrain(raw);
    // chunk (0, 0): cells x, z ∈ [-8, 208]
    const sub = new Float32Array(217 * 217);
    for (let rr = 0; rr < 217; rr++) for (let c = 0; c < 217; c++) sub[rr * 217 + c] = world.heights[rr * cols + c]!;
    const tile: SimTile = { ix: 0, iz: 0, terrain: { x0: -8, z0: -8, cols: 217, rows: 217, datum: 47.3, heights: sub }, pieces: [], vertices: new Float32Array(0), objects: empty() };
    const back = decodeSimTile(encodeSimTile(tile)).terrain.heights;
    expect(new Uint32Array(back.buffer)).toEqual(new Uint32Array(sub.buffer));
  }
});

test('a terrain file (encodeTerrain) of the same grid decodes like the tile', () => {
  const base = 37.01;
  const g = terrainFromCm(17, 9, base, (i) => (i * 7919) % 65536, -8, -8);
  const tb = encodeTerrain(g); // floors its own base to the minimum: same base when the minimum cell is 0 cm
  const tile: SimTile = { ix: 0, iz: 0, terrain: g, pieces: [], vertices: new Float32Array(0), objects: empty() };
  expect(decodeSimTile(encodeSimTile(tile)).terrain.heights).toEqual(decodeTerrain(tb).heights);
});

test('encode rejects a tile whose heights span more than 655.35 m, naming the tile', () => {
  const { tile } = full();
  tile.terrain = terrainFromCm(2, 1, 10, (i) => i * 65536, 0, 0);
  expect(() => encodeSimTile(tile)).toThrow(/sim_1_-1\.bin: .*655\.35/);
  tile.terrain = terrainFromCm(2, 1, 10, (i) => i * 65535, 0, 0);
  expect(decodeSimTile(encodeSimTile(tile)).terrain.heights).toEqual(tile.terrain.heights);
});

/** The terrain section of an encoded tile: its stored base (int32 centimetres) and the uint16 values. */
function terrainSection(buf: ArrayBuffer): { baseCm: number; cm: number[] } {
  const v = new DataView(buf);
  for (let i = 0; i < v.getUint32(16, true); i++) {
    if (v.getUint32(20 + 12 * i, true) !== 1) continue;
    const o = v.getUint32(24 + 12 * i, true);
    const cols = v.getUint32(o + 28, true), rows = v.getUint32(o + 32, true);
    return { baseCm: v.getInt32(o + 24, true), cm: Array.from({ length: cols * rows }, (_, k) => v.getUint16(o + 36 + 2 * k, true)) };
  }
  throw new Error('no terrain section');
}

test('a tile stores its own base (its lowest cell in whole centimetres): the same cells give the same bytes in any world', () => {
  // the same 3 × 2 cells, as two terrain files with different world minima (different global bases) decode them
  const cells = [4137, 4140, 4200, 4137, 5000, 4555];
  const grid = (worldBase: number): TerrainGrid => terrainFromCm(3, 2, worldBase / 100, (i) => cells[i]! - worldBase, 0, 0);
  const tile = (t: TerrainGrid): SimTile => ({ ix: 0, iz: 0, terrain: t, pieces: [], vertices: new Float32Array(0), objects: empty() });
  const a = encodeSimTile(tile(grid(4137))), b = encodeSimTile(tile(grid(-1250))), c = encodeSimTile(tile(grid(3000)));
  expect(new Uint8Array(b)).toEqual(new Uint8Array(a));
  expect(new Uint8Array(c)).toEqual(new Uint8Array(a));
  expect(terrainSection(a)).toEqual({ baseCm: 4137, cm: cells.map((n) => n - 4137) });
  // below zero
  const low = terrainSection(encodeSimTile(tile(terrainFromCm(2, 1, 0, (i) => [-1250, -3][i]!, 0, 0))));
  expect(low).toEqual({ baseCm: -1250, cm: [0, 1247] });
});

test('decoded heights are Float32(n / 100) of the absolute centimetres n: the same bits as Float32(base + cm / 100) with any base', () => {
  const r = rng(11);
  let compared = 0;
  for (const worldBaseCm of [-31234, -1250, 0, 1, 3701, 4137, 12345, 30099, 65000]) {
    const worldBase = Math.floor(worldBaseCm) / 100; // (as the terrain file computes it: floor(min·100)/100)
    const cm = Array.from({ length: 4000 }, () => Math.floor(r() * 65536));
    const terrain = terrainFromCm(cm.length, 1, worldBase, (i) => cm[i]!, 0, 0);
    const back = decodeSimTile(encodeSimTile({ ix: 0, iz: 0, terrain, pieces: [], vertices: new Float32Array(0), objects: empty() })).terrain.heights;
    expect(new Uint32Array(back.buffer)).toEqual(new Uint32Array(terrain.heights.buffer));
    back.forEach((h, i) => expect(h).toBe(Math.fround((worldBaseCm + cm[i]!) / 100)));
    compared += cm.length;
  }
  expect(compared).toBe(36000);
});

test('encode rejects piece indices outside the vertices', () => {
  const { tile } = full();
  tile.pieces[0]!.idx[0] = 4;
  expect(() => encodeSimTile(tile)).toThrow(/index/);
});

/** Re-packs an encoded tile with one more section (id 99) inserted in front of the others. */
function withExtraSection(buf: ArrayBuffer): ArrayBuffer {
  const v = new DataView(buf);
  const n = v.getUint32(16, true);
  const extra = new Uint8Array([1, 2, 3, 4, 5, 6, 7]);
  const head = 20 + 12 * (n + 1);
  const out = new ArrayBuffer(buf.byteLength + 12 + extra.length);
  const o = new DataView(out);
  new Uint8Array(out).set(new Uint8Array(buf, 0, 16));
  o.setUint32(16, n + 1, true);
  o.setUint32(20, 99, true); o.setUint32(24, head, true); o.setUint32(28, extra.length, true);
  new Uint8Array(out).set(extra, head);
  let at = head + extra.length;
  for (let i = 0; i < n; i++) {
    const id = v.getUint32(20 + 12 * i, true), off = v.getUint32(24 + 12 * i, true), len = v.getUint32(28 + 12 * i, true);
    o.setUint32(32 + 12 * i, id, true); o.setUint32(36 + 12 * i, at, true); o.setUint32(40 + 12 * i, len, true);
    new Uint8Array(out).set(new Uint8Array(buf, off, len), at);
    at += len;
  }
  return out;
}

test('an unknown section is skipped', () => {
  const { tile } = full();
  expect(decodeSimTile(withExtraSection(encodeSimTile(tile)))).toEqual(tile);
});

test('truncated and wrong-magic buffers throw with the file name in the message', () => {
  const { tile } = full();
  const buf = encodeSimTile(tile);
  for (const len of [0, 3, 19, 40, buf.byteLength - 1]) {
    expect(() => decodeSimTile(buf.slice(0, len), 'sim_1_-1.bin')).toThrow(/sim_1_-1\.bin/);
  }
  const bad = buf.slice(0);
  new Uint8Array(bad)[0] = 'X'.charCodeAt(0);
  expect(() => decodeSimTile(bad, 'sim_1_-1.bin')).toThrow(/sim_1_-1\.bin.*magic/);
  // without a name: the file name from the header
  expect(() => decodeSimTile(buf.slice(0, buf.byteLength - 1))).toThrow(/sim_1_-1\.bin/);
  const newer = buf.slice(0);
  new DataView(newer).setUint32(4, SIM_TILE_VERSION + 1, true);
  expect(() => decodeSimTile(newer)).toThrow(/version/);
  const older = buf.slice(0);
  new DataView(older).setUint32(4, 1, true); // (stage 2: the world's base in every tile)
  expect(() => decodeSimTile(older, 'sim_1_-1.bin')).toThrow(/sim_1_-1\.bin: sim tile format version 1; this build reads version 2 only/);
});

test('quantizeTileObjects is what the codec stores (idempotent, exact round trip)', () => {
  const raw: TileObjects = { ...empty(), lamps: [{ x: 1.23456789, y: 2.0004, z: -3.0005 }], bikes: [{ x: 0.1, y: 0.2, z: 0.3, heading: 0.1, type: 1, color: 5, down: false }] };
  const q = quantizeTileObjects(raw);
  expect(q.lamps[0]).toEqual({ x: 1.235, y: 2, z: -3 });
  expect(quantizeTileObjects(q)).toEqual(q);
  expect(q.bikes[0]!.heading).toBe(Math.fround(0.1));
  const tile: SimTile = { ix: 0, iz: 0, terrain: { x0: 0, z0: 0, cols: 0, rows: 0, datum: 0, heights: new Float32Array(0) }, pieces: [], vertices: new Float32Array(0), objects: raw };
  expect(decodeSimTile(encodeSimTile(tile)).objects).toEqual(q);
});

test('quantizeTileObjects never gives −0 (what the codec decodes is +0)', () => {
  const raw: TileObjects = { ...empty(), lamps: [{ x: -0.0004, y: -0, z: -0.0001 }], tramStops: [{ name: 's', x: -0.0002, y: 0, z: 0, heading: 0 }] };
  const q = quantizeTileObjects(raw);
  expect(Object.is(q.lamps[0]!.x, 0) && Object.is(q.lamps[0]!.y, 0) && Object.is(q.lamps[0]!.z, 0)).toBe(true);
  expect(Object.is(q.tramStops[0]!.x, 0)).toBe(true);
  const tile: SimTile = { ix: 0, iz: 0, terrain: { x0: 0, z0: 0, cols: 0, rows: 0, datum: 0, heights: new Float32Array(0) }, pieces: [], vertices: new Float32Array(0), objects: raw };
  expect(decodeSimTile(encodeSimTile(tile)).objects).toEqual(q);
});

test('object enums out of range (car type, bike type, rack kind) are refused on decode, naming the tile and the field', () => {
  const at = (objects: Partial<TileObjects>): ArrayBuffer => encodeSimTile({
    ix: 2, iz: -3, terrain: { x0: 0, z0: 0, cols: 0, rows: 0, datum: 0, heights: new Float32Array(0) }, pieces: [], vertices: new Float32Array(0), objects: { ...empty(), ...objects },
  });
  const car = { x: 1, y: 0, z: 1, qx: 0, qy: 0, qz: 0, qw: 1, heading: 0, color: 1 };
  const bike = { x: 1, y: 0, z: 1, heading: 0, color: 1, down: false };
  expect(() => decodeSimTile(at({ parked: [{ ...car, type: CAR_TYPES.length }] }))).toThrow(/sim_2_-3\.bin: car type 5 out of range/);
  expect(() => decodeSimTile(at({ bikes: [{ ...bike, type: BIKE_TYPES.length }] }))).toThrow(/sim_2_-3\.bin: bike type 7 out of range/);
  expect(() => decodeSimTile(at({ racks: [{ x: 1, y: 0, z: 1, heading: 0, kind: 2 }] }))).toThrow(/sim_2_-3\.bin: rack kind 2 out of range/);
  // the last valid ones decode
  const ok = decodeSimTile(at({ parked: [{ ...car, type: CAR_TYPES.length - 1 }], bikes: [{ ...bike, type: BIKE_TYPES.length - 1 }], racks: [{ x: 1, y: 0, z: 1, heading: 0, kind: 1 }] }));
  expect([ok.objects.parked[0]!.type, ok.objects.bikes[0]!.type, ok.objects.racks[0]!.kind]).toEqual([CAR_TYPES.length - 1, BIKE_TYPES.length - 1, 1]);
});

test('an encode error keeps its cause', () => {
  const { tile } = full();
  let err: unknown = null;
  tile.pieces[0]!.idx[0] = 4;
  try { encodeSimTile(tile); } catch (e) { err = e; }
  expect((err as Error).cause).toBeInstanceOf(Error);
});
