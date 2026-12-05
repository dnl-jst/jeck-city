import { afterEach, expect, test, vi } from 'vitest';
import { Scene } from 'three';
import { ChunkDirectory, type ChunkEntry, type SimTile, type TileObjects, type WorldIndex, type WorldManifestV3 } from '@nn/shared';
import { DrawTiles, nearestStop, STOP_SEARCH, UNHELD_KEEP_S } from './draw-tiles';
import { WorldLoader } from './loader';
import { WorldFiles } from './world-files';
import { BoundaryGlow } from './boundary-glow';
import { ClientObjectSource, decodeHere, fileReader, groundOf, loadTiledSim } from './sim-tiles';
import { tileFiles } from './tile-world.test-util';

const empty = (): TileObjects => ({ lamps: [], trees: [], parked: [], bikes: [], racks: [], shops: [], tramStops: [] });
const entry = (ix: number, iz: number, glb = true, cars = 0): ChunkEntry => ({
  key: `${ix}_${iz}`, ix, iz, glb: glb ? { file: `chunk_${ix}_${iz}.glb`, bytes: 1 } : null, sim: { file: `sim_${ix}_${iz}.bin`, bytes: 1 }, obj: null, cars, bikes: 0, lamps: 0,
});
const tile = (ix: number, iz: number, o: TileObjects = empty()): SimTile => ({
  ix, iz, terrain: { x0: 0, z0: 0, cols: 0, rows: 0, datum: 0, heights: new Float32Array(0) }, pieces: [], vertices: new Float32Array(0), objects: o,
});

afterEach(() => vi.unstubAllGlobals());

test('tapped decodes are kept (objects only); a load before attach waits, after it goes through the objects source once', async () => {
  const dir = new ChunkDirectory([entry(0, 0), entry(1, 0), entry(2, 0)]);
  const tiles = new DrawTiles(dir);
  const decode = tiles.tap(async (buf) => tile(new Uint8Array(buf)[0]!, 0));
  await decode(new Uint8Array([0]).buffer, 'sim_0_0.bin');
  const asked: string[] = [];
  expect(await tiles.load('0_0')).toEqual(empty()); // (decoded by the simulation: no request)
  let early: TileObjects | null = null;
  void tiles.load('1_0').then((o) => { early = o; });
  await new Promise((r) => setTimeout(r, 0));
  expect(early).toBeNull(); // waits: no source yet
  let answer!: (o: TileObjects) => void;
  tiles.attach({
    load: (key) => {
      asked.push(key);
      return new Promise((r) => { answer = r; });
    },
  });
  const again = tiles.load('1_0'); // (the same request)
  const lamps = { ...empty(), lamps: [{ x: 250, y: 1, z: 3 }] };
  answer(lamps);
  expect(await again).toEqual(lamps);
  expect(early).toEqual(lamps);
  expect(asked).toEqual(['1_0']);
  // a failing objects file rejects (the source backs off), and is asked again on the next load
  tiles.attach({ load: () => Promise.reject(new Error('objects file 2_0: 503')) });
  await expect(tiles.load('2_0')).rejects.toThrow(/503/);
  await expect(tiles.load('2_0')).rejects.toThrow(/503/);
});

test('a drawn chunk whose sim tile the simulation is fetching waits for that tile; if it fails, its objects file is fetched', async () => {
  const tiles = new DrawTiles(new ChunkDirectory([entry(0, 0), entry(1, 0), entry(2, 0)]));
  const asked: string[] = [];
  const lamps = { ...empty(), lamps: [{ x: 250, y: 1, z: 3 }] }, full = { ...lamps, trees: [{ x: 251, y: 1, z: 3 }] };
  let arrive!: (t: SimTile) => void, fail!: (e: unknown) => void;
  const simLoading = new Map<string, Promise<SimTile>>([['0_0', new Promise((r) => { arrive = r; })], ['1_0', new Promise((_, j) => { fail = j; })]]);
  tiles.attach({ load: async (key) => { asked.push(key); return lamps; } }, (key) => simLoading.get(key));
  const a = tiles.load('0_0'), b = tiles.load('1_0'), c = tiles.load('2_0');
  await new Promise((r) => setTimeout(r, 0));
  expect(asked).toEqual(['2_0']); // (nobody fetches 2_0's sim tile)
  tiles.offer('0_0', full); // (the tapped decode, before the simulation's load resolves)
  arrive(tile(0, 0, full));
  expect(await a).toBe(full);
  fail(new Error('sim tile 1_0: 503'));
  expect(await b).toBe(lamps);
  expect(await c).toBe(lamps);
  expect(asked).toEqual(['2_0', '1_0']);
});

test('an objects file that arrives after the chunk\'s sim tile was decoded does not replace the fuller tile objects', async () => {
  const tiles = new DrawTiles(new ChunkDirectory([entry(0, 0, true, 1)]));
  const car = { x: 1, y: 0, z: 1, heading: 0, type: 3, color: 5 } as TileObjects['parked'][number];
  const full = { ...empty(), parked: [car] }, objectsOnly = empty();
  let answer!: (o: TileObjects) => void;
  tiles.attach({ load: () => new Promise((r) => { answer = r; }) });
  const p = tiles.load('0_0'); // (draw-only: the objects file is asked for)
  tiles.offer('0_0', full); // (then the chunk became simulated: its sim tile was decoded first)
  expect(await p).toBe(full);
  answer(objectsOnly);
  await new Promise((r) => setTimeout(r, 0));
  expect(await tiles.load('0_0')).toBe(full);
  expect(tiles.object('car', 0)).toEqual(car);
});

test('drawn chunks: show/hide count revisions; near asks the directory grid only; prune forgets what nothing holds', () => {
  let now = 0;
  const chunks: ChunkEntry[] = [];
  for (let iz = 0; iz < 25; iz++) for (let ix = 0; ix < 40; ix++) chunks.push(entry(ix, iz, true, ix === 3 && iz === 3 ? 2 : 0));
  const real = new ChunkDirectory(chunks);
  let visited = 0;
  const dir = {
    near: (x: number, z: number, r: number) => { const o = real.near(x, z, r); visited += o.length; return o; },
    entry: (k: string) => real.entry(k), firstId: real.firstId.bind(real), locate: real.locate.bind(real),
  };
  const tiles = new DrawTiles(dir, () => now);
  const stops = { ...empty(), tramStops: [{ name: 'A', x: 650, y: 0, z: 650, heading: 0 }, { name: 'B', x: 790, y: 0, z: 610, heading: 0 }] };
  const cars = { ...empty(), parked: [0, 1].map((k) => ({ x: 700, y: 0, z: 700 + k, qx: 0, qy: 0, qz: 0, qw: 1, heading: 0, color: 0xff0000 + k, type: 2 })) };
  tiles.offer('3_3', cars);
  tiles.show('3_3', cars);
  tiles.show('3_3', cars); // (unchanged)
  tiles.show('4_3', stops);
  expect(tiles.revision).toBe(2);
  expect(nearestStop(tiles, 800, 640)).toEqual({ x: 790, z: 610, dist: Math.hypot(10, 30) });
  expect(nearestStop(tiles, 400, 400)).toBeNull(); // (both farther than STOP_SEARCH)
  expect(visited).toBeLessThanOrEqual(2 * 4); // a 100 m search touches at most 2 × 2 squares per call
  expect(tiles.object('car', real.firstId('car', '3_3') + 1)?.color).toBe(0xff0001);
  expect(tiles.object('car', 99)).toBeUndefined();
  tiles.hide('3_3');
  expect(tiles.revision).toBe(3);
  expect(tiles.near(700, 700, 10)).toEqual([]);
  expect(tiles.object('car', 1)?.color).toBe(0xff0001); // (kept a while: e.g. the colour of a remote car)
  now = UNHELD_KEEP_S * 1000 + 1;
  tiles.prune();
  expect(tiles.object('car', 1)).toBeUndefined();
  expect(tiles.kept).toBe(0); // (4_3 never was decoded here: shown only)
  expect(STOP_SEARCH).toBeGreaterThanOrEqual(80);
});

test('the loader draws a chunk\'s objects while its GLB is in the scene; a chunk without a GLB needs no download', async () => {
  const m: WorldManifestV3 = {
    version: 3, origin: { e: 0, n: 0 }, chunkSize: 200, chunks: [entry(0, 0, false), entry(5, 0)], spawn: { x: 100, y: 0, z: 100, heading: 0 }, spawnBike: null,
    boundary: [], models: [], bikeModels: [], rackModels: [], carModels: [], characterModels: [], datum: 0, farGroundY: 0,
    mapTiles: { size: 1000, tiles: [], overview: { file: 'map_overview.json', bytes: 1 } }, attribution: '',
  };
  const urls: string[] = [];
  vi.stubGlobal('fetch', (url: string) => {
    urls.push(url);
    return new Promise(() => {});
  });
  const files: WorldIndex['files'] = { 'chunk_5_0.glb': { hash: '1'.repeat(32), bytes: 1 } };
  const tiles = new DrawTiles(new ChunkDirectory(m.chunks));
  const lamps = { ...empty(), lamps: [{ x: 50, y: 3, z: 50 }] };
  tiles.attach({ load: async (key) => (key === '0_0' ? lamps : new Promise(() => {})) });
  const loader = new WorldLoader(new Scene(), new WorldFiles({ version: 1, files }, null));
  await loader.init(() => {}, undefined, undefined, Promise.resolve(m), tiles);
  await new Promise((r) => setTimeout(r, 0));
  expect([...loader.loadedKeys()]).toEqual(['0_0']);
  expect(tiles.drawn.get('0_0')).toEqual(lamps);
  expect(urls).toEqual([]); // (no GLB for 0_0)
  loader.update({ x: 1100, z: 100 }); // 1 km east: 0_0 unloads, 5_0 loads
  expect(tiles.drawn.size).toBe(0);
  expect(urls).toEqual(['/world/chunk_5_0.glb']);
});

test('a strip world booted around the spawn: the drawn objects come from the decoded tiles; walls and glow exist only near the player', async () => {
  const w = tileFiles();
  const fetchFile = async (name: string) => new Response(w.files.get(name)!.slice(0));
  const tiles = new DrawTiles(new ChunkDirectory(w.manifest.chunks));
  const { sim, source, dir } = await loadTiledSim(fetchFile, undefined, tiles.tap(decodeHere));
  await sim.tiled!.settled();
  tiles.attach(new ClientObjectSource(fileReader(fetchFile), dir), (key) => source.pending(key));
  // lamp 0 (60, 30) of chunk 0_0: from the sim's own download, no second request
  expect((await tiles.load('0_0')).lamps).toEqual([{ x: 60, y: 0, z: 30 }]);
  // lamp 1 at x = 1400 (7_0, not simulated): its objects file, fetched for drawing
  expect((await tiles.load('7_0')).lamps.map((l) => l.x)).toEqual([1400]);
  expect(sim.tiled!.loaded('7_0')).toBe(false);
  // the ring stands at x = −190 (simulated, 190 m from the spawn) and x = 1590 (not): walls there only
  const pw = sim.pw, R = pw.rapier;
  pw.step();
  const wall = (x: number, dir: number) => pw.world.castRay(new R.Ray({ x, y: 1, z: 0 }, { x: dir, y: 0, z: 0 }), 20, true, undefined, undefined, undefined, undefined, (c) => !pw.terrain?.isField(c.handle));
  expect(wall(-180, -1)).not.toBeNull();
  expect(wall(1580, 1)).toBeNull();
  const glow = new BoundaryGlow(new Scene(), w.manifest.boundary, groundOf(sim));
  glow.update(0.016, -150, 0, 0);
  expect(glow.stats().pieces).toBe(3); // the piece along x = −190 and the long ones along z = ±90 (90 m away)
  glow.update(0.016, 700, 0, 0); // 90 m from the long pieces only
  expect(glow.stats().pieces).toBe(2);
});

test('booted as boot.ts wires it: a draw-only chunk fetches its objects file, never its sim tile; once simulated, its sim tile is fetched once', async () => {
  const w = tileFiles();
  const asked: string[] = [];
  const fetchFile = async (name: string) => { asked.push(name); return new Response(w.files.get(name)!.slice(0)); };
  const tiles = new DrawTiles(new ChunkDirectory(w.manifest.chunks));
  const { sim, source, dir } = await loadTiledSim(fetchFile, undefined, tiles.tap(decodeHere));
  await sim.tiled!.settled();
  tiles.attach(new ClientObjectSource(fileReader(fetchFile), dir), (key) => source.pending(key));
  const simTiles = () => asked.filter((f) => f.startsWith('sim_'));
  const before = simTiles();
  expect(before).not.toContain('sim_7_0.bin');
  // the simulated chunk 0_0: its objects from the simulation's tile, no objects file
  expect((await tiles.load('0_0')).lamps).toEqual([{ x: 60, y: 0, z: 30 }]);
  // 7_0, drawn ahead of the simulation: its objects file only (lamp 1; car 2 is not drawn from it)
  const drawn = await tiles.load('7_0');
  expect([drawn.lamps.map((l) => l.x), drawn.parked]).toEqual([[1400], []]);
  expect(asked.filter((f) => f.startsWith('obj_'))).toEqual(['obj_7_0.bin']);
  expect(simTiles()).toEqual(before);
  expect(sim.tiled!.loaded('7_0')).toBe(false);
  // the simulation gets there: the sim tile, once; its objects (with car 2) replace the drawn ones in the cache
  await sim.tiled!.ensure([{ x: 1400, z: 0 }], 1000);
  expect(sim.tiled!.loaded('7_0')).toBe(true);
  expect(asked.filter((f) => f === 'sim_7_0.bin')).toEqual(['sim_7_0.bin']);
  expect((await tiles.load('7_0')).parked).toHaveLength(1);
  expect(asked.filter((f) => f.startsWith('obj_'))).toEqual(['obj_7_0.bin']);
});

/** A loader over chunks 0_0 (objects only, its tile answered by the test) and 5_0 (GLB, never answered), booted at 0_0. */
async function pendingLoader() {
  const m: WorldManifestV3 = {
    version: 3, origin: { e: 0, n: 0 }, chunkSize: 200, chunks: [entry(0, 0, false), entry(5, 0)], spawn: { x: 100, y: 0, z: 100, heading: 0 }, spawnBike: null,
    boundary: [], models: [], bikeModels: [], rackModels: [], carModels: [], characterModels: [], datum: 0, farGroundY: 0,
    mapTiles: { size: 1000, tiles: [], overview: { file: 'map_overview.json', bytes: 1 } }, attribution: '',
  };
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  const tiles = new DrawTiles(new ChunkDirectory(m.chunks));
  const answers: ((o: TileObjects) => void)[] = [];
  tiles.attach({ load: (key) => (key === '0_0' ? new Promise<TileObjects>((r) => answers.push(r)) : new Promise(() => {})) });
  const loader = new WorldLoader(new Scene(), new WorldFiles({ version: 1, files: { 'chunk_5_0.glb': { hash: '1'.repeat(32), bytes: 1 } } }, null));
  await loader.init(() => {}, undefined, undefined, Promise.resolve(m), tiles);
  expect([...loader.loadedKeys()]).toEqual(['0_0']);
  const lamps = { ...empty(), lamps: [{ x: 50, y: 3, z: 50 }] };
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return { loader, tiles, answer: () => answers.forEach((r) => r(lamps)), asked: () => answers.length, lamps, settle };
}

test('objects that arrive after their chunk was unloaded are not drawn', async () => {
  const { loader, tiles, answer, settle } = await pendingLoader();
  loader.update({ x: 1100, z: 100 }, 1e6); // 0_0 unloads while its tile is still on its way
  expect(loader.loadedKeys().has('0_0')).toBe(false);
  answer();
  await settle();
  expect(tiles.drawn.has('0_0')).toBe(false);
  expect(tiles.revision).toBe(0);
});

test('a chunk unloaded and loaded again while its first objects are pending is drawn once, with them, when they come', async () => {
  const { loader, tiles, answer, asked, lamps, settle } = await pendingLoader();
  loader.update({ x: 1100, z: 100 }, 1e6);
  loader.update({ x: 100, z: 100 }, 2e6); // back: 0_0 loads again; its objects are the same request
  expect(loader.loadedKeys().has('0_0')).toBe(true);
  expect(asked()).toBe(1);
  answer();
  await settle();
  expect(tiles.drawn.get('0_0')).toEqual(lamps);
  expect(tiles.revision).toBe(1);
});
