import { expect, test } from 'vitest';
import { decodeObjTile, drawnObjects, encodeObjTile, OBJ_TILE_VERSION, objTileFile } from './objtile';
import { quantizeTileObjects, type TileObjects } from './objtile';
import { decodeSimTile, encodeSimTile, type SimTile } from './simtile';

const empty = (): TileObjects => ({ lamps: [], trees: [], parked: [], bikes: [], racks: [], shops: [], tramStops: [] });

const objects = (): TileObjects => quantizeTileObjects({
  lamps: [{ x: 201.25, y: 3.5, z: -17.125 }, { x: 250, y: 4, z: 10 }],
  trees: [{ x: 210.5, y: 2.75, z: 33 }],
  parked: [{ x: 220.5, y: 1.25, z: 40.75, qx: 0, qy: Math.sin(0.25), qz: 0, qw: Math.cos(0.25), heading: 0.5, color: 0xffffff, type: 3 }],
  bikes: [{ x: 230.001, y: 1.002, z: 45.5, heading: -1.2, type: 6, color: 0x336699, down: true }],
  racks: [{ x: 232, y: 1, z: 47, heading: 1.2, kind: 1 }],
  shops: [
    { x: 240, z: 50, label: 'Bäckerei Müller', type: 'bakery', buildingId: 'DENW1' },
    { x: 242, z: 52, label: 'Büdchen', type: 'kiosk', buildingId: 'DENW2', sign: { x: 242.5, y: 6.1, z: 52, heading: 1.57, width: 4 } },
  ],
  tramStops: [{ name: 'Florastr.', x: 260, y: 2, z: 70, heading: -1.5 }],
});

test('constants and file names', () => {
  expect(OBJ_TILE_VERSION).toBe(1);
  expect(objTileFile(3, -2)).toBe('obj_3_-2.bin');
});

test('round trip; the file is a 16-byte header (NNO1, version, ix, iz) and exactly the sim tile\'s objects section', () => {
  const o = objects();
  const buf = encodeObjTile(1, -1, o);
  expect(decodeObjTile(buf)).toEqual({ ix: 1, iz: -1, objects: o });
  const v = new DataView(buf);
  expect(String.fromCharCode(...new Uint8Array(buf, 0, 4))).toBe('NNO1');
  expect([v.getUint32(4, true), v.getInt32(8, true), v.getInt32(12, true)]).toEqual([OBJ_TILE_VERSION, 1, -1]);
  // the sim tile's objects section (id 4) holds the same bytes
  const tile: SimTile = { ix: 1, iz: -1, terrain: { x0: 0, z0: 0, cols: 0, rows: 0, datum: 0, heights: new Float32Array(0) }, pieces: [], vertices: new Float32Array(0), objects: o };
  const sim = encodeSimTile(tile), sv = new DataView(sim);
  let section: Uint8Array | null = null;
  for (let i = 0; i < sv.getUint32(16, true); i++) {
    const at = 20 + 12 * i;
    if (sv.getUint32(at, true) === 4) section = new Uint8Array(sim, sv.getUint32(at + 4, true), sv.getUint32(at + 8, true));
  }
  expect(new Uint8Array(buf, 16)).toEqual(section);
  expect(decodeSimTile(sim).objects).toEqual(o);
});

test('errors name the file; a wrong magic, another version and a truncated file are refused', () => {
  const buf = encodeObjTile(2, 5, objects());
  for (const len of [0, 3, 15, buf.byteLength - 1]) expect(() => decodeObjTile(buf.slice(0, len), 'obj_2_5.bin')).toThrow(/obj_2_5\.bin/);
  expect(() => decodeObjTile(buf.slice(0, buf.byteLength - 1))).toThrow(/obj_2_5\.bin: objects section truncated/); // (name from the header)
  const bad = buf.slice(0);
  new Uint8Array(bad)[0] = 'X'.charCodeAt(0);
  expect(() => decodeObjTile(bad, 'obj_2_5.bin')).toThrow(/obj_2_5\.bin: bad magic/);
  const newer = buf.slice(0);
  new DataView(newer).setUint32(4, OBJ_TILE_VERSION + 1, true);
  expect(() => decodeObjTile(newer)).toThrow(/obj_2_5\.bin: objects file format version 2; this build reads version 1 only/);
  // a sim tile is not an objects file
  const tile: SimTile = { ix: 2, iz: 5, terrain: { x0: 0, z0: 0, cols: 0, rows: 0, datum: 0, heights: new Float32Array(0) }, pieces: [], vertices: new Float32Array(0), objects: empty() };
  expect(() => decodeObjTile(encodeSimTile(tile), 'x.bin')).toThrow(/x\.bin: bad magic "NNS1"/);
});

test('drawnObjects keeps what the client draws from tile data (lamps, trees, racks, shops with a sign, tram stops); null when none', () => {
  const o = objects();
  expect(drawnObjects(o)).toEqual({ ...o, parked: [], bikes: [], shops: [o.shops[1]] });
  expect(drawnObjects({ ...empty(), parked: o.parked, bikes: o.bikes, shops: [o.shops[0]!] })).toBeNull();
  for (const k of ['lamps', 'trees', 'racks', 'tramStops'] as const) expect(drawnObjects({ ...empty(), [k]: o[k] })).not.toBeNull();
  expect(drawnObjects({ ...empty(), shops: [o.shops[1]!] })).not.toBeNull();
});
