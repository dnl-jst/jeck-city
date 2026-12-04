import {
  CHUNK_SIZE, compactMesh, createPhysicsWorld, drawnObjects, dropZeroAreaTriangles, encodeObjTile, encodeSimTile, objTileFile, parkedPose, parseManifestV3,
  prepareCollision, simTileFile,
  surfaceBelow, TERRAIN_RING, terrainCollider, TUNING, VEHICLE_REST_Y, type ChunkEntry, type CollisionAsset, type Piece, type PhysicsWorld,
  type Prepared, type TerrainGrid, type TileObjects, type WorldManifestV3,
} from '@nn/shared';
import { windowInfo, type TerrainFile } from '../terrain/file.js';
import { heightAt, TerrainSampler } from '../terrain/height.js';
import { poseObjects, type Ground, type UnposedObjects } from './objects.js';

/** Tolerance for grid points that lie on a chunk edge up to float error (as ground.ts). */
const EPS = 1e-6;
/**
 * How far (m) a collision triangle can reach beyond the square of its piece: its centroid lies in the square and no edge
 * is longer than maxTriangleEdge (after the preparation), so no vertex is farther than 2/3 of that from it.
 */
const PIECE_REACH = TUNING.world.maxTriangleEdge;

const keyOf = (ix: number, iz: number) => `${ix}_${iz}`;
const parseKey = (key: string): [number, number] => key.split('_').map(Number) as [number, number];

/**
 * The terrain of chunk (ix, iz)'s tile: file.window of the chunk's cells (grid points on [ix·200, ix·200 + 200], as
 * groundSpan) plus TERRAIN_RING cells on every side, clipped to the grid; decoded exactly as the file stores it. A chunk
 * without a cell of the grid gets an empty terrain (0 × 0 at the chunk's corner).
 */
export function tileTerrain(file: TerrainFile, ix: number, iz: number): TerrainGrid {
  const x = ix * CHUNK_SIZE, z = iz * CHUNK_SIZE;
  const c0 = Math.max(0, Math.ceil(x - file.x0 - EPS) - TERRAIN_RING), c1 = Math.min(file.cols - 1, Math.floor(x + CHUNK_SIZE - file.x0 + EPS) + TERRAIN_RING);
  const r0 = Math.max(0, Math.ceil(z - file.z0 - EPS) - TERRAIN_RING), r1 = Math.min(file.rows - 1, Math.floor(z + CHUNK_SIZE - file.z0 + EPS) + TERRAIN_RING);
  if (c0 > c1 || r0 > r1) return { x0: x, z0: z, cols: 0, rows: 0, datum: file.datum, heights: new Float32Array(0) };
  return file.window(c0, r0, c1, r1);
}

/** Pieces concatenated, compacted together (first use order across the pieces, as chunkPieces), split again. */
function compactPieces(vertices: Float32Array, pieces: readonly Piece[], scratch: Int32Array<ArrayBuffer>): Prepared {
  const all = new Uint32Array(pieces.reduce((n, p) => n + p.idx.length, 0));
  let o = 0;
  for (const p of pieces) {
    all.set(p.idx, o);
    o += p.idx.length;
  }
  const m = compactMesh(vertices, all, scratch);
  o = 0;
  return {
    vertices: m.vertices,
    pieces: pieces.map((p) => {
      const idx = m.indices.slice(o, o + p.idx.length);
      o += p.idx.length;
      return { x0: p.x0, z0: p.z0, size: p.size, idx };
    }),
  };
}

/**
 * chunkPieces for every chunk at once (one pass over the pieces instead of one per chunk): chunk key → its pieces with
 * the vertices compacted to those they use. Equal to chunkPieces(prepared, ix, iz) for every key.
 */
export function chunkCollision(prepared: Prepared): Map<string, Prepared> {
  const groups = new Map<string, Piece[]>();
  for (const p of prepared.pieces) {
    const key = keyOf(Math.floor(p.x0 / CHUNK_SIZE), Math.floor(p.z0 / CHUNK_SIZE));
    let g = groups.get(key);
    if (!g) groups.set(key, (g = []));
    g.push(p);
  }
  const scratch = new Int32Array(prepared.vertices.length / 3).fill(-1);
  const out = new Map<string, Prepared>();
  for (const [key, pieces] of groups) out.set(key, compactPieces(prepared.vertices, pieces, scratch));
  return out;
}

/**
 * The collision of the tiles: `c` (the city's merged with the Stadtbahn's, on the 1 cm lattice) prepared once
 * (prepareCollision), grouped by chunk, and each chunk's vertices put on the 1 cm lattice the tile stores
 * them on (decodeSimTile gives exactly these values). A triangle the rounding made zero-area is dropped (`dropped`; the
 * pieces stay free of them), a piece left empty goes, and so does a chunk left without pieces. triangles: what the tiles
 * hold in all. The preparation's "no edge longer than maxTriangleEdge" holds before the rounding; after it an edge can be
 * up to √3 cm (≤ 1.7 cm) longer.
 */
export function tileCollision(c: CollisionAsset): { chunks: Map<string, Prepared>; dropped: number; triangles: number } {
  const chunks = chunkCollision(prepareCollision(c.vertices, c.indices));
  let dropped = 0, triangles = 0;
  for (const [key, p] of chunks) {
    const v = new Float32Array(p.vertices.length);
    for (let i = 0; i < v.length; i++) v[i] = Math.round(p.vertices[i]! * 100) / 100;
    let lost = 0;
    const pieces = p.pieces.map((q) => {
      const idx = dropZeroAreaTriangles(v, q.idx);
      lost += (q.idx.length - idx.length) / 3;
      return { ...q, idx };
    }).filter((q) => q.idx.length > 0);
    const q = lost ? compactPieces(v, pieces, new Int32Array(v.length / 3).fill(-1)) : { vertices: v, pieces };
    dropped += lost;
    for (const piece of q.pieces) triangles += piece.idx.length / 3;
    if (q.pieces.length) chunks.set(key, q);
    else chunks.delete(key);
  }
  return { chunks, dropped, triangles };
}

/** What the tiles are built from: the world's terrain (T3), the tiles' collision (tileCollision), objects per chunk (assignObjects), the chunk GLBs. */
export type TileInput = {
  terrain: TerrainFile;
  collision: ReadonlyMap<string, Prepared>;
  objects: ReadonlyMap<string, UnposedObjects>;
  glbs: ReadonlyMap<string, { file: string; bytes: number }>;
};

/** Measurements of a buildSimTiles run (filled while it runs); objTiles, objBytes: the objects files. */
export type TileStats = { tiles: number; bytes: number; largest: { file: string; bytes: number } | null; poseMs: number; worlds: number; objTiles: number; objBytes: number };

/** The chunk directory's keys: every chunk with a GLB, collision or an object, sorted by iz, then ix (this order defines the ids). */
export function directoryKeys(input: TileInput): string[] {
  const keys = new Set([...input.glbs.keys(), ...input.collision.keys(), ...input.objects.keys()]);
  return [...keys].map(parseKey).sort((a, b) => a[1] - b[1] || a[0] - b[0]).map(([ix, iz]) => keyOf(ix, iz));
}

const noObjects = (): TileObjects => ({ lamps: [], trees: [], parked: [], bikes: [], racks: [], shops: [], tramStops: [] });

/**
 * One sim tile per chunk of the directory, in directory order: its terrain (tileTerrain), collision and the objects
 * with their final poses (poseObjects); and its objects file (`obj`: what the client draws of those objects,
 * drawnObjects; null for a chunk without any). Both depend on the chunk alone. Bikes and racks need the static surface below them: for a chunk that has any,
 * one Rapier world holds the collision pieces and terrain fields of the chunk and its eight neighbours (those that can be
 * under one of its bikes or racks: the same colliders the server would build there from the tiles), freed right after.
 * The terrain windows are kept for the next row of chunks only.
 */
export async function* buildSimTiles(input: TileInput, stats?: TileStats): AsyncGenerator<{ entry: ChunkEntry; data: ArrayBuffer; obj: ArrayBuffer | null }> {
  const file = input.terrain;
  const keys = directoryKeys(input);
  const inDirectory = new Set(keys);
  const windows = new Map<string, TerrainGrid>();
  const terrainOf = (key: string): TerrainGrid => {
    let t = windows.get(key);
    if (!t) windows.set(key, (t = tileTerrain(file, ...parseKey(key))));
    return t;
  };
  for (const key of keys) {
    const [ix, iz] = parseKey(key);
    for (const k of windows.keys()) if (parseKey(k)[1] < iz - 1) windows.delete(k);
    const terrain = terrainOf(key);
    const t0 = performance.now();
    const objects = input.objects.get(key) ?? noObjects();
    const sampler = new TerrainSampler(file, terrain.cols > 0 ? terrain : undefined);
    const height = (x: number, z: number) => heightAt(sampler, x, z);
    const needsWorld = objects.bikes.length > 0 || objects.racks.length > 0;
    const pw = needsWorld ? await chunkWorld(ix, iz, [...objects.bikes, ...objects.racks], input.collision, (k) => (inDirectory.has(k) ? terrainOf(k) : null)) : null;
    let posed: TileObjects;
    try {
      const ground: Ground = {
        height,
        parked: (x, z, heading) => parkedOnFile(file, x, z, heading, height(x, z)),
        surface: (x, z, fromY) => surfaceBelow(pw!, x, z, fromY),
      };
      posed = poseObjects(objects, ground);
    } finally {
      pw?.world.free();
    }
    if (stats) {
      stats.poseMs += performance.now() - t0;
      if (pw) stats.worlds++;
    }
    const col = input.collision.get(key);
    const data = encodeSimTile({ ix, iz, terrain, pieces: col?.pieces ?? [], vertices: col?.vertices ?? new Float32Array(0), objects: posed });
    const sim = { file: simTileFile(ix, iz), bytes: data.byteLength };
    const drawn = drawnObjects(posed);
    const obj = drawn ? encodeObjTile(ix, iz, drawn) : null;
    if (stats) {
      stats.tiles++;
      stats.bytes += data.byteLength;
      if (!stats.largest || data.byteLength > stats.largest.bytes) stats.largest = sim;
      if (obj) {
        stats.objTiles++;
        stats.objBytes += obj.byteLength;
      }
    }
    const entry: ChunkEntry = {
      key, ix, iz, glb: input.glbs.get(key) ?? null, sim, obj: obj ? { file: objTileFile(ix, iz), bytes: obj.byteLength } : null,
      cars: posed.parked.length, bikes: posed.bikes.length, lamps: posed.lamps.length,
    };
    yield { entry, data, obj };
  }
}

/**
 * parkedPose(x, z, heading) on the whole terrain grid, from a small window of the file: evaluated on the window's
 * cell-index view at (x − x0, z − z0), which picks the same cell and fractions as the whole grid does (see heightAt in
 * terrain/height.ts). Checked: the pose's height must be exactly `ground` (heightAt there) + VEHICLE_REST_Y.
 */
function parkedOnFile(file: TerrainFile, x: number, z: number, heading: number, ground: number) {
  // (the window around the clamped position, one cell wider: also the last cell of a grid edge is whole in it)
  const cx = file.x0 + Math.min(Math.max(x - file.x0, 0), file.cols - 1), cz = file.z0 + Math.min(Math.max(z - file.z0, 0), file.rows - 1);
  const view = windowInfo(file.windowAt({ minX: cx, minZ: cz, maxX: cx, maxZ: cz }, 1))!.view;
  const p = parkedPose(x - file.x0, z - file.z0, heading, view);
  if (p.y !== ground + VEHICLE_REST_Y) throw new Error(`parked car at (${x}, ${z}): pose height ${p.y} is not the terrain's ${ground} + ${VEHICLE_REST_Y}`);
  return { ...p, x, z };
}

/**
 * A Rapier world with the static colliders below `points` (bikes and racks of chunk (ix, iz)): every collision piece of
 * the chunk and its eight neighbours whose triangles can reach a point (a trimesh as TiledWorld.addChunk makes it), and every
 * terrain field of those chunks (terrainCollider) that covers a point. The caller frees it.
 */
async function chunkWorld(ix: number, iz: number, points: readonly { x: number; z: number }[], collision: ReadonlyMap<string, Prepared>,
  terrainOf: (key: string) => TerrainGrid | null): Promise<PhysicsWorld> {
  const pw = await createPhysicsWorld();
  const R = pw.rapier;
  const body = pw.world.createRigidBody(R.RigidBodyDesc.fixed());
  const near = (x0: number, z0: number, x1: number, z1: number, margin: number) =>
    points.some((p) => p.x >= x0 - margin && p.x <= x1 + margin && p.z >= z0 - margin && p.z <= z1 + margin);
  for (let dz = -1; dz <= 1; dz++) {
    for (let dx = -1; dx <= 1; dx++) {
      const key = keyOf(ix + dx, iz + dz);
      const col = collision.get(key);
      if (col) {
        const scratch = new Int32Array(col.vertices.length / 3).fill(-1);
        for (const p of col.pieces) {
          if (!near(p.x0, p.z0, p.x0 + p.size, p.z0 + p.size, PIECE_REACH)) continue;
          const m = compactMesh(col.vertices, p.idx, scratch);
          pw.world.createCollider(R.ColliderDesc.trimesh(m.vertices, m.indices, R.TriMeshFlags.DELETE_DEGENERATE_TRIANGLES), body);
        }
      }
      const t = terrainOf(key);
      if (t && t.cols >= 2 && t.rows >= 2 && near(t.x0, t.z0, t.x0 + t.cols - 1, t.z0 + t.rows - 1, 0)) pw.world.createCollider(terrainCollider(t), body);
    }
  }
  pw.world.step(); // (builds the broad phase: ray casts see the colliders)
  return pw;
}

/**
 * The manifest (version 3) of a world: its world-wide fields `w`, the chunk directory, the id of the spawn bike and
 * the map tiles; the objects, the terrain and the collision live in the sim tiles. Validated with parseManifestV3
 * (throws if it does not parse).
 */
export function worldManifest(w: Omit<WorldManifestV3, 'version' | 'chunkSize' | 'chunks' | 'spawnBike' | 'mapTiles'>,
  o: { chunks: ChunkEntry[]; spawnBike: number | null; mapTiles: WorldManifestV3['mapTiles'] }): WorldManifestV3 {
  const m: WorldManifestV3 = {
    version: 3, origin: w.origin, chunkSize: CHUNK_SIZE, chunks: o.chunks, spawn: w.spawn, spawnBike: o.spawnBike, boundary: w.boundary,
    carModels: w.carModels, models: w.models, bikeModels: w.bikeModels, rackModels: w.rackModels, characterModels: w.characterModels,
    datum: w.datum, farGroundY: w.farGroundY, ...(w.transit ? { transit: w.transit } : {}), mapTiles: o.mapTiles, attribution: w.attribution,
  };
  parseManifestV3(JSON.parse(JSON.stringify(m)));
  return m;
}
