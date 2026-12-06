import type { Shop } from '../assets/manifest';
import { BIKE_TYPES } from '../physics/biketypes';
import { CAR_TYPES } from '../physics/cartypes';
import { Reader, Writer } from './bytes';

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

/**
 * The objects codec (a sim tile's section 4, and an objects file after its header): lamps, trees, parked, bikes, racks,
 * shops, tramStops, each a uint32 count and its records (see TileObjects; strings as uint16 byte length + UTF-8; a
 * shop's flags byte: bit 0 buildingId, bit 1 sign follows).
 */
export function writeObjects(o: TileObjects): Uint8Array {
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

/** Reads what writeObjects wrote (the whole of `r`). */
export function readObjects(r: Reader): TileObjects {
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

export const OBJ_TILE_VERSION = 1;

/** File name of chunk (ix, iz)'s objects file. */
export const objTileFile = (ix: number, iz: number): string => `obj_${ix}_${iz}.bin`;

const MAGIC = 'NNO1';
const HEADER = 16; // magic + uint32 version + int32 ix, iz

/**
 * What the client draws of a chunk from tile data, for a chunk it does not simulate (its objects file): lamps (all, in
 * tile order: their ids), trees, racks, shops with a sign, tram stops. Parked cars and bikes are left out (the client
 * draws them from the simulation's pools), and so are shops without a sign (nothing draws them). null when nothing
 * is left: the chunk gets no objects file.
 */
export function drawnObjects(o: TileObjects): TileObjects | null {
  const shops = o.shops.filter((s) => s.sign);
  if (!o.lamps.length && !o.trees.length && !o.racks.length && !shops.length && !o.tramStops.length) return null;
  return { lamps: o.lamps, trees: o.trees, parked: [], bikes: [], racks: o.racks, shops, tramStops: o.tramStops };
}

/** Layout: 'NNO1', uint32 version, int32 ix, iz, then the objects codec (writeObjects; little-endian). */
export function encodeObjTile(ix: number, iz: number, o: TileObjects): ArrayBuffer {
  try {
    const w = new Writer();
    w.bytes(new TextEncoder().encode(MAGIC));
    w.u32(OBJ_TILE_VERSION);
    w.i32(ix); w.i32(iz);
    w.bytes(writeObjects(o));
    return w.done().slice().buffer;
  } catch (e) {
    throw new Error(`${objTileFile(ix, iz)}: ${(e as Error).message}`, { cause: e });
  }
}

/** Decodes an objects file; errors name `file` (default: the file name from its header, if readable). */
export function decodeObjTile(buf: ArrayBuffer, file?: string): { ix: number; iz: number; objects: TileObjects } {
  const view = new DataView(buf);
  const magic = buf.byteLength >= 4 ? String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3)) : '';
  const name = file ?? (magic === MAGIC && buf.byteLength >= HEADER ? objTileFile(view.getInt32(8, true), view.getInt32(12, true)) : 'objects file');
  try {
    if (buf.byteLength < HEADER) throw new Error(`truncated (${buf.byteLength} bytes)`);
    if (magic !== MAGIC) throw new Error(`bad magic ${JSON.stringify(magic)}`);
    const version = view.getUint32(4, true);
    if (version !== OBJ_TILE_VERSION) throw new Error(`objects file format version ${version}; this build reads version ${OBJ_TILE_VERSION} only (rebuild the world)`);
    const ix = view.getInt32(8, true), iz = view.getInt32(12, true);
    return { ix, iz, objects: readObjects(new Reader(view, HEADER, buf.byteLength - HEADER, 'objects')) };
  } catch (e) {
    throw new Error(`${name}: ${(e as Error).message}`, { cause: e });
  }
}
