import { describe, expect, it, vi } from 'vitest';
import type { MapData, MapRoad } from '@nn/shared';
import { mapTiles } from '../../../../packages/pipeline/src/tiles/maptiles';
import { itemTiles, MAP_DETAIL_SCALE, MAP_DROP_M, MAP_ROAD_MARGIN_M, MAP_WANT_M, MapTiles, mapRequest } from './tiles';
import { StreetTracker } from './street';
import type { MapView } from './view';

const SIZE = 1000;
const data = (over: Partial<MapData>): MapData => ({
  version: 1, bounds: { minX: -3000, minZ: -3000, maxX: 3000, maxZ: 3000 }, boundary: [], roads: [], buildings: [], greens: [], water: [],
  squares: [], tram: [], tramStops: [], ...over,
});
const road = (name: string, pts: number[], kind = 'residential'): MapRoad => ({ kind, name, width: 6, pts });

/** Cuts `world` into tiles as the pipeline does (packages/pipeline/src/tiles/maptiles.ts: bounding box vs half-open square). */
function cut(world: MapData): Map<string, MapData> {
  const out = new Map<string, MapData>();
  const add = (kind: 'roads' | 'buildings' | 'greens' | 'squares', item: never, pts: number[]) => {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (let i = 0; i < pts.length; i += 2) { x0 = Math.min(x0, pts[i]!); x1 = Math.max(x1, pts[i]!); z0 = Math.min(z0, pts[i + 1]!); z1 = Math.max(z1, pts[i + 1]!); }
    for (let kz = Math.floor(z0 / SIZE); kz <= Math.floor(z1 / SIZE); kz++) {
      for (let kx = Math.floor(x0 / SIZE); kx <= Math.floor(x1 / SIZE); kx++) {
        const key = `${kx}_${kz}`;
        const t = out.get(key) ?? data({ bounds: { minX: kx * SIZE, minZ: kz * SIZE, maxX: (kx + 1) * SIZE, maxZ: (kz + 1) * SIZE } });
        out.set(key, t);
        (t[kind] as unknown[]).push(JSON.parse(JSON.stringify(item))); // each tile its own copy, as after JSON.parse
      }
    }
  };
  for (const r of world.roads) add('roads', r as never, r.pts);
  for (const b of world.buildings) add('buildings', b as never, b);
  for (const g of world.greens) add('greens', g as never, g);
  for (const s of world.squares) add('squares', s as never, s.pts);
  return out;
}

/** A store over `world` (overview = its primary roads, greens, tram, stops, water, boundary); reads are recorded and answered on demand. */
function setup(world: MapData) {
  const tiles = cut(world);
  const overview = data({
    bounds: world.bounds, boundary: world.boundary, water: world.water, tram: world.tram, tramStops: world.tramStops,
    roads: world.roads.filter((r) => r.kind === 'primary').map((r) => JSON.parse(JSON.stringify(r)) as MapRoad),
    greens: JSON.parse(JSON.stringify(world.greens)) as number[][],
  });
  const reads: string[] = [];
  const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
  let now = 0;
  const store = new MapTiles(overview, { size: SIZE, tiles: [...tiles.keys()].map((key) => ({ key, file: `map_${key}.json` })) }, (file) => {
    reads.push(file);
    return new Promise((resolve, reject) => pending.set(file, { resolve, reject }));
  }, { now: () => now });
  const answer = async (...keys: string[]) => {
    for (const key of keys) {
      const file = `map_${key}.json`;
      pending.get(file)!.resolve(JSON.parse(JSON.stringify(tiles.get(key)!)));
      pending.delete(file);
    }
    await vi.waitFor(() => expect(store.pending).toBe(0));
  };
  const fail = async (key: string) => {
    pending.get(`map_${key}.json`)!.reject(new Error('offline'));
    pending.delete(`map_${key}.json`);
    await vi.waitFor(() => expect(store.pending).toBe(0));
  };
  return { store, reads, answer, fail, setNow: (t: number) => { now = t; } };
}

const names = (roads: readonly MapRoad[]) => roads.map((r) => r.name).sort();
const files = (keys: string[]) => keys.map((k) => `map_${k}.json`).sort();

describe('MapTiles', () => {
  it('around the player: requests only the tiles within MAP_WANT_M, and the minimap and street name draw from them', async () => {
    const world = data({
      roads: [road('Nah', [400, 500, 600, 500]), road('Fern', [2500, 2500, 2600, 2500]), road('Haupt', [-900, 400, 900, 400], 'primary')],
      buildings: [[450, 450, 460, 450, 460, 460]],
    });
    const { store, reads, answer } = setup(world);
    store.follow(500, 500);
    // the square ±MAP_WANT_M around (500, 500) lies in tile 0_0 only (Haupt also in -1_0: not asked)
    expect(MAP_WANT_M).toBeLessThan(500);
    expect(reads).toEqual(['map_0_0.json']);
    await answer('0_0');
    const q = store.query(500 - 125, 500 - 125, 500 + 125, 500 + 125, true);
    expect(names(q.roads)).toEqual(['Haupt', 'Nah']);
    expect(q.buildings).toHaveLength(1);
    expect(new StreetTracker(store).update(500, 503)).toBe('Nah');
  });

  it('an item that lies in several tiles is drawn once (also with its overview copy)', async () => {
    const world = data({
      roads: [road('Quer', [500, 500, 1500, 1500]), road('Haupt', [-500, 900, 1800, 900], 'primary')],
      greens: [[900, 900, 1100, 900, 1100, 1100, 900, 1100]],
    });
    const { store, answer } = setup(world);
    store.request(0, 0, 1999, 1999);
    await answer('0_0', '1_0', '0_1', '1_1', '-1_0');
    const q = store.query(0, 0, 1999, 1999, true);
    expect(names(q.roads)).toEqual(['Haupt', 'Quer']);
    expect(q.greens).toHaveLength(1);
    // only some of the tiles that hold it are loaded or asked: still once
    expect(names(store.query(1200, 1200, 1300, 1300, true).roads)).toEqual(['Quer']);
    expect(store.query(950, 950, 1050, 1050, true).greens).toHaveLength(1);
  });

  it('a tile still loading shows the overview underneath; once loaded, its own items (main roads not twice)', async () => {
    const world = data({
      roads: [road('Haupt', [100, 100, 900, 100], 'primary'), road('Neben', [100, 200, 900, 200])], greens: [[900, 900, 1100, 900, 1100, 1100]],
      buildings: [[450, 450, 460, 450, 460, 460]],
    });
    const { store, answer } = setup(world);
    store.follow(500, 150);
    let q = store.query(0, 0, 999, 999, true);
    expect([names(q.roads), q.greens.length, q.buildings.length]).toEqual([['Haupt'], 1, 0]);
    await answer('0_0');
    q = store.query(0, 0, 999, 999, true);
    expect([names(q.roads), q.greens.length, q.buildings.length]).toEqual([['Haupt', 'Neben'], 1, 1]);
    // zoomed out: the overview alone
    q = store.query(0, 0, 999, 999, false);
    expect([names(q.roads), q.greens.length, q.buildings.length]).toEqual([['Haupt'], 1, 0]);
  });

  it('zoomed out the big map draws the overview only and requests nothing; zoomed in it requests the tiles its rectangle touches', async () => {
    const world = data({ roads: [road('Neben', [100, 200, 900, 200]), road('Haupt', [100, 100, 900, 100], 'primary')] });
    const { store, reads, answer } = setup(world);
    const view = (scale: number, cx: number, cz: number): MapView => ({ cx, cz, scale, rot: 0, w: 1200, h: 800, });
    const far = mapRequest(view(MAP_DETAIL_SCALE * 0.8, 0, 0));
    expect(far.detail).toBe(false);
    if (far.detail) store.request(...far.box);
    expect(reads).toEqual([]);
    await answer();
    store.follow(500, 150);
    await answer('0_0');
    expect(names(store.query(...far.box, far.detail).roads)).toEqual(['Haupt']);

    // scale 1, north up: 1200 × 800 m around (1100, 1100) → x 500..1700, z 700..1500: four tiles
    const near = mapRequest(view(1, 1100, 1100));
    expect(near.detail).toBe(true);
    expect(near.box).toEqual([500, 700, 1700, 1500]);
    reads.length = 0;
    const worldAll = data({ roads: [...world.roads, ...['0_1', '1_0', '1_1', '2_1', '0_2'].map((k) => {
      const [kx, kz] = k.split('_').map(Number) as [number, number];
      return road(k, [kx * SIZE + 10, kz * SIZE + 10, kx * SIZE + 20, kz * SIZE + 10]);
    })] });
    const s2 = setup(worldAll);
    s2.store.request(...near.box);
    expect(s2.reads.sort()).toEqual(files(['0_0', '0_1', '1_0', '1_1']));
    // a rectangle ending within the road margin of a tile edge also asks the tile beyond
    s2.reads.length = 0;
    s2.store.request(1100, 1100, 2000 - MAP_ROAD_MARGIN_M - 1, 1400);
    expect(s2.reads).toEqual([]);
    s2.store.request(1100, 1100, 2000 - MAP_ROAD_MARGIN_M / 2, 1400);
    expect(s2.reads).toEqual(['map_2_1.json']);
  });

  it('a failed tile keeps the overview and is retried with the backoff (5 s, 15 s)', async () => {
    const world = data({ roads: [road('Haupt', [100, 100, 900, 100], 'primary'), road('Neben', [100, 200, 900, 200])] });
    const { store, reads, answer, fail, setNow } = setup(world);
    store.follow(500, 150);
    await fail('0_0');
    expect(names(store.query(0, 0, 999, 999, true).roads)).toEqual(['Haupt']);
    setNow(4_000);
    store.follow(500, 150);
    expect(reads).toEqual(['map_0_0.json']);
    setNow(5_000);
    store.follow(500, 150);
    expect(reads).toEqual(['map_0_0.json', 'map_0_0.json']);
    await fail('0_0');
    setNow(5_000 + 14_000);
    store.follow(500, 150);
    expect(reads).toHaveLength(2);
    setNow(5_000 + 15_000);
    store.follow(500, 150);
    await answer('0_0');
    expect(names(store.query(0, 0, 999, 999, true).roads)).toEqual(['Haupt', 'Neben']);
  });

  it('keeps the big map\'s tiles while it is open; once closed, tiles farther than MAP_DROP_M are dropped', async () => {
    const world = data({ roads: [road('A', [100, 100, 200, 100]), road('B', [2100, 2100, 2200, 2100])] });
    const { store, answer } = setup(world);
    store.follow(150, 100);
    await answer('0_0');
    store.hold(true);
    store.request(2000, 2000, 2500, 2500);
    await answer('2_2');
    store.follow(150, 100);
    expect(store.keys().sort()).toEqual(['0_0', '2_2']);
    store.hold(false);
    expect(Math.hypot(2000 - 150, 2000 - 100)).toBeGreaterThan(MAP_DROP_M);
    const rev = store.revision;
    store.follow(150, 100);
    expect(store.keys()).toEqual(['0_0']);
    expect(store.revision).toBeGreaterThan(rev);
  });
});

describe('tiles an item lies in: the client\'s rule is the pipeline\'s (mapTiles)', () => {
  it('for items on tile lines (x = ±1000, z = 0), across them and at negative coordinates', () => {
    const world = data({
      roads: [
        road('on x = 1000', [1000, 100, 1000, 400]),
        road('on x = −1000', [-1000, -400, -1000, -100]),
        road('on z = 0', [-300, 0, 300, 0]),
        road('ends on x = 1000', [600, 50, 1000, 50]),
        road('starts on x = −1000', [-1000, 50, -1400, 50]),
        road('across the corner', [-50, -50, 50, 50]),
        road('negative', [-2500, -2500, -2100, -1900]),
        road('a point on the corner', [1000, 0, 1000, 0]),
      ],
      buildings: [[-1000, -1000, -990, -1000, -990, -990], [999.5, 0, 1000.5, 0, 1000, 1]],
      greens: [[-0.001, -0.001, 0, 0, 0.001, -0.001]],
      squares: [{ name: 'Platz', pts: [-1, 999, 1, 999, 1, 1001] }],
    });
    const piped = mapTiles(world);
    const holders = <T>(pick: (d: MapData) => readonly T[], same: (a: T) => boolean) =>
      [...piped].filter(([, d]) => pick(d).some(same)).map(([k]) => k).sort();
    const keysOf = (r: readonly number[]) => {
      const out: string[] = [];
      for (let kz = r[1]!; kz <= r[3]!; kz++) for (let kx = r[0]!; kx <= r[2]!; kx++) out.push(`${kx}_${kz}`);
      return out.sort();
    };
    for (const r of world.roads) expect(keysOf(itemTiles(r.pts, SIZE)), r.name).toEqual(holders((d) => d.roads, (x) => x.name === r.name));
    world.buildings.forEach((b, i) => expect(keysOf(itemTiles(b, SIZE)), `building ${i}`).toEqual(holders((d) => d.buildings, (x) => x[0] === b[0] && x[1] === b[1])));
    expect(keysOf(itemTiles(world.greens[0]!, SIZE))).toEqual(holders((d) => d.greens, () => true));
    expect(keysOf(itemTiles(world.squares[0]!.pts, SIZE))).toEqual(holders((d) => d.squares, () => true));
  });

  it('every item once when all its tiles are loaded (no duplicates, none missing)', async () => {
    const world = data({
      roads: [road('on x = 1000', [1000, 100, 1000, 400]), road('on z = 0', [-300, 0, 300, 0]), road('negative', [-1500, -10, -500, -10])],
    });
    const { store, reads, answer } = setup(world);
    store.request(-2000, -2000, 2000, 2000);
    expect(reads.length).toBe(mapTiles(world).size);
    await answer(...reads.map((f) => f.slice('map_'.length, -'.json'.length)));
    const names = store.query(-2000, -2000, 2000, 2000, true).roads.map((r) => r.name).sort();
    expect(names).toEqual(['negative', 'on x = 1000', 'on z = 0']);
  });
});
