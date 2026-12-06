import { decodeCollision, encodeCollision } from '../assets/collision';
import type { TerrainGrid } from '../assets/terrain';
import type { Piece } from '../physics/world';
import { Reader, Writer } from './bytes';
import { readObjects, writeObjects, type TileObjects } from './objtile';

/** 2: a tile's terrain stores its own base (stage 2's version 1 stored the world's). */
export const SIM_TILE_VERSION = 2;
/** Rows/columns of terrain cells a tile holds beyond its 200 m square on every side. */
export const TERRAIN_RING = 8;

/** File name of chunk (ix, iz)'s sim tile. */
export const simTileFile = (ix: number, iz: number): string => `sim_${ix}_${iz}.bin`;

/**
 * Everything the simulation needs of chunk (ix, iz): terrain = heights on x ∈ [ix·200 − TERRAIN_RING,
 * ix·200 + 200 + TERRAIN_RING] (217 × 217 samples), z likewise, clipped to the world's grid (then x0/z0 larger and
 * cols/rows smaller; cols = rows = 0 without terrain); vertices = the chunk's collision vertices (x, y, z triples,
 * 1 cm), pieces = its collision triangles split into pieces, indices into `vertices`.
 */
export type SimTile = { ix: number; iz: number; terrain: TerrainGrid; pieces: Piece[]; vertices: Float32Array; objects: TileObjects };

const MAGIC = 'NNS1';
const HEADER = 20; // magic + uint32 version + int32 ix, iz + uint32 section count
const ENTRY = 12; // uint32 id, offset, length
const S_TERRAIN = 1, S_COLLISION = 2, S_PIECES = 3, S_OBJECTS = 4;
const MAX_CM = 65535;


/**
 * Heights as whole centimetres above the tile's own base (its lowest cell's centimetre), so that a tile's bytes do not
 * depend on the rest of the world. A height is rounded to the nearest centimetre (the terrain is on that lattice).
 */
function writeTerrain(t: TerrainGrid): Uint8Array {
  const n = t.cols * t.rows;
  if (t.heights.length !== n) throw new Error('terrain heights length does not match cols*rows');
  const cm = new Float64Array(n);
  let base = Infinity;
  for (let i = 0; i < n; i++) {
    const h = t.heights[i]!;
    if (!Number.isFinite(h)) throw new Error('non-finite terrain height');
    cm[i] = Math.round(h * 100);
    base = Math.min(base, cm[i]!);
  }
  if (n === 0) base = 0;
  if (base < -0x80000000 || base > 0x7fffffff) throw new Error(`terrain base ${base / 100} m out of range`);
  const w = new Writer();
  w.f64(t.x0, 'terrain x0'); w.f64(t.z0, 'terrain z0'); w.f64(t.datum, 'terrain datum'); w.i32(base);
  w.u32(t.cols); w.u32(t.rows);
  for (let i = 0; i < n; i++) {
    if (cm[i]! - base > MAX_CM) throw new Error(`terrain heights span more than 655.35 m (${base / 100} to ${cm[i]! / 100} m)`);
    w.u16(cm[i]! - base);
  }
  return w.done();
}

function readTerrain(r: Reader): TerrainGrid {
  const x0 = r.f64(), z0 = r.f64(), datum = r.f64(), base = r.i32(), cols = r.u32(), rows = r.u32();
  r.fits(cols * rows, 2);
  const heights = new Float32Array(cols * rows);
  // Float32 of the absolute centimetres / 100 (one exact integer sum, one division): the value of that centimetre
  // whatever the base, and the same bits as the pipeline's terrain file gives (Float32(base + cm/100) with its world
  // base; see simtile.test.ts and simtile-real.test.ts)
  for (let i = 0; i < heights.length; i++) heights[i] = (base + r.u16()) / 100;
  r.finish();
  return { x0, z0, cols, rows, datum, heights };
}

function writePieces(pieces: readonly Piece[], vertexCount: number): Uint8Array {
  const w = new Writer();
  w.u32(pieces.length);
  for (const p of pieces) {
    w.f64(p.x0, 'piece x0'); w.f64(p.z0, 'piece z0'); w.f64(p.size, 'piece size');
    w.u32(p.idx.length);
    let prev = 0;
    for (const i of p.idx) {
      if (i >= vertexCount) throw new Error(`piece index ${i} out of range (${vertexCount} vertices)`);
      w.i32(i - prev);
      prev = i;
    }
  }
  return w.done();
}

function readPieces(r: Reader, vertexCount: number): Piece[] {
  const n = r.u32();
  r.fits(n, 28);
  const out: Piece[] = [];
  for (let k = 0; k < n; k++) {
    const x0 = r.f64(), z0 = r.f64(), size = r.f64(), m = r.u32();
    r.fits(m, 4);
    const idx = new Uint32Array(m);
    let p = 0;
    for (let i = 0; i < m; i++) {
      p += r.i32();
      if (p < 0 || p >= vertexCount) throw new Error(`piece index ${p} out of range (${vertexCount} vertices)`);
      idx[i] = p;
    }
    out.push({ x0, z0, size, idx });
  }
  r.finish();
  return out;
}

/**
 * Layout: 'NNS1', uint32 version, int32 ix, iz, uint32 section count n, then n × (uint32 id, offset, length) and the
 * sections (little-endian; offsets from the start of the file). A reader skips sections whose id it does not know.
 * 1 terrain: float64 x0, z0, datum, int32 base, uint32 cols, rows, cols·rows uint16 = centimetres above `base`, the
 *   tile's lowest height in whole centimetres (throws if the heights span more than 655.35 m); a height decodes as
 *   Float32((base + cm) / 100).
 * 2 collision: the vertices in the collision codec's layout (assets/collision.ts: int32 cm, delta-coded; no indices, no
 *   boundary).
 * 3 pieces: uint32 count, per piece float64 x0, z0, size, uint32 index count, the indices as int32 differences.
 * 4 objects: the objects codec (objtile.ts, writeObjects).
 * The bytes depend on the tile alone.
 */
export function encodeSimTile(t: SimTile): ArrayBuffer {
  try {
    if (t.vertices.length % 3 !== 0) throw new Error('vertices length is not a multiple of 3');
    const sections: [number, Uint8Array][] = [
      [S_TERRAIN, writeTerrain(t.terrain)],
      [S_COLLISION, new Uint8Array(encodeCollision({ vertices: t.vertices, indices: new Uint32Array(0), boundary: new Float32Array(0) }))],
      [S_PIECES, writePieces(t.pieces, t.vertices.length / 3)],
      [S_OBJECTS, writeObjects(t.objects)],
    ];
    const w = new Writer();
    w.bytes(new TextEncoder().encode(MAGIC));
    w.u32(SIM_TILE_VERSION);
    w.i32(t.ix); w.i32(t.iz);
    w.u32(sections.length);
    let offset = HEADER + ENTRY * sections.length;
    for (const [id, data] of sections) { w.u32(id); w.u32(offset); w.u32(data.length); offset += data.length; }
    for (const [, data] of sections) w.bytes(data);
    return w.done().slice().buffer;
  } catch (e) {
    throw new Error(`${simTileFile(t.ix, t.iz)}: ${(e as Error).message}`, { cause: e });
  }
}

/** Decodes a sim tile; errors name `file` (default: the file name from the tile's header, if readable). */
export function decodeSimTile(buf: ArrayBuffer, file?: string): SimTile {
  const view = new DataView(buf);
  const magic = buf.byteLength >= 4 ? String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3)) : '';
  const name = file ?? (magic === MAGIC && buf.byteLength >= HEADER ? simTileFile(view.getInt32(8, true), view.getInt32(12, true)) : 'sim tile');
  try {
    if (buf.byteLength < HEADER) throw new Error(`truncated (${buf.byteLength} bytes)`);
    if (magic !== MAGIC) throw new Error(`bad magic ${JSON.stringify(magic)}`);
    const version = view.getUint32(4, true);
    if (version !== SIM_TILE_VERSION) throw new Error(`sim tile format version ${version}; this build reads version ${SIM_TILE_VERSION} only (rebuild the world)`);
    const ix = view.getInt32(8, true), iz = view.getInt32(12, true), n = view.getUint32(16, true);
    if (buf.byteLength < HEADER + ENTRY * n) throw new Error('truncated section table');
    const found = new Map<number, { offset: number; length: number }>();
    for (let i = 0; i < n; i++) {
      const at = HEADER + ENTRY * i;
      const id = view.getUint32(at, true), offset = view.getUint32(at + 4, true), length = view.getUint32(at + 8, true);
      if (offset + length > buf.byteLength) throw new Error(`section ${id} truncated`);
      if (found.has(id)) throw new Error(`section ${id} twice`);
      found.set(id, { offset, length });
    }
    const section = (id: number, what: string): Reader => {
      const s = found.get(id);
      if (!s) throw new Error(`no ${what} section`);
      return new Reader(view, s.offset, s.length, what);
    };
    const terrain = readTerrain(section(S_TERRAIN, 'terrain'));
    const c = found.get(S_COLLISION);
    if (!c) throw new Error('no collision section');
    const vertices = decodeCollision(buf.slice(c.offset, c.offset + c.length)).vertices;
    if (vertices.length % 3 !== 0) throw new Error('collision vertices length is not a multiple of 3');
    const pieces = readPieces(section(S_PIECES, 'pieces'), vertices.length / 3);
    const objects = readObjects(section(S_OBJECTS, 'objects'));
    return { ix, iz, terrain, pieces, vertices, objects };
  } catch (e) {
    throw new Error(`${name}: ${(e as Error).message}`, { cause: e });
  }
}
