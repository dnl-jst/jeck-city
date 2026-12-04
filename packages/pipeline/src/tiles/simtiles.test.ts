import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  chunkKey, chunkPieces, ChunkDirectory, CHUNK_SIZE, decodeObjTile, decodeSimTile, drawnObjects, heightAt as sharedHeightAt, MAX_PIECE_TRIANGLES,
  objTileFile, parkedPose, parseManifestV3, prepareCollision, simTileFile, surfaceBelow, TERRAIN_RING, type ChunkEntry, type SimTile,
} from '@nn/shared';
import { testWorld } from '../../../shared/src/physics/world.test-util';
import { assignObjects } from './objects.js';
import { buildSimTiles, chunkCollision, tileCollision, tileTerrain, worldManifest } from './simtiles.js';
import { synthWorld, type SynthWorld } from './world.test-util.js';

let dir: string;
let small: SynthWorld, large: SynthWorld;
type Built = { entry: ChunkEntry; data: ArrayBuffer; obj: ArrayBuffer | null; tile: SimTile };
let built: Map<string, Built>;
let builtLarge: Map<string, Built>;

async function buildAll(w: SynthWorld): Promise<Map<string, Built>> {
  const out = new Map<string, Built>();
  const input = { terrain: w.file, collision: tileCollision(w.collision).chunks, objects: assignObjects(w.objects).chunks, glbs: w.glbs };
  for await (const t of buildSimTiles(input)) out.set(t.entry.key, { ...t, tile: decodeSimTile(t.data) });
  return out;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'nn-tiles-'));
  small = synthWorld(dir, 0, 0, 2, 2);
  large = synthWorld(dir, -1, -1, 3, 3);
  built = await buildAll(small);
  builtLarge = await buildAll(large);
}, 60_000);
afterAll(() => {
  small?.file.close();
  large?.file.close();
  rmSync(dir, { recursive: true, force: true });
});

const bits = (a: Float32Array) => Array.from(new Uint32Array(a.buffer, a.byteOffset, a.length));

describe('sim tiles: terrain', () => {
  it('a tile holds file.window of its cells plus TERRAIN_RING, clipped at the terrain’s edge, decoded bit-identically', () => {
    for (const [key, { tile }] of built) {
      const [ix, iz] = key.split('_').map(Number) as [number, number];
      const c0 = ix * CHUNK_SIZE - TERRAIN_RING, c1 = ix * CHUNK_SIZE + CHUNK_SIZE + TERRAIN_RING;
      const r0 = iz * CHUNK_SIZE - TERRAIN_RING, r1 = iz * CHUNK_SIZE + CHUNK_SIZE + TERRAIN_RING;
      const w = small.file.window(c0, r0, c1, r1); // (the small world's grid starts at 0, 0)
      expect([tile.terrain.x0, tile.terrain.z0, tile.terrain.cols, tile.terrain.rows, tile.terrain.datum]).toEqual([w.x0, w.z0, w.cols, w.rows, w.datum]);
      expect(bits(tile.terrain.heights)).toEqual(bits(w.heights));
    }
    expect(built.get('1_1')!.tile.terrain.cols).toBe(217);
    expect([built.get('0_0')!.tile.terrain.x0, built.get('0_0')!.tile.terrain.cols]).toEqual([0, 209]);
    expect(built.get('2_2')!.tile.terrain.cols).toBe(209);
  });

  it('a chunk beside the grid has an empty terrain', () => {
    const t = tileTerrain(small.file, 5, 0);
    expect([t.cols, t.rows, t.heights.length]).toEqual([0, 0, 0]);
  });
});

describe('sim tiles: collision', () => {
  it('grouping by chunk once gives what chunkPieces gives per chunk', () => {
    const prepared = prepareCollision(small.collision.vertices, small.collision.indices);
    const groups = chunkCollision(prepared);
    const keys = new Set(prepared.pieces.map((p) => `${Math.floor(p.x0 / CHUNK_SIZE)}_${Math.floor(p.z0 / CHUNK_SIZE)}`));
    expect([...groups.keys()].sort()).toEqual([...keys].sort());
    for (const [key, g] of groups) {
      const [ix, iz] = key.split('_').map(Number) as [number, number];
      expect(g).toEqual(chunkPieces(prepared, ix, iz));
    }
  });

  it('the tiles hold every prepared triangle once, on the 1 cm lattice, none of zero area, pieces ≤ 1500 triangles', () => {
    const prepared = prepareCollision(small.collision.vertices, small.collision.indices);
    const { chunks, dropped, triangles } = tileCollision(small.collision);
    expect(dropped).toBe(0);
    let n = 0;
    for (const [key, { tile }] of built) {
      const mine = chunks.get(key);
      expect(bits(tile.vertices)).toEqual(bits(mine?.vertices ?? new Float32Array()));
      expect(tile.pieces.map((p) => [p.x0, p.z0, p.size, [...p.idx]])).toEqual((mine?.pieces ?? []).map((p) => [p.x0, p.z0, p.size, [...p.idx]]));
      for (const p of tile.pieces) {
        expect(p.idx.length / 3).toBeLessThanOrEqual(MAX_PIECE_TRIANGLES);
        expect(`${Math.floor(p.x0 / CHUNK_SIZE)}_${Math.floor(p.z0 / CHUNK_SIZE)}`).toBe(key);
        n += p.idx.length / 3;
        const v = tile.vertices;
        for (let t = 0; t < p.idx.length; t += 3) {
          const a = 3 * p.idx[t]!, b = 3 * p.idx[t + 1]!, c = 3 * p.idx[t + 2]!;
          const ux = v[b]! - v[a]!, uy = v[b + 1]! - v[a + 1]!, uz = v[b + 2]! - v[a + 2]!, wx = v[c]! - v[a]!, wy = v[c + 1]! - v[a + 1]!, wz = v[c + 2]! - v[a + 2]!;
          expect(uy * wz - uz * wy !== 0 || uz * wx - ux * wz !== 0 || ux * wy - uy * wx !== 0).toBe(true);
        }
      }
      for (const x of tile.vertices) expect(Math.fround(Math.round(x * 100) / 100)).toBe(x);
    }
    const all = prepared.pieces.reduce((s, p) => s + p.idx.length / 3, 0);
    expect(n).toBe(all);
    expect(triangles).toBe(all);
    expect(prepared.pieces.some((p) => p.size < 100)).toBe(true); // (the dense patch is split)
  });

  it('a sliver that the 1 cm rounding makes zero-area is dropped; the other triangles stay intact; a chunk left empty goes', () => {
    // chunk 0_0: a whole triangle and a sliver 4 mm high (non-zero area before rounding, a line after); chunk 1_0: a sliver only
    const vertices = new Float32Array([
      10.001, 5, 10.002, 20.004, 5.006, 10, 15, 5, 18.003, // 0..2 whole
      30, 5, 30, 40, 5, 30, 35, 5, 30.004, // 3..5 sliver
      210, 5, 10, 220, 5, 10, 215, 5.004, 10, // 6..8 sliver (in y)
    ]);
    const indices = new Uint32Array([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    const before = prepareCollision(vertices, indices).pieces.reduce((s, p) => s + p.idx.length / 3, 0);
    expect(before).toBe(3); // (the preparation keeps the slivers: they are not zero-area in float32)
    const { chunks, dropped, triangles } = tileCollision({ vertices, indices, boundary: new Float32Array(0) });
    expect([dropped, triangles]).toEqual([2, 1]);
    expect([...chunks.keys()]).toEqual(['0_0']);
    const c = chunks.get('0_0')!;
    expect(c.pieces.length).toBe(1);
    expect([...c.pieces[0]!.idx]).toEqual([0, 1, 2]);
    expect(Array.from(c.vertices)).toEqual(Array.from(new Float32Array([10, 5, 10, 20, 5.01, 10, 15, 5, 18])));
  });
});

describe('sim tiles: objects', () => {
  it('the sums of the counts over all tiles equal the planned lists', () => {
    const tiles = [...built.values()].map((b) => b.tile.objects);
    const sum = (f: (o: SimTile['objects']) => number) => tiles.reduce((s, o) => s + f(o), 0);
    const p = small.objects;
    expect([sum((o) => o.lamps.length), sum((o) => o.trees.length), sum((o) => o.parked.length), sum((o) => o.bikes.length), sum((o) => o.racks.length), sum((o) => o.shops.length), sum((o) => o.tramStops.length)])
      .toEqual([p.lamps.length, p.trees.length, p.parked.length, p.bikes.length, p.bikeRacks.length, p.shops.length, p.tramStops.length]);
    for (const { entry, tile } of built.values()) {
      expect([entry.cars, entry.bikes, entry.lamps]).toEqual([tile.objects.parked.length, tile.objects.bikes.length, tile.objects.lamps.length]);
      for (const o of [...tile.objects.lamps, ...tile.objects.trees, ...tile.objects.parked, ...tile.objects.bikes, ...tile.objects.racks, ...tile.objects.shops, ...tile.objects.tramStops])
        expect(chunkKey(o.x, o.z)).toBe(entry.key);
    }
  });

  it('an object on a chunk line is in one tile: the chunk it starts', () => {
    expect(built.get('1_0')!.tile.objects.lamps.filter((l) => l.x === 200 && l.z === 100)).toHaveLength(1);
    expect(built.get('0_0')!.tile.objects.lamps.filter((l) => l.z === 100).map((l) => l.x)).toEqual([199.99]);
    expect(built.get('2_1')!.tile.objects.parked.map((c) => c.x)).toEqual([400]);
    expect(built.get('1_1')!.tile.objects.parked).toEqual([]);
  });

  it('heights and poses equal heightAt, parkedPose and surfaceBelow on the whole grid and city (kerb, deck and terrain)', async () => {
    const pw = await testWorld(small.collision, small.grid);
    const tiles = [...built.values()].map((b) => b.tile.objects);
    const mm = (v: number) => Math.round(v * 1000) / 1000 + 0;
    const g = small.grid;
    for (const o of tiles) {
      for (const l of [...o.lamps, ...o.trees, ...o.tramStops]) expect(l.y).toBe(mm(sharedHeightAt(g, l.x, l.z)));
      for (const c of o.parked) {
        const p = parkedPose(c.x, c.z, c.heading, g);
        expect([c.y, c.qx, c.qy, c.qz, c.qw]).toEqual([mm(p.y), Math.fround(p.qx), Math.fround(p.qy), Math.fround(p.qz), Math.fround(p.qw)]);
      }
    }
    // bikes and racks: the first surface below 1.5 m above the terrain of the whole city and grid, else the terrain
    const racks = tiles.flatMap((o) => o.racks), bikes = tiles.flatMap((o) => o.bikes);
    const onSurface = (x: number, z: number) => { const h = sharedHeightAt(g, x, z); return surfaceBelow(pw, x, z, h + 1.5) ?? h; };
    // (the same triangles and heights; Rapier's ray against another split of them may differ in the last bits)
    for (const r of racks) expect(Math.abs(r.y - onSurface(r.x, r.z))).toBeLessThanOrEqual(0.0005 + 1e-6);
    for (const b of bikes) expect(Math.abs(b.y - onSurface(b.x, b.z))).toBeLessThanOrEqual(0.0005 + 1e-6);
    // and they stand where the fixture put them: on the sidewalk, the low deck, the terrain under the high deck
    const ground = (x: number, z: number) => sharedHeightAt(g, x, z);
    const at = (x: number, z: number) => bikes.find((b) => b.x === x && b.z === z)!;
    expect(at(199.5, 256.25).y - ground(199.5, 256.25)).toBeCloseTo(0.12, 2);
    expect(at(331.25, 325.75).y - ground(331.25, 325.75)).toBeGreaterThan(0.5);
    expect(at(360.5, 361.5).y).toBeCloseTo(ground(360.5, 361.5), 3);
    expect(racks.find((r) => r.x === 201.25)!.y - ground(201.25, 255.5)).toBeCloseTo(0.12, 2);
    expect(racks.find((r) => r.x === 330.5)!.y - ground(330.5, 330.5)).toBeGreaterThan(0.5);
    pw.world.free();
  });
});

describe('sim tiles: directory', () => {
  it('every chunk with a GLB, collision or an object, in iz then ix order; glb null without one', () => {
    const keys = [...built.keys()];
    const order = keys.map((k) => k.split('_').map(Number) as [number, number]);
    expect(order).toEqual([...order].sort((a, b) => a[1] - b[1] || a[0] - b[0]));
    expect(keys.length).toBe(9);
    expect(built.get('2_0')!.entry.glb).toBeNull();
    expect(built.get('1_1')!.entry.glb).toEqual({ file: 'chunk_1_1.glb', bytes: 1008 });
    for (const { entry, data } of built.values()) expect(entry.sim).toEqual({ file: simTileFile(entry.ix, entry.iz), bytes: data.byteLength });
    // the objects file: what the client draws of the tile's objects (drawnObjects), for every chunk that has any
    for (const { entry, obj, tile } of built.values()) {
      const drawn = drawnObjects(tile.objects);
      expect(entry.obj).toEqual(drawn ? { file: objTileFile(entry.ix, entry.iz), bytes: obj!.byteLength } : null);
      expect(obj === null ? null : decodeObjTile(obj)).toEqual(drawn ? { ix: entry.ix, iz: entry.iz, objects: drawn } : null);
    }
    expect([...built.values()].filter((b) => b.obj).map((b) => b.entry.key)).toEqual(['0_0', '1_0', '1_1', '1_2', '2_2']); // (lamps, trees, the stop, the signed shop and the racks lie there)
    expect([built.get('2_0')!.entry.obj, built.get('2_1')!.entry.obj]).toEqual([null, null]); // (a parked car only)
    const d = new ChunkDirectory([...built.values()].map((b) => b.entry));
    expect(d.total('bike')).toBe(small.objects.bikes.length);
    // a chunk without a GLB but with objects or collision only
  });

  it('a chunk with objects only (beside the terrain) gets an entry without a GLB', async () => {
    const only = { terrain: small.file, collision: new Map(), objects: assignObjects({ ...small.objects, lamps: [[1234, 50]], trees: [], tramStops: [], shops: [], bikeRacks: [], bikes: [], parked: [] }).chunks, glbs: new Map() };
    const got: ChunkEntry[] = [];
    for await (const t of buildSimTiles(only)) got.push(t.entry);
    expect(got.map((e) => [e.key, e.glb, e.lamps])).toEqual([['6_0', null, 1]]);
  });
});

describe('sim tiles: independence from the area', () => {
  it('the same chunk in a small and in a larger world with a lower minimum elsewhere gives the same bytes', () => {
    expect(large.file.base).toBeLessThan(small.file.base - 10); // (the pit at (−150, −150): only in the larger world)
    expect(builtLarge.size).toBe(25);
    expect(new Uint8Array(builtLarge.get('1_1')!.data)).toEqual(new Uint8Array(built.get('1_1')!.data));
    expect(new Uint8Array(builtLarge.get('1_1')!.obj!)).toEqual(new Uint8Array(built.get('1_1')!.obj!));
    expect(builtLarge.get('1_1')!.entry).toEqual(built.get('1_1')!.entry);
    // the outer chunks of the small world are cut at its edge, so only the centre is comparable
    expect(new Uint8Array(builtLarge.get('0_1')!.data)).not.toEqual(new Uint8Array(built.get('0_1')!.data));
  });

  it('a lone chunk without neighbours works', async () => {
    const lone = synthWorld(dir, 0, 0, 0, 0);
    try {
      const objects = assignObjects({ ...lone.objects, bikes: [{ x: 50.5, z: 60.5, heading: 0, type: 0, color: 1 }] }).chunks;
      const collision = tileCollision(lone.collision).chunks;
      const input = { terrain: lone.file, collision: new Map([['0_0', collision.get('0_0')!]]), objects: new Map([['0_0', objects.get('0_0')!]]), glbs: new Map() };
      const got: SimTile[] = [];
      for await (const t of buildSimTiles(input)) got.push(decodeSimTile(t.data));
      expect(got.map((t) => [t.ix, t.iz, t.terrain.cols, t.terrain.rows])).toEqual([[0, 0, 201, 201]]);
      expect(got[0]!.objects.bikes[0]!.y).toBeCloseTo(sharedHeightAt(lone.grid, 50.5, 60.5), 3);
    } finally {
      lone.file.close();
    }
  });
});

describe('worldManifest', () => {
  it('holds the world-wide fields, the directory, spawnBike and the map tiles, and parses as version 3; nothing of the objects', () => {
    const w = {
      origin: { e: 1, n: 2 }, spawn: { x: 1, y: 2, z: 3, heading: 0.5 }, boundary: [[0, 1.25, 0], [10, 2, 0], [10, 3, 10]] as [number, number, number][],
      carModels: [], models: [{ id: 'm', chunk: '0_0', file: 'model_m.glb', bytes: 3 }], bikeModels: [], rackModels: [], characterModels: [], datum: 42, farGroundY: 1.5,
      attribution: '©',
    };
    const chunks = [...built.values()].map((b) => b.entry);
    const mapTiles = { size: 1000 as const, tiles: [{ key: '0_0', file: 'map_0_0.json', bytes: 5 }], overview: { file: 'map_overview.json', bytes: 6 } };
    const m = worldManifest(w, { chunks, spawnBike: 3, mapTiles });
    expect(parseManifestV3(JSON.parse(JSON.stringify(m)))).toEqual(m);
    expect(m).toMatchObject({ version: 3, chunkSize: 200, origin: w.origin, spawn: w.spawn, spawnBike: 3, boundary: w.boundary, models: w.models, datum: 42, farGroundY: 1.5, attribution: '©', mapTiles, chunks });
    expect(Object.keys(m)).toEqual(['version', 'origin', 'chunkSize', 'chunks', 'spawn', 'spawnBike', 'boundary', 'carModels', 'models', 'bikeModels', 'rackModels',
      'characterModels', 'datum', 'farGroundY', 'mapTiles', 'attribution']); // (the order of the manifests stage 2 wrote: the bytes stay comparable)
    expect(m).not.toHaveProperty('transit');
  });
});
