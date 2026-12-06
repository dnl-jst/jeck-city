import { expect, test } from 'vitest';
import { chunkKey, parseManifestV3, SIGN_Y, type WorldManifestV3 } from './manifest';

const validV3 = (): WorldManifestV3 => ({
  version: 3,
  origin: { e: 356198, n: 5647717 },
  chunkSize: 200,
  chunks: [
    { key: '0_0', ix: 0, iz: 0, glb: { file: 'chunk_0_0.glb', bytes: 1234 }, sim: { file: 'sim_0_0.bin', bytes: 99 }, obj: { file: 'obj_0_0.bin', bytes: 12 }, cars: 3, bikes: 0, lamps: 7 },
    { key: '1_0', ix: 1, iz: 0, glb: null, sim: { file: 'sim_1_0.bin', bytes: 50 }, obj: null, cars: 0, bikes: 2, lamps: 0 },
  ],
  spawn: { x: 1, y: 0.12, z: 2, heading: 3 },
  spawnBike: 1,
  boundary: [[0, 1.5, 0], [1, 1.25, 0], [1, 1, 1]],
  carModels: [{ type: 'smart', file: 'car_smart.glb', lod: 'car_smart_lod.glb', bytes: 7 }],
  models: [{ id: 'DENW3', chunk: '0_0', file: 'model_a.glb', bytes: 99 }],
  bikeModels: [{ type: 'longjohn', file: 'bike_longjohn.glb', bytes: 10 }],
  rackModels: [{ kind: 0, file: 'rack_hoop.glb', bytes: 5 }],
  characterModels: [{ variant: 'woman', file: 'character_woman.glb', bytes: 7 }],
  datum: 47.3,
  farGroundY: -9.4,
  transit: { headway: 600, stations: [{ name: 'Ebertplatz', x: 1, y: -10, z: 2 }], tracks: [{ pts: [0, -10, 0, 10, -10, 0], stops: [{ station: 0, s: 5, side: 1 }] }], openings: [[0, 0, 1, 1]] },
  mapTiles: { size: 1000, tiles: [{ key: '0_0', file: 'map_0_0.json', bytes: 500 }], overview: { file: 'map_overview.json', bytes: 800 } },
  attribution: '© OpenStreetMap-Mitwirkende (ODbL)',
});

test('manifest v3 parse accepts a valid manifest (JSON round trip), transit optional', () => {
  const m = validV3();
  expect(parseManifestV3(JSON.parse(JSON.stringify(m)))).toEqual(m);
  const { transit: _t, ...noTransit } = m;
  expect(parseManifestV3(noTransit)).toEqual(noTransit);
  expect(parseManifestV3({ ...m, spawnBike: null }).spawnBike).toBeNull();
});

test('manifest v3 parse rejects bad versions, chunks, boundary and map tiles', () => {
  expect(() => parseManifestV3({ ...validV3(), version: 2 })).toThrow();
  expect(() => parseManifestV3({ ...validV3(), version: 4 })).toThrow(/version/);
  const chunk = validV3().chunks[0]!;
  expect(() => parseManifestV3({ ...validV3(), chunks: [{ ...chunk, sim: null }] })).toThrow();
  const { obj: _o, ...noObj } = chunk; // (stage 2's directory had no objects files: no backward compatibility)
  expect(() => parseManifestV3({ ...validV3(), chunks: [noObj] })).toThrow(/chunks\[0\]\.obj/);
  expect(() => parseManifestV3({ ...validV3(), chunks: [{ ...chunk, obj: { file: 'obj_0_0.bin' } }] })).toThrow(/obj/);
  expect(() => parseManifestV3({ ...validV3(), chunks: [{ ...chunk, cars: -1 }] })).toThrow();
  expect(() => parseManifestV3({ ...validV3(), chunks: [{ ...chunk, lamps: 1.5 }] })).toThrow();
  expect(() => parseManifestV3({ ...validV3(), chunks: [{ ...chunk, key: '1_1' }] })).toThrow();
  expect(() => parseManifestV3({ ...validV3(), boundary: [[0, 0]] })).toThrow();
  expect(() => parseManifestV3({ ...validV3(), mapTiles: { ...validV3().mapTiles, size: 500 } })).toThrow();
  expect(() => parseManifestV3({ ...validV3(), spawnBike: undefined })).toThrow();
  const bikes = validV3().chunks.reduce((n, c) => n + c.bikes, 0);
  expect(() => parseManifestV3({ ...validV3(), spawnBike: bikes })).toThrow(/spawnBike/);
  expect(parseManifestV3({ ...validV3(), spawnBike: bikes - 1 }).spawnBike).toBe(bikes - 1);
  const { carModels: _c, ...noCars } = validV3();
  expect(() => parseManifestV3(noCars)).toThrow();
});

test('manifest parse: the models are validated (car types, bike types, rack kinds, figure variants)', () => {
  expect(() => parseManifestV3({ ...validV3(), models: [{ id: 'a', chunk: '0_0', file: 'm.glb' }] })).toThrow();
  expect(() => parseManifestV3({ ...validV3(), carModels: [{ ...validV3().carModels[0], type: 'bus' }] })).toThrow();
  expect(() => parseManifestV3({ ...validV3(), bikeModels: [{ type: 'unicycle', file: 'x.glb', bytes: 1 }] })).toThrow();
  expect(() => parseManifestV3({ ...validV3(), rackModels: [{ kind: 2, file: 'x.glb', bytes: 1 }] })).toThrow();
  expect(() => parseManifestV3({ ...validV3(), characterModels: [{ variant: 'robot', file: 'x.glb', bytes: 1 }] })).toThrow();
});

test('SIGN_Y is the sign board centre above the building base', () => expect(SIGN_Y).toBe(3.975));

test('chunk key for point', () => expect(chunkKey(-1, 399)).toBe('-1_1'));
