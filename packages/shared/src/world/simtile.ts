import { decodeCollision, encodeCollision } from '../assets/collision';
import type { Shop } from '../assets/manifest';
import type { TerrainGrid } from '../assets/terrain';
import { BIKE_TYPES } from '../physics/biketypes';
import { CAR_TYPES } from '../physics/cartypes';
import type { Piece } from '../physics/world';

export const SIM_TILE_VERSION = 1;
/** Rows/columns of terrain cells a tile holds beyond its 200 m square on every side. */
export const TERRAIN_RING = 8;

/** File name of chunk (ix, iz)'s sim tile. */
export const simTileFile = (ix: number, iz: number): string => `sim_${ix}_${iz}.bin`;

/**
 * Objects of one chunk with their final pose (local world coordinates, y = height of the foot point). The codec
 * stores positions (x, y, z, also of shop signs) as int32 millimetres and headings, quaternions and sign widths as
 * float32; quantizeTileObjects applies exactly that, so the pipeline quantises first and computes everything that
 * depends on a value (e.g. a height under a position) from the quantised one. Then a round trip is exact.
 * parked: the car's resting pose as parkedPose gives it (y = chassis centre, VEHICLE_REST_Y above the terrain; q = its
 * rotation), heading its yaw; type = index in CAR_TYPES. bikes: type = index in
 * BIKE_TYPES, down = lies on its side. racks: kind 0 stand, 1 wall loop. Shops are the manifest's shops unchanged.
 */
export type TileObjects = {
  lamps: { x: number; y: number; z: number }[];
  trees: { x: number; y: number; z: number }[];
  parked: { x: number; y: number; z: number; qx: number; qy: number; qz: number; qw: number; heading: number; color: number; type: number }[];
  bikes: { x: number; y: number; z: number; heading: number; type: number; color: number; down: boolean }[];
  racks: { x: number; y: number; z: number; heading: number; kind: number }[];
  shops: Shop[];
  tramStops: { name: string; x: number; y: number; z: number; heading: number }[];
};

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

// (+ 0 turns the −0 of values in (−0.0005, 0] into +0, which is what the codec decodes)
const mm = (v: number): number => Math.round(v * 1000) / 1000 + 0;
const f32 = Math.fround;

/** `o` as the codec stores it (see TileObjects). */
export function quantizeTileObjects(o: TileObjects): TileObjects {
  return {
    lamps: o.lamps.map((l) => ({ x: mm(l.x), y: mm(l.y), z: mm(l.z) })),
    trees: o.trees.map((t) => ({ x: mm(t.x), y: mm(t.y), z: mm(t.z) })),
    parked: o.parked.map((c) => ({ x: mm(c.x), y: mm(c.y), z: mm(c.z), qx: f32(c.qx), qy: f32(c.qy), qz: f32(c.qz), qw: f32(c.qw), heading: f32(c.heading), color: c.color, type: c.type })),
    bikes: o.bikes.map((b) => ({ x: mm(b.x), y: mm(b.y), z: mm(b.z), heading: f32(b.heading), type: b.type, color: b.color, down: b.down })),
    racks: o.racks.map((r) => ({ x: mm(r.x), y: mm(r.y), z: mm(r.z), heading: f32(r.heading), kind: r.kind })),
    shops: o.shops.map((s) => {
      const shop: TileObjects['shops'][number] = { x: mm(s.x), z: mm(s.z), label: s.label, type: s.type };
      if (s.buildingId !== undefined) shop.buildingId = s.buildingId;
      if (s.sign) shop.sign = { x: mm(s.sign.x), y: mm(s.sign.y), z: mm(s.sign.z), heading: f32(s.sign.heading), width: f32(s.sign.width) };
      return shop;
    }),
    tramStops: o.tramStops.map((s) => ({ name: s.name, x: mm(s.x), y: mm(s.y), z: mm(s.z), heading: f32(s.heading) })),
  };
}

/** Growable little-endian byte writer. */
class Writer {
  private buf = new ArrayBuffer(256);
  private view = new DataView(this.buf);
  length = 0;
  private room(n: number): number {
    if (this.length + n > this.buf.byteLength) {
      const next = new ArrayBuffer(Math.max(2 * this.buf.byteLength, this.length + n));
      new Uint8Array(next).set(new Uint8Array(this.buf, 0, this.length));
      this.buf = next;
      this.view = new DataView(next);
    }
    const at = this.length;
    this.length += n;
    return at;
  }
  // (room() may replace this.view, so it runs before this.view is read)
  u8(v: number, what: string): void {
    if (!Number.isInteger(v) || v < 0 || v > 255) throw new Error(`${what} ${v} is not an integer 0..255`);
    const at = this.room(1);
    this.view.setUint8(at, v);
  }
  u16(v: number): void {
    const at = this.room(2);
    this.view.setUint16(at, v, true);
  }
  u32(v: number, what = 'count'): void {
    if (!Number.isInteger(v) || v < 0 || v > 0xffffffff) throw new Error(`${what} ${v} is not a uint32`);
    const at = this.room(4);
    this.view.setUint32(at, v, true);
  }
  i32(v: number): void {
    const at = this.room(4);
    this.view.setInt32(at, v, true);
  }
  f32(v: number, what: string): void {
    if (!Number.isFinite(v)) throw new Error(`non-finite ${what}`);
    const at = this.room(4);
    this.view.setFloat32(at, v, true);
  }
  f64(v: number, what: string): void {
    if (!Number.isFinite(v)) throw new Error(`non-finite ${what}`);
    const at = this.room(8);
    this.view.setFloat64(at, v, true);
  }
  /** Position component as int32 millimetres. */
  mm(v: number, what: string): void {
    const q = Math.round(v * 1000);
    if (!Number.isFinite(v) || q < -0x80000000 || q > 0x7fffffff) throw new Error(`${what} ${v} out of range`);
    this.i32(q);
  }
  str(s: string): void {
    const b = new TextEncoder().encode(s);
    if (b.length > 0xffff) throw new Error('string longer than 65535 bytes');
    this.u16(b.length);
    this.bytes(b);
  }
  bytes(b: Uint8Array): void {
    const at = this.room(b.length);
    new Uint8Array(this.buf).set(b, at);
  }
  done(): Uint8Array { return new Uint8Array(this.buf, 0, this.length); }
}

/** Bounds-checked little-endian reader over one section. */
class Reader {
  private o: number;
  private readonly end: number;
  constructor(private readonly view: DataView, offset: number, length: number, private readonly what: string) {
    this.o = offset;
    this.end = offset + length;
  }
  private take(n: number): number {
    if (this.o + n > this.end) throw new Error(`${this.what} section truncated`);
    const at = this.o;
    this.o += n;
    return at;
  }
  u8(): number { return this.view.getUint8(this.take(1)); }
  u16(): number { return this.view.getUint16(this.take(2), true); }
  u32(): number { return this.view.getUint32(this.take(4), true); }
  i32(): number { return this.view.getInt32(this.take(4), true); }
  f32(): number { return this.view.getFloat32(this.take(4), true); }
  f64(): number { return this.view.getFloat64(this.take(8), true); }
  mm(): number { return this.i32() / 1000; }
  str(): string {
    const n = this.u16();
    return new TextDecoder().decode(new Uint8Array(this.view.buffer, this.view.byteOffset + this.take(n), n));
  }
  /** At least n·size bytes are left (guards counts before allocating). */
  fits(n: number, size: number): void { if (this.o + n * size > this.end) throw new Error(`${this.what} section truncated`); }
  finish(): void { if (this.o !== this.end) throw new Error(`${this.what} section has ${this.end - this.o} bytes left over`); }
}

function writeTerrain(t: TerrainGrid, base: number): Uint8Array {
  const n = t.cols * t.rows;
  if (t.heights.length !== n) throw new Error('terrain heights length does not match cols*rows');
  const w = new Writer();
  w.f64(t.x0, 'terrain x0'); w.f64(t.z0, 'terrain z0'); w.f64(t.datum, 'terrain datum'); w.f64(base, 'terrain base');
  w.u32(t.cols); w.u32(t.rows);
  for (const h of t.heights) {
    if (!Number.isFinite(h)) throw new Error('non-finite terrain height');
    const cm = Math.round((h - base) * 100);
    if (cm < 0) throw new Error(`terrain height ${h} below base ${base}`);
    if (cm > MAX_CM) throw new Error(`terrain height ${h} more than 655.35 m above base ${base}`);
    w.u16(cm);
  }
  return w.done();
}

function readTerrain(r: Reader): TerrainGrid {
  const x0 = r.f64(), z0 = r.f64(), datum = r.f64(), base = r.f64(), cols = r.u32(), rows = r.u32();
  r.fits(cols * rows, 2);
  const heights = new Float32Array(cols * rows);
  // the same expression as decodeTerrain: Float32(base + cm/100), so heights match the pipeline's terrain file bit for bit
  for (let i = 0; i < heights.length; i++) heights[i] = base + r.u16() / 100;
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

function writeObjects(o: TileObjects): Uint8Array {
  const w = new Writer();
  const xyz = (p: { x: number; y: number; z: number }, what: string): void => { w.mm(p.x, `${what} x`); w.mm(p.y, `${what} y`); w.mm(p.z, `${what} z`); };
  w.u32(o.lamps.length);
  for (const l of o.lamps) xyz(l, 'lamp');
  w.u32(o.trees.length);
  for (const t of o.trees) xyz(t, 'tree');
  w.u32(o.parked.length);
  for (const c of o.parked) {
    xyz(c, 'parked car');
    w.f32(c.qx, 'parked car qx'); w.f32(c.qy, 'parked car qy'); w.f32(c.qz, 'parked car qz'); w.f32(c.qw, 'parked car qw');
    w.f32(c.heading, 'parked car heading'); w.u32(c.color, 'parked car color'); w.u8(c.type, 'parked car type');
  }
  w.u32(o.bikes.length);
  for (const b of o.bikes) {
    xyz(b, 'bike');
    w.f32(b.heading, 'bike heading'); w.u8(b.type, 'bike type'); w.u32(b.color, 'bike color'); w.u8(b.down ? 1 : 0, 'bike down');
  }
  w.u32(o.racks.length);
  for (const r of o.racks) {
    xyz(r, 'rack');
    w.f32(r.heading, 'rack heading'); w.u8(r.kind, 'rack kind');
  }
  w.u32(o.shops.length);
  for (const s of o.shops) {
    w.mm(s.x, 'shop x'); w.mm(s.z, 'shop z'); w.str(s.label); w.str(s.type);
    w.u8((s.buildingId !== undefined ? 1 : 0) | (s.sign ? 2 : 0), 'shop flags');
    if (s.buildingId !== undefined) w.str(s.buildingId);
    if (s.sign) { xyz(s.sign, 'shop sign'); w.f32(s.sign.heading, 'shop sign heading'); w.f32(s.sign.width, 'shop sign width'); }
  }
  w.u32(o.tramStops.length);
  for (const s of o.tramStops) { w.str(s.name); xyz(s, 'tram stop'); w.f32(s.heading, 'tram stop heading'); }
  return w.done();
}

function readObjects(r: Reader): TileObjects {
  const list = <T>(size: number, item: () => T): T[] => {
    const n = r.u32();
    r.fits(n, size);
    const out: T[] = [];
    for (let i = 0; i < n; i++) out.push(item());
    return out;
  };
  const xyz = () => ({ x: r.mm(), y: r.mm(), z: r.mm() });
  /** A byte that indexes a table of `count` entries (the pools and views look it up). */
  const below = (count: number, what: string): number => {
    const v = r.u8();
    if (v >= count) throw new Error(`${what} ${v} out of range (0–${count - 1})`);
    return v;
  };
  const o: TileObjects = {
    lamps: list(12, xyz),
    trees: list(12, xyz),
    parked: list(37, () => ({ ...xyz(), qx: r.f32(), qy: r.f32(), qz: r.f32(), qw: r.f32(), heading: r.f32(), color: r.u32(), type: below(CAR_TYPES.length, 'car type') })),
    bikes: list(22, () => ({ ...xyz(), heading: r.f32(), type: below(BIKE_TYPES.length, 'bike type'), color: r.u32(), down: r.u8() === 1 })),
    racks: list(17, () => ({ ...xyz(), heading: r.f32(), kind: below(2, 'rack kind') })),
    shops: list(13, () => {
      const shop: TileObjects['shops'][number] = { x: r.mm(), z: r.mm(), label: r.str(), type: r.str() };
      const flags = r.u8();
      if (flags & 1) shop.buildingId = r.str();
      if (flags & 2) shop.sign = { ...xyz(), heading: r.f32(), width: r.f32() };
      return shop;
    }),
    tramStops: list(18, () => ({ name: r.str(), ...xyz(), heading: r.f32() })),
  };
  r.finish();
  return o;
}

/**
 * Layout: 'NNS1', uint32 version, int32 ix, iz, uint32 section count n, then n × (uint32 id, offset, length) and the
 * sections (little-endian; offsets from the start of the file). A reader skips sections whose id it does not know.
 * 1 terrain: float64 x0, z0, datum, base, uint32 cols, rows, cols·rows uint16 = centimetres above `base` (pass the
 *   base of the world's terrain so heights decode bit-identically to its terrain file; throws if a height is below it
 *   or more than 655.35 m above).
 * 2 collision: the vertices in the collision codec's layout (assets/collision.ts: int32 cm, delta-coded; no indices, no
 *   boundary).
 * 3 pieces: uint32 count, per piece float64 x0, z0, size, uint32 index count, the indices as int32 differences.
 * 4 objects: lamps, trees, parked, bikes, racks, shops, tramStops, each a uint32 count and its records (see TileObjects;
 *   strings as uint16 byte length + UTF-8; a shop's flags byte: bit 0 buildingId, bit 1 sign follows).
 */
export function encodeSimTile(t: SimTile, base: number): ArrayBuffer {
  try {
    if (t.vertices.length % 3 !== 0) throw new Error('vertices length is not a multiple of 3');
    const sections: [number, Uint8Array][] = [
      [S_TERRAIN, writeTerrain(t.terrain, base)],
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
    if (version !== SIM_TILE_VERSION) throw new Error(`unsupported version ${version} (expected ${SIM_TILE_VERSION})`);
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
