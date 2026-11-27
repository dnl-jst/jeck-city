/// <reference types="node" />
import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { CHUNK_SIZE, chunkKey, parseManifestV3, type WorldManifest, type WorldManifestV3 } from '../assets/manifest';
import { heightAt, type TerrainGrid } from '../assets/terrain';
import { tilesOf } from '../physics/seam.test-util';
import { ChunkDirectory, type ChunkEntry } from '../world/directory';
import { chunkPieces, prepareCollision } from '../world/prepare';
import { simTileFile, type SimTile, type TileObjects } from '../world/simtile';
import { fileSource, memorySource } from '../world/source';
import { loadWorldAssets, type WorldAssets } from './assets';
import { parkedPose } from './rules';
import { WorldSim, type TiledWorldSource } from './world-sim';

/** Half size of the synthetic world (m). */
const HALF = 150;

/**
 * Small synthetic world: flat terrain at y = 0 (±150 m, no city mesh), boundary ±140 m, spawn at the origin facing
 * +z, 4 parked cars, 2 lamps, 1 tree. Car 0 stands at (5, 0) facing +z, its left side towards +x.
 */
export function fixtureAssets(): WorldAssets {
  const cols = 2 * HALF + 1;
  const terrain: TerrainGrid = { x0: -HALF, z0: -HALF, cols, rows: cols, datum: 0, heights: new Float32Array(cols * cols) };
  const b = HALF - 10;
  const manifest: WorldManifest = {
    version: 2,
    origin: { e: 0, n: 0 },
    chunkSize: 200,
    chunks: [],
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
    carModels: [],
    models: [],
    bikeRacks: [],
    // a dutch bike off the spawn line, facing +z
    bikes: [{ x: -6, z: -30, heading: 0, type: 0, color: 0x3366cc }],
    bikeModels: [],
    rackModels: [],
    characterModels: [],
    terrain: { file: 'terrain.bin', bytes: 0 },
    datum: 0,
    farGroundY: -0.5,
    attribution: '',
  };
  const collision = {
    vertices: new Float32Array(0),
    indices: new Uint32Array(0),
    boundary: new Float32Array(manifest.boundary.flat()),
  };
  return { manifest, collision, terrain };
}

const WORLD_DIR = fileURLToPath(new URL('../../../../apps/client/public/world/', import.meta.url));
/** The pipeline's world files exist (apps/client/public/world, not versioned). */
export const haveRealAssets = ['manifest.json', 'collision.bin', 'terrain.bin'].every((f) => existsSync(WORLD_DIR + f));
/**
 * Timeout (ms) for a test that builds whole-city physics worlds: one takes ~9 s locally since Deutz (5 M collision
 * triangles), about three times that on a CI runner, and each further world in a process is slower (wasm memory
 * only grows).
 */
export const WHOLE_CITY_TIMEOUT = 300_000;

/** Raw bytes of a file in apps/client/public/world. */
export function readWorldFile(file: string): ArrayBuffer {
  const b = readFileSync(WORLD_DIR + file);
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
}

let real: Promise<WorldAssets> | null = null;
/** The real world assets (memoised; decoded once per test file). */
export function realAssets(): Promise<WorldAssets> {
  real ??= loadWorldAssets(async (f) => readWorldFile(f));
  return real;
}

/** Manifest index → id in a world (the whole world: the same; a tiled one: the chunk's first id + index in its tile). */
export type WorldIds = { car(i: number): number; bike(i: number): number; lamp(i: number): number };
const SAME: WorldIds = { car: (i) => i, bike: (i) => i, lamp: (i) => i };

/**
 * Whole-world assets cut into sim tiles as the pipeline cuts them: each chunk's terrain with its ring (clipped), its
 * collision pieces, and its objects in manifest order with the poses the whole world computes (lamps, trees, racks,
 * bikes and tram stops on the terrain, parked cars as parkedPose); no quantisation, so the content equals `a`.
 * Bikes and racks stand on the terrain: assets with a city mesh and bikes or racks are refused.
 */
export function tilesFromAssets(a: WorldAssets): TiledWorldSource & { tiles: SimTile[]; ids: WorldIds } {
  const { manifest: m, terrain: t } = a;
  if (a.collision.indices.length > 0 && (m.bikes.length > 0 || m.bikeRacks.length > 0)) throw new Error('tilesFromAssets: bikes and racks with a city mesh');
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
  const prep = prepareCollision(a.collision.vertices, a.collision.indices);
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
    chunks.push({ key, ix, iz, glb: null, sim: { file: simTileFile(ix, iz), bytes: 0 }, cars: idx.car.length, bikes: idx.bike.length, lamps: idx.lamp.length });
    for (const kind of ['car', 'bike', 'lamp'] as const) {
      first[kind].set(key, next[kind]);
      idx[kind].forEach((i, k) => (ids[kind][i] = next[kind] + k));
      next[kind] += idx[kind].length;
    }
  }
  const manifest: WorldManifestV3 = {
    version: 3, origin: m.origin, chunkSize: CHUNK_SIZE, chunks, spawn: m.spawn, spawnBike: m.bikes.length > 0 ? ids.bike[0]! : null,
    boundary: m.boundary.map(([x, z]) => [x, h(x, z), z]),
    carModels: m.carModels, models: m.models, bikeModels: m.bikeModels, rackModels: m.rackModels, characterModels: m.characterModels,
    datum: m.datum, farGroundY: m.farGroundY, ...(m.transit ? { transit: m.transit } : {}),
    mapTiles: { size: 1000, tiles: [], overview: { file: 'map_overview.json', bytes: 0 } }, attribution: m.attribution,
  };
  return { manifest, source: memorySource(tiles), tiles, ids: { car: (i) => ids.car[i]!, bike: (i) => ids.bike[i]!, lamp: (i) => ids.lamp[i]! } };
}

/** The fixture (or variant `a` of it) as sim tiles: four chunks around the origin (chunk lines at x = 0 and z = 0). */
export function fixtureWorld(a: WorldAssets = fixtureAssets()): TiledWorldSource & { tiles: SimTile[]; ids: WorldIds } {
  return tilesFromAssets(a);
}

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const TILE_DIR = (process.env.NN_TILE_WORLD ?? 'data/reference/world-s2').replace(/^(?!\/)/, REPO).replace(/\/?$/, '/');
/** The pipeline's tile world exists (NN_TILE_WORLD, default data/reference/world-s2; not versioned). */
export const haveRealWorld = existsSync(TILE_DIR + 'manifest3.json');

/** The real world as sim tiles, read from disk as they are needed (fileSource). */
export function realWorld(): TiledWorldSource {
  const manifest = parseManifestV3(JSON.parse(readFileSync(TILE_DIR + 'manifest3.json', 'utf8')));
  const read = async (f: string): Promise<ArrayBuffer> => {
    const b = await readFile(TILE_DIR + f);
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
  };
  return { manifest, source: fileSource(read, new ChunkDirectory(manifest.chunks)) };
}

/** Ids of the sims made by SimWorld.sim (whole-world sims: the manifest index). */
const IDS = new WeakMap<WorldSim, WorldIds>();
export const idsOf = (sim: WorldSim): WorldIds => IDS.get(sim) ?? SAME;

/** A form a sim suite runs in: the fixture's assets (or a variant) as one grid, or as tiles. */
export type SimWorld = {
  name: string;
  tiled: boolean;
  /** A sim of `a` (default: the fixture) in this form; tiles with active 'all' unless opts say otherwise. */
  sim(a?: WorldAssets, opts?: { foci?: 'players' | { x: number; z: number }[]; streamCity?: readonly { x: number; z: number }[]; active?: 'all' | 'players' }): Promise<WorldSim>;
};

export const FIXTURE_WORLDS: readonly SimWorld[] = [
  { name: 'fixture', tiled: false, sim: (a = fixtureAssets(), o = {}) => WorldSim.create(a, o) },
  {
    name: 'fixture tiles', tiled: true,
    sim: async (a = fixtureAssets(), o = {}) => {
      const w = fixtureWorld(a);
      const sim = await WorldSim.create(w, { active: 'all', ...o });
      IDS.set(sim, w.ids);
      if ((o.active ?? 'all') === 'players') await sim.ensureAround(o.streamCity ?? []);
      return sim;
    },
  },
];
