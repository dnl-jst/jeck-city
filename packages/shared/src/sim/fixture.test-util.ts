/// <reference types="node" />
import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { CHUNK_SIZE, chunkKey, parseManifestV3, type Shop, type WorldManifestV3 } from '../assets/manifest';
import { MANIFEST_FILE } from '../assets/world-index';
import { heightAt, type TerrainGrid } from '../assets/terrain';
import { tilesOf } from '../physics/seam.test-util';
import type { Transit } from '../transit';
import { ChunkDirectory, type ChunkEntry } from '../world/directory';
import { chunkPieces, prepareCollision } from '../world/prepare';
import type { TileObjects } from '../world/objtile';
import { simTileFile, type SimTile } from '../world/simtile';
import { fileSource, memorySource } from '../world/source';
import { parkedPose } from './rules';
import { WorldSim, type TiledWorldSource } from './world-sim';

/** Half size of the synthetic world (m). */
const HALF = 150;

/**
 * A fixture world as the pipeline plans one, before it is cut into sim tiles (fixtureWorld): the terrain grid, the
 * city's collision mesh, the world-wide fields and every object at its x, z (the tiles give them their heights).
 * boundary: the play area's ring (x, z; the tiles' walls follow the terrain along it). Variants are made by changing
 * the fields of fixturePlan().
 */
export type FixturePlan = {
  terrain: TerrainGrid;
  mesh: { vertices: Float32Array; indices: Uint32Array };
  spawn: WorldManifestV3['spawn'];
  boundary: [number, number][];
  lamps: [number, number][];
  trees: [number, number][];
  tramStops: { name: string; x: number; z: number; heading: number }[];
  shops: Shop[];
  /** type: index in CAR_TYPES (missing: 0). */
  parked: { x: number; z: number; heading: number; color: number; type?: number }[];
  /** type: index in BIKE_TYPES; bikes[0] is the manifest's spawnBike. */
  bikes: { x: number; z: number; heading: number; type: number; color: number; down?: boolean }[];
  bikeRacks: { x: number; z: number; heading: number; kind: 0 | 1 }[];
  transit?: Transit;
};

/**
 * Small synthetic world: flat terrain at y = 0 (±150 m, no city mesh), boundary ±140 m, spawn at the origin facing
 * +z, 4 parked cars, 2 lamps, 1 tree, 1 bike. Car 0 stands at (5, 0) facing +z, its left side towards +x.
 */
export function fixturePlan(): FixturePlan {
  const cols = 2 * HALF + 1;
  const b = HALF - 10;
  return {
    terrain: { x0: -HALF, z0: -HALF, cols, rows: cols, datum: 0, heights: new Float32Array(cols * cols) },
    mesh: { vertices: new Float32Array(0), indices: new Uint32Array(0) },
    spawn: { x: 0, y: 0, z: 0, heading: 0 },
    boundary: [[-b, -b], [b, -b], [b, b], [-b, b]],
    lamps: [[30, 0], [30, 10]],
    trees: [[-10, -10]],
    tramStops: [],
    shops: [],
    parked: [
      { x: 5, z: 0, heading: 0, color: 0xff0000 },
      { x: 5, z: 20, heading: 0, color: 0x00ff00 },
      { x: -20, z: 0, heading: Math.PI / 2, color: 0x0000ff },
      { x: 0, z: 40, heading: 0, color: 0xffffff },
    ],
    // a dutch bike off the spawn line, facing +z
    bikes: [{ x: -6, z: -30, heading: 0, type: 0, color: 0x3366cc }],
    bikeRacks: [],
  };
}

/**
 * Timeout (ms) for a test that builds whole-city physics worlds (every real tile, active 'all'): one takes ~9 s locally
 * since Deutz (5 M collision triangles), about three times that on a CI runner, and each further world in a process is
 * slower (wasm memory only grows).
 */
export const WHOLE_CITY_TIMEOUT = 300_000;

/** Index in the plan's lists → id in the tiled world (the chunk's first id + index in its tile). */
export type WorldIds = { car(i: number): number; bike(i: number): number; lamp(i: number): number };

/**
 * The plan `a` (default: the fixture) cut into sim tiles as the pipeline cuts a world: each chunk's terrain with its
 * ring (clipped), its collision pieces, and its objects in list order with the poses the pipeline gives them (lamps,
 * trees, racks, bikes and tram stops on the terrain, parked cars as parkedPose); no quantisation. Bikes and racks stand
 * on the terrain: one under or over a triangle of the mesh is refused. The fixture: four chunks around the origin
 * (chunk lines at x = 0 and z = 0).
 */
export function fixtureWorld(a: FixturePlan = fixturePlan()): TiledWorldSource & { tiles: SimTile[]; ids: WorldIds } {
  const m = a, t = a.terrain;
  // (bikes and racks are put on the terrain: none may stand under or on a triangle of the mesh)
  const v = a.mesh.vertices, idx = a.mesh.indices;
  for (const p of [...m.bikes, ...m.bikeRacks]) {
    for (let k = 0; k < idx.length; k += 3) {
      const xs = [v[3 * idx[k]!]!, v[3 * idx[k + 1]!]!, v[3 * idx[k + 2]!]!], zs = [v[3 * idx[k]! + 2]!, v[3 * idx[k + 1]! + 2]!, v[3 * idx[k + 2]! + 2]!];
      if (p.x >= Math.min(...xs) && p.x <= Math.max(...xs) && p.z >= Math.min(...zs) && p.z <= Math.max(...zs)) throw new Error(`fixtureWorld: a bike or rack at (${p.x}, ${p.z}) under the city mesh`);
    }
  }
  const h = (x: number, z: number) => heightAt(t, x, z);
  type Acc = TileObjects & { idx: { car: number[]; bike: number[]; lamp: number[] } };
  const by = new Map<string, Acc>();
  const at = (x: number, z: number): Acc => {
    const k = chunkKey(x, z);
    let o = by.get(k);
    if (!o) by.set(k, (o = { lamps: [], trees: [], parked: [], bikes: [], racks: [], shops: [], tramStops: [], idx: { car: [], bike: [], lamp: [] } }));
    return o;
  };
  m.lamps.forEach(([x, z], i) => { const o = at(x, z); o.idx.lamp.push(i); o.lamps.push({ x, y: h(x, z), z }); });
  for (const [x, z] of m.trees) at(x, z).trees.push({ x, y: h(x, z), z });
  m.parked.forEach((c, i) => {
    const o = at(c.x, c.z), p = parkedPose(c.x, c.z, c.heading, t);
    o.idx.car.push(i);
    o.parked.push({ ...p, heading: c.heading, color: c.color, type: c.type ?? 0 });
  });
  m.bikes.forEach((b, i) => {
    const o = at(b.x, b.z);
    o.idx.bike.push(i);
    o.bikes.push({ x: b.x, y: h(b.x, b.z), z: b.z, heading: b.heading, type: b.type, color: b.color, down: b.down === true });
  });
  for (const r of m.bikeRacks) at(r.x, r.z).racks.push({ x: r.x, y: h(r.x, r.z), z: r.z, heading: r.heading, kind: r.kind });
  for (const s of m.shops) at(s.x, s.z).shops.push(s);
  for (const s of m.tramStops) at(s.x, s.z).tramStops.push({ name: s.name, x: s.x, y: h(s.x, s.z), z: s.z, heading: s.heading });
  const terrain = new Map(tilesOf(t).map((x) => [`${x.ix}_${x.iz}`, x.terrain]));
  const prep = prepareCollision(a.mesh.vertices, a.mesh.indices);
  const keys = new Set([...terrain.keys(), ...by.keys(), ...prep.pieces.map((p) => chunkKey(p.x0, p.z0))]);
  const ks = [...keys].map((k) => k.split('_').map(Number) as [number, number]).sort((p, q) => p[1] - q[1] || p[0] - q[0]);
  const tiles: SimTile[] = [], chunks: ChunkEntry[] = [];
  const first = { car: new Map<string, number>(), bike: new Map<string, number>(), lamp: new Map<string, number>() };
  const next = { car: 0, bike: 0, lamp: 0 };
  const ids = { car: [] as number[], bike: [] as number[], lamp: [] as number[] };
  for (const [ix, iz] of ks) {
    const key = `${ix}_${iz}`, acc = by.get(key);
    const { idx, ...objects } = acc ?? { lamps: [], trees: [], parked: [], bikes: [], racks: [], shops: [], tramStops: [], idx: { car: [], bike: [], lamp: [] } };
    const c = chunkPieces(prep, ix, iz);
    tiles.push({
      ix, iz, pieces: c.pieces, vertices: c.vertices, objects,
      terrain: terrain.get(key) ?? { x0: ix * CHUNK_SIZE, z0: iz * CHUNK_SIZE, cols: 0, rows: 0, datum: t.datum, heights: new Float32Array(0) },
    });
    chunks.push({ key, ix, iz, glb: null, sim: { file: simTileFile(ix, iz), bytes: 0 }, obj: null, cars: idx.car.length, bikes: idx.bike.length, lamps: idx.lamp.length });
    for (const kind of ['car', 'bike', 'lamp'] as const) {
      first[kind].set(key, next[kind]);
      idx[kind].forEach((i, k) => (ids[kind][i] = next[kind] + k));
      next[kind] += idx[kind].length;
    }
  }
  const manifest: WorldManifestV3 = {
    version: 3, origin: { e: 0, n: 0 }, chunkSize: CHUNK_SIZE, chunks, spawn: m.spawn, spawnBike: m.bikes.length > 0 ? ids.bike[0]! : null,
    boundary: m.boundary.map(([x, z]) => [x, h(x, z), z]), carModels: [], models: [], bikeModels: [], rackModels: [], characterModels: [],
    datum: t.datum, farGroundY: -0.5, ...(m.transit ? { transit: m.transit } : {}),
    mapTiles: { size: 1000, tiles: [], overview: { file: 'map_overview.json', bytes: 0 } }, attribution: '',
  };
  return { manifest, source: memorySource(tiles), tiles, ids: { car: (i) => ids.car[i]!, bike: (i) => ids.bike[i]!, lamp: (i) => ids.lamp[i]! } };
}

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const TILE_DIR = (process.env.NN_TILE_WORLD ?? 'data/reference/world-s2').replace(/^(?!\/)/, REPO).replace(/\/?$/, '/');
/** The pipeline's tile world exists (NN_TILE_WORLD, default data/reference/world-s2; not versioned). */
export const haveRealWorld = existsSync(TILE_DIR + MANIFEST_FILE);

/** The real world as sim tiles, read from disk as they are needed (fileSource). */
export function realWorld(): TiledWorldSource {
  const manifest = parseManifestV3(JSON.parse(readFileSync(TILE_DIR + MANIFEST_FILE, 'utf8')));
  const read = async (f: string): Promise<ArrayBuffer> => {
    const b = await readFile(TILE_DIR + f);
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
  };
  return { manifest, source: fileSource(read, new ChunkDirectory(manifest.chunks)) };
}

/** Ids of the sims made by SimWorld.sim. */
const IDS = new WeakMap<WorldSim, WorldIds>();
export const idsOf = (sim: WorldSim): WorldIds => {
  const ids = IDS.get(sim);
  if (!ids) throw new Error('idsOf: a sim not made by FIXTURE_WORLDS');
  return ids;
};

/** A form a sim suite runs in. */
export type SimWorld = {
  name: string;
  /** A sim of `a` (default: the fixture) as sim tiles; active 'all' unless opts say otherwise. */
  sim(a?: FixturePlan, opts?: { foci?: 'players' | { x: number; z: number }[]; streamCity?: readonly { x: number; z: number }[]; active?: 'all' | 'players' }): Promise<WorldSim>;
};

export const FIXTURE_WORLDS: readonly SimWorld[] = [
  {
    name: 'fixture tiles',
    sim: async (a = fixturePlan(), o = {}) => {
      const w = fixtureWorld(a);
      const sim = await WorldSim.create(w, { ...o, active: o.active ?? 'all' });
      IDS.set(sim, w.ids);
      if ((o.active ?? 'all') === 'players') await sim.ensureAround(o.streamCity ?? []);
      return sim;
    },
  },
];
