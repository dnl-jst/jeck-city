import { describe, expect, test } from 'vitest';
import type { WorldManifestV3 } from '../assets/manifest';
import { heightAt, type TerrainGrid } from '../assets/terrain';
import { synthTerrain, tilesOf } from '../physics/seam.test-util';
import { createPhysicsWorld, type PhysicsWorld } from '../physics/world';
import type { ChunkEntry } from './directory';
import { chunkPieces, prepareCollision } from './prepare';
import { syntheticMesh } from './prepare.test-util';
import type { TileObjects } from './objtile';
import { simTileFile, type SimTile } from './simtile';
import { ChunkUnavailable, memorySource, type TileSource } from './source';
import { TiledWorld } from './tiled-world';

const NONE: TileObjects = { lamps: [], trees: [], parked: [], bikes: [], racks: [], shops: [], tramStops: [] };

/**
 * The synthetic terrain (x −400..400, z −200..400) cut into its 12 tiles, with the synthetic city mesh's pieces, plus
 * chunk 3_3 beyond the terrain (0 × 0, one lamp). Boundary: a ring around x ±390, z −190..390 with terrain heights.
 */
function synthWorld(): { manifest: WorldManifestV3; tiles: SimTile[]; t: TerrainGrid } {
  const t = synthTerrain();
  const m = syntheticMesh();
  const prep = prepareCollision(m.vertices, m.indices);
  const tiles: SimTile[] = tilesOf(t).map(({ ix, iz, terrain }) => {
    const c = chunkPieces(prep, ix, iz);
    return { ix, iz, terrain, pieces: c.pieces, vertices: c.vertices, objects: NONE };
  });
  tiles.push({ ix: 3, iz: 3, terrain: { x0: 600, z0: 600, cols: 0, rows: 0, datum: 0, heights: new Float32Array(0) }, pieces: [], vertices: new Float32Array(0), objects: { ...NONE, lamps: [{ x: 650, y: 3, z: 650 }] } });
  const chunks: ChunkEntry[] = tiles.map((x) => ({
    key: `${x.ix}_${x.iz}`, ix: x.ix, iz: x.iz, glb: null, sim: { file: simTileFile(x.ix, x.iz), bytes: 0 }, obj: null, cars: 0, bikes: 0, lamps: x.objects.lamps.length,
  })).sort((a, b) => a.iz - b.iz || a.ix - b.ix);
  const ring: [number, number][] = [[-390, -190], [390, -190], [390, 390], [-390, 390]];
  const manifest: WorldManifestV3 = {
    version: 3, origin: { e: 0, n: 0 }, chunkSize: 200, chunks, spawn: { x: 0, y: 0, z: 0, heading: 0 }, spawnBike: null,
    boundary: ring.map(([x, z]) => [x, heightAt(t, x, z), z]), carModels: [], models: [], bikeModels: [], rackModels: [], characterModels: [],
    datum: 0, farGroundY: 0, mapTiles: { size: 1000, tiles: [], overview: { file: 'map_overview.json', bytes: 0 } }, attribution: '',
  };
  return { manifest, tiles, t };
}

const colliders = (pw: PhysicsWorld): number => {
  let n = 0;
  pw.world.forEachCollider(() => n++);
  return n;
};

async function world(source?: (tiles: SimTile[]) => TileSource): Promise<{ pw: PhysicsWorld; tw: TiledWorld; tiles: SimTile[]; t: TerrainGrid; events: string[] }> {
  const { manifest, tiles, t } = synthWorld();
  const pw = await createPhysicsWorld();
  const tw = TiledWorld.create(pw, manifest, source ? source(tiles) : memorySource(tiles));
  const events: string[] = [];
  tw.onChunk = (key, added, tile) => {
    events.push(`${added ? 'add' : 'del'} ${key}`);
    if (added) expect(tile && `${tile.ix}_${tile.iz}`).toBe(key);
  };
  return { pw, tw, tiles, t, events };
}

/** First surface below (x, 50, z) (any collider), or null. */
function rayDown(pw: PhysicsWorld, x: number, z: number): number | null {
  const R = pw.rapier;
  const hit = pw.world.castRay(new R.Ray({ x, y: 50, z }, { x: 0, y: -1, z: 0 }), 100, true);
  return hit ? 50 - hit.timeOfImpact : null;
}

describe('TiledWorld', () => {
  test('addChunk builds the field and one trimesh per piece; removeChunk takes them out again', async () => {
    const { pw, tw, tiles, events } = await world();
    const start = colliders(pw);
    const tile = tiles.find((x) => x.ix === 0 && x.iz === 0)!;
    expect(tile.pieces.length).toBeGreaterThan(1);
    tw.addChunk(tile);
    expect(tw.loaded('0_0')).toBe(true);
    expect(tw.loadedAt(10, 10)).toBe(true);
    expect(tw.loadedAt(-10, 10)).toBe(false);
    expect(tw.fields.has(0, 0)).toBe(true);
    const walls = colliders(pw) - start - 1 - tile.pieces.length;
    expect(walls).toBe(0); // the boundary does not cross chunk 0_0
    pw.step();
    // the city mesh lies at y = 0 over the terrain: a ray finds the higher of the two
    expect(rayDown(pw, 50.3, 50.7)).toBeCloseTo(Math.max(0, tw.fields.heightAt(50.3, 50.7)), 4);
    tw.removeChunk('0_0');
    pw.step();
    expect(colliders(pw)).toBe(start);
    expect(tw.loaded('0_0')).toBe(false);
    expect(rayDown(pw, 50.3, 50.7)).toBeNull();
    expect(() => tw.addChunk({ ...tile })).not.toThrow();
    expect(() => tw.addChunk({ ...tile })).toThrow(/0_0/);
    // a tile that does not match the directory is refused before anything is built
    const n = colliders(pw);
    expect(() => tw.addChunk({ ...tiles.find((x) => x.ix === 1 && x.iz === 0)!, objects: { ...NONE, lamps: [{ x: 210, y: 0, z: 10 }] } })).toThrow(/1_0.*0\/0\/1/);
    expect(() => tw.addChunk({ ...tile, ix: 9 })).toThrow(/9_0.*directory/);
    expect(colliders(pw)).toBe(n);
    expect(tw.loaded('1_0')).toBe(false);
    expect(events).toEqual(['add 0_0', 'del 0_0', 'add 0_0']);
    pw.world.free();
  });

  test('boundary walls stand along the ring in loaded chunks: from 1 m below the lowest terrain to far above the highest', async () => {
    const { pw, tw, tiles, t } = await world();
    for (const tile of tiles) tw.addChunk(tile);
    pw.step();
    const R = pw.rapier;
    // a ray across the wall at x = 390, at several heights relative to the ground there
    for (const z of [-150, 0, 199.9, 200, 250, 380]) {
      const g = heightAt(t, 390, z);
      for (const dy of [-0.8, 0.5, 30, 300]) {
        const hit = pw.world.castRay(new R.Ray({ x: 380, y: g + dy, z }, { x: 1, y: 0, z: 0 }), 20, true, undefined, undefined, undefined, undefined, (c) => !pw.terrain!.isField(c.handle));
        expect(hit, `z ${z} dy ${dy}`).not.toBeNull();
        expect(380 + hit!.timeOfImpact).toBeCloseTo(390 - 0.2, 2);
      }
    }
    // walls go with their chunk
    tw.removeChunk('1_0');
    pw.step();
    const hit = pw.world.castRay(new R.Ray({ x: 380, y: heightAt(t, 390, 100) + 1, z: 100 }, { x: 1, y: 0, z: 0 }), 20, true);
    expect(hit).toBeNull();
    pw.world.free();
  });

  test('ensure: every chunk within 160 m is loaded when it resolves; up to 260 m as the budget allows, nearest first; beyond 400 m dropped', async () => {
    const { pw, tw, events } = await world();
    const p = { x: 100, z: 100 };
    await tw.ensure([p], 0);
    // (rect distance from (100, 100): 0_0 0, ±1 neighbours 100 m, diagonals 141 m)
    for (const k of ['0_0', '-1_0', '1_0', '0_1', '0_-1', '1_1', '-1_1', '1_-1', '-1_-1']) expect(tw.loaded(k), k).toBe(true);
    expect(tw.loaded('-2_0')).toBe(false); // 300 m
    expect(tw.ready([p])).toBe(true);
    // nothing within 260 m beyond: ask from the edge of the loaded block
    const q = { x: 100, z: 380 };
    expect(tw.ready([q])).toBe(true);
    await tw.ensure([q], 0);
    events.length = 0;
    const far = { x: -300, z: 100 }; // needs −2_0 (and its neighbours), wants nothing new beyond the terrain
    expect(tw.ready([far])).toBe(false);
    await tw.ensure([far], 0);
    expect(tw.ready([far])).toBe(true);
    expect(tw.loaded('-2_0')).toBe(true);
    // 1_* are 500 m from far: dropped
    expect(tw.loaded('1_0')).toBe(false);
    expect(events.filter((e) => e.startsWith('del')).sort()).toEqual(['del 1_-1', 'del 1_0', 'del 1_1']);
    pw.world.free();
  });

  test('a slow need tile delays only the calls that need it: a later call requests and adds its own chunks at once', async () => {
    const asked: string[] = [];
    let answer: (() => void) | null = null;
    const { pw, tw } = await world((tiles) => {
      const ok = memorySource(tiles);
      return {
        load: (k) => {
          asked.push(k);
          // 0_0 answers only when the test lets it
          return k === '0_0' ? new Promise((r) => { answer = () => r(ok.load(k)); }) : ok.load(k);
        },
      };
    });
    let first = false;
    const slow = tw.ensure([{ x: 100, z: 100 }], 0).then(() => { first = true; });
    await new Promise((r) => setTimeout(r, 0));
    expect(asked).toContain('0_0');
    expect(first).toBe(false);
    // the player went on to x = −300: 0_0 is 300 m away (not needed), −2_* are needed; nothing waits on 0_0
    const p = { x: -300, z: 100 };
    await tw.ensure([p], 0);
    expect(asked).toContain('-2_0');
    expect(tw.ready([p])).toBe(true);
    expect(tw.loaded('0_0')).toBe(false);
    // 0_0 answers late: the first call resolves (no longer needed), and 0_0 is not added (the newest plan does not need it)
    answer!();
    await slow;
    expect(first).toBe(true);
    expect(tw.loaded('0_0')).toBe(false);
    pw.world.free();
  });

  test('ensure: want chunks are fetched in the background and added nearest first within the budget', async () => {
    const { pw, tw, events } = await world();
    const p = { x: -300, z: 100 }; // need: −2_* (≤ 141 m) and −1_* (100 m); want: none on the terrain; 0_* are 300 m
    await tw.ensure([p], 0);
    events.length = 0;
    const q = { x: -230, z: 100 }; // 0_* now 230 m (want), −2_* still need
    await tw.ensure([q], 0);
    expect(events).toEqual([]); // budget 0: nothing beyond need
    await tw.settled();
    await tw.ensure([q], Infinity);
    expect(events).toEqual(['add 0_0', 'add 0_-1', 'add 0_1']); // 230 m, then the two at 251 m
    pw.world.free();
  });

  test('a tile that fails to load rejects naming the chunk; the world keeps every other chunk complete', async () => {
    const { pw, tw } = await world((tiles) => {
      const ok = memorySource(tiles);
      return { load: (k) => (k === '0_1' ? Promise.reject(new Error('disk on fire')) : ok.load(k)) };
    });
    const start = colliders(pw);
    await expect(tw.ensure([{ x: 100, z: 100 }], 0)).rejects.toThrow(/0_1.*disk on fire/);
    expect(tw.loaded('0_1')).toBe(false);
    expect(tw.loaded('0_0')).toBe(true);
    expect(tw.fields.has(0, 1)).toBe(false);
    // removing every loaded chunk leaves nothing behind
    await tw.ensure([{ x: 50_000, z: 50_000 }], 0); // (far from every chunk)
    expect(colliders(pw)).toBe(start);
    pw.world.free();
  });

  test('a tile that does not match the directory rejects ensure naming the chunk; the other need chunks are added', async () => {
    const { pw, tw } = await world((tiles) => {
      const ok = memorySource(tiles);
      // chunk 0_1's tile holds a lamp the directory does not count
      return { load: async (k) => (k === '0_1' ? { ...(await ok.load(k)), objects: { ...NONE, lamps: [{ x: 10, y: 0, z: 210 }] } } : ok.load(k)) };
    });
    const start = colliders(pw);
    await expect(tw.ensure([{ x: 100, z: 100 }], 0)).rejects.toThrow(/0_1/);
    expect(tw.loaded('0_1')).toBe(false);
    expect(tw.fields.has(0, 1)).toBe(false);
    // every need chunk after it in the list is there too
    for (const k of ['0_0', '-1_0', '1_0', '0_-1', '1_1', '-1_1', '1_-1', '-1_-1']) expect(tw.loaded(k), k).toBe(true);
    await tw.ensure([{ x: 50_000, z: 50_000 }], 0); // (far from every chunk)
    expect(colliders(pw)).toBe(start);
    pw.world.free();
  });

  test('a tile that fails inside the build (after its field and a collider exist) leaves nothing of the chunk behind', async () => {
    const { pw, tw, tiles, events } = await world();
    const start = colliders(pw);
    const tile = tiles.find((x) => x.ix === 0 && x.iz === 0)!;
    const bad = { x0: 0, z0: 0, size: 100, get idx(): Uint32Array { throw new Error('piece on fire'); } };
    expect(() => tw.addChunk({ ...tile, pieces: [tile.pieces[0]!, bad] })).toThrow(/0_0.*piece on fire/);
    expect(colliders(pw)).toBe(start);
    expect([tw.loaded('0_0'), tw.fields.has(0, 0)]).toEqual([false, false]);
    expect(events).toEqual([]);
    tw.addChunk(tile); // (and it can be built afterwards)
    expect(tw.loaded('0_0')).toBe(true);
    // a field that was there before the failing call (added by someone else) stays
    tw.fields.add(1, 0, tiles.find((x) => x.ix === 1 && x.iz === 0)!.terrain);
    expect(() => tw.addChunk(tiles.find((x) => x.ix === 1 && x.iz === 0)!)).toThrow(/1_0.*already loaded/);
    expect(tw.fields.has(1, 0)).toBe(true);
    pw.world.free();
  });

  test('a listener that throws while taking a chunk (onChunk: a pool) is rolled back with it: nothing of the chunk stays; the error carries its key', async () => {
    const { pw, tw, tiles } = await world();
    const start = colliders(pw), calls: string[] = [];
    tw.onChunk = (key, added) => {
      calls.push(`${added ? 'add' : 'del'} ${key}`);
      if (added && key === '0_0') throw new Error('pool on fire');
    };
    const tile = tiles.find((x) => x.ix === 0 && x.iz === 0)!;
    let err: unknown = null;
    try {
      tw.addChunk(tile);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ChunkUnavailable);
    expect((err as ChunkUnavailable).key).toBe('0_0');
    expect(String(err)).toMatch(/0_0.*pool on fire/);
    expect(calls).toEqual(['add 0_0', 'del 0_0']); // (the listener takes back what it took)
    expect([tw.loaded('0_0'), tw.fields.has(0, 0), colliders(pw)]).toEqual([false, false, start]);
    // through ensure: rejected with the key, and the source hears the tile was unusable
    pw.world.free();
    const unusable: string[] = [];
    const two = await world((ts) => {
      const ok = memorySource(ts);
      return { load: (k) => ok.load(k), unusable: (k) => { unusable.push(k); } };
    });
    two.tw.onChunk = (key, added) => {
      if (added && key === '0_0') throw new Error('pool on fire');
    };
    const e2 = await two.tw.ensure([{ x: 100, z: 100 }], 0).catch((e: unknown) => e);
    expect(e2).toBeInstanceOf(ChunkUnavailable);
    expect((e2 as ChunkUnavailable).key).toBe('0_0');
    expect(unusable).toEqual(['0_0']);
    expect([two.tw.loaded('0_0'), two.tw.loaded('0_1')]).toEqual([false, true]);
    two.pw.world.free();
  });

  test('ensure rejects with the need chunk\'s error, not with that of a want chunk that failed too', async () => {
    const { pw, tw } = await world((tiles) => {
      const ok = memorySource(tiles);
      // (−2_0 is wanted from (−100, 100): 100 m beyond its edge… 0_1 is needed)
      return { load: (k) => (k === '-2_0' ? Promise.reject(new Error('want broke')) : k === '0_1' ? Promise.reject(new Error('need broke')) : ok.load(k)) };
    });
    await expect(tw.ensure([{ x: 0, z: 100 }], Infinity)).rejects.toThrow(/0_1.*need broke/);
    await tw.settled();
    await expect(tw.ensure([{ x: 0, z: 100 }], Infinity)).rejects.toThrow(/0_1.*need broke/);
    pw.world.free();
  });

  test('ensure does not reject for a need tile that failed after a newer call stopped needing it', async () => {
    let fail: (() => void) | null = null;
    const { pw, tw } = await world((tiles) => {
      const ok = memorySource(tiles);
      return { load: (k) => (k === '0_0' ? new Promise((_, reject) => { fail = () => reject(new Error('late failure')); }) : ok.load(k)) };
    });
    const slow = tw.ensure([{ x: 100, z: 100 }], 0);
    await new Promise((r) => setTimeout(r, 0));
    await tw.ensure([{ x: -300, z: 100 }], 0); // (0_0 is 300 m away now: not needed)
    fail!();
    await expect(slow).resolves.toBeUndefined();
    pw.world.free();
  });

  test('loadAll loads every chunk of the directory, also one beyond the terrain (0 × 0 grid)', async () => {
    const { pw, tw, tiles } = await world();
    await tw.loadAll();
    for (const tile of tiles) expect(tw.loaded(`${tile.ix}_${tile.iz}`)).toBe(true);
    expect(tw.fields.covers(650, 650)).toBe(false);
    expect(tw.loadedAt(650, 650)).toBe(true);
    pw.world.free();
  });
});

/** memorySource plus loadNow (the server's disk read inside a tick), counting both. */
function diskLike(tiles: SimTile[], hold?: Set<string>): TileSource & { async: string[]; now: string[] } {
  const ok = memorySource(tiles), byKey = new Map(tiles.map((t) => [`${t.ix}_${t.iz}`, t]));
  const src = {
    async: [] as string[], now: [] as string[],
    load: (k: string) => {
      src.async.push(k);
      // a held key never arrives by itself (a slow disk)
      return hold?.has(k) ? new Promise<SimTile>(() => {}) : ok.load(k);
    },
    loadNow: (k: string) => {
      src.now.push(k);
      const t = byKey.get(k);
      if (!t) throw new ChunkUnavailable(k, `sim tile ${k}: not in the source`);
      return t;
    },
  };
  return src;
}

/** A clock that moves 1 ms each time it is read: a paced update with budget b then does b − 1 units of work. */
function tickingClock(tw: TiledWorld): void {
  let ms = 0;
  tw.now = () => ++ms;
}

describe('TiledWorld, paced update (the server, every tick)', () => {
  const P = { x: 100, z: 100 }; // need: the 3 × 3 chunks around 0_0; want (230–260 m): none on the synthetic terrain
  const Q = { x: -300, z: 100 }; // need −2_* and −1_*; 0_* are 300 m (beyond want), 1_* 500 m (beyond drop)

  test('an urgent point\'s need chunks are there after the call, read through loadNow when their tile has not arrived', async () => {
    const src = diskLike(synthWorld().tiles);
    const { pw, tw } = await world(() => src);
    tw.update([P], 0, { urgent: [P] });
    expect(tw.ready([P])).toBe(true);
    expect(src.now.sort()).toEqual(['-1_-1', '-1_0', '-1_1', '0_-1', '0_0', '0_1', '1_-1', '1_0', '1_1']);
    expect(tw.stats).toEqual({ syncReads: 9, needBuilds: 9 });
    // a point that is not urgent (a join or teleport target): its need chunks are fetched, not read inside the call
    tw.update([P, Q], 0, { urgent: [P] });
    expect(src.now.length).toBe(9);
    expect(src.async).toEqual(expect.arrayContaining(['-2_0', '-2_1', '-2_-1']));
    expect(tw.loaded('-2_0')).toBe(false);
    pw.world.free();
  });

  test('chunks that are not urgent are built a piece at a time within the budget: invisible until complete, then whole', async () => {
    const src = diskLike(synthWorld().tiles);
    const { pw, tw, tiles, events } = await world(() => src);
    tickingClock(tw);
    const start = colliders(pw);
    tw.update([Q], 2, { urgent: [] }); // (starts the fetches)
    await tw.settled();
    const t = tiles.find((x) => x.ix === -1 && x.iz === 0)!;
    let calls = 0;
    while (!tw.ready([Q]) && calls < 1000) {
      tw.update([Q], 2, { urgent: [] }); // one unit of work per call
      calls++;
      pw.step();
      // a chunk under construction has no field and no collider that a ray or a body could meet
      if (!tw.loaded('-1_0')) expect(rayDown(pw, -150.3, 50.7)).toBeNull();
    }
    const pieces = tiles.filter((x) => x.ix <= -1).reduce((n, x) => n + x.pieces.length, 0);
    // one call per piece and one per chunk's completion (field, walls, objects)
    expect(calls).toBe(pieces + 6);
    expect(events.sort()).toEqual(['add -1_-1', 'add -1_0', 'add -1_1', 'add -2_-1', 'add -2_0', 'add -2_1']);
    expect(rayDown(pw, -150.3, 50.7)).not.toBeNull();
    expect(t.pieces.length).toBeGreaterThan(1);
    expect(tw.stats).toEqual({ syncReads: 0, needBuilds: 0 });
    // the same colliders as a whole build: the chunks dropped again leave nothing
    tw.update([{ x: 50_000, z: 50_000 }], Infinity, { urgent: [] });
    expect(colliders(pw)).toBe(start);
    pw.world.free();
  });

  test('a chunk under construction that a player now needs is finished at once; one nobody wants any more is taken out', async () => {
    const src = diskLike(synthWorld().tiles);
    const { pw, tw, events } = await world(() => src);
    tickingClock(tw);
    const start = colliders(pw);
    tw.update([Q], 2, { urgent: [] });
    await tw.settled();
    for (let i = 0; i < 3; i++) tw.update([Q], 2, { urgent: [] }); // a few pieces
    expect(tw.ready([Q])).toBe(false);
    const before = tw.keys().length;
    tw.update([Q], 0, { urgent: [Q] });
    expect(tw.ready([Q])).toBe(true);
    expect(tw.stats).toEqual({ syncReads: 0, needBuilds: 6 - before }); // (all six had arrived: nothing read inside the call)
    // started again elsewhere: a half-built chunk nobody wants goes, colliders and all
    tw.update([{ x: 50_000, z: 50_000 }], Infinity, { urgent: [] });
    expect(colliders(pw)).toBe(start);
    tw.update([Q], 2, { urgent: [] });
    await tw.settled();
    for (let i = 0; i < 3; i++) tw.update([Q], 2, { urgent: [] });
    expect(colliders(pw)).toBeGreaterThan(start);
    tw.update([{ x: 50_000, z: 50_000 }], Infinity, { urgent: [] });
    expect(colliders(pw)).toBe(start);
    // (every chunk the listener heard of was finished, and taken back)
    expect(events.filter((e) => e.startsWith('add')).length).toBe(events.filter((e) => e.startsWith('del')).length);
    pw.world.free();
  });

  test('drops are paced (at least one per call, more while the budget lasts); with no points at all every chunk goes', async () => {
    const src = diskLike(synthWorld().tiles);
    const { pw, tw } = await world(() => src);
    const start = colliders(pw);
    tw.update([P], 0, { urgent: [P] });
    expect(tw.keys().length).toBe(9);
    tickingClock(tw);
    // nobody left: without points nothing is near, so everything is dropped, one chunk per call at this budget
    tw.update([], 1, { urgent: [] });
    expect(tw.keys().length).toBe(8);
    tw.update([], 3, { urgent: [] });
    expect(tw.keys().length).toBe(5);
    for (let i = 0; i < 10; i++) tw.update([], 1, { urgent: [] });
    expect(tw.keys()).toEqual([]);
    expect(colliders(pw)).toBe(start);
    // the unpaced update (the client) keeps what it has when it has no points
    tw.now = () => performance.now();
    tw.update([P], 0, { urgent: [P] });
    tw.update([], 0);
    expect(tw.keys().length).toBe(9);
    pw.world.free();
  });

  test('whenReady resolves once later paced updates have built the need chunks of its points; rejects naming a chunk that failed', async () => {
    const tiles = synthWorld().tiles;
    const ok = diskLike(tiles);
    let tries = 0;
    const { pw, tw } = await world(() => ({ ...ok, load: (k: string) => (k === '-2_1' ? (tries++, Promise.reject(new Error('disk on fire'))) : ok.load(k)) }));
    let done = false;
    const ready = tw.whenReady([P]).then(() => (done = true));
    for (let i = 0; i < 20 && !done; i++) {
      tw.update([P], 5, { urgent: [] });
      await new Promise((r) => setTimeout(r, 0));
    }
    await ready;
    expect(tw.ready([P])).toBe(true);
    expect(tw.stats.syncReads).toBe(0);
    await expect(tw.whenReady([P])).resolves.toBeUndefined(); // (ready already)
    const bad = tw.whenReady([Q]);
    let err: unknown = null;
    bad.catch((e: unknown) => (err = e));
    for (let i = 0; i < 20 && err === null; i++) {
      tw.update([P, Q], 5, { urgent: [] });
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(err).toBeInstanceOf(ChunkUnavailable);
    expect(String(err)).toMatch(/-2_1.*disk on fire/);
    // the failed tile is not asked for again by every tick (only by a new whenReady)
    expect(tries).toBe(1);
    for (let i = 0; i < 5; i++) tw.update([P, Q], 5, { urgent: [] });
    expect(tries).toBe(1);
    // asked for again: one more try
    void tw.whenReady([Q]).catch(() => undefined);
    tw.update([P, Q], 5, { urgent: [] });
    expect(tries).toBe(2);
    pw.world.free();
  });
});

describe('TiledWorld, paced update: failures', () => {
  const P = { x: 100, z: 100 }; // need: the 3 × 3 chunks around 0_0
  /** A clock the test sets (ms). */
  const clock = (tw: TiledWorld) => {
    const c = { ms: 0 };
    tw.now = () => c.ms;
    return c;
  };

  test('an urgent chunk whose read fails is retried after 1, 3 and 10 s, then every 10 s (not every call); onFail once per failure period, onRecover when it loads; failing() counts it', async () => {
    const tiles = synthWorld().tiles;
    const src = diskLike(tiles);
    let fails = 3;
    const loadNow = src.loadNow!.bind(src);
    src.loadNow = (k: string) => {
      if (k === '0_1' && fails > 0) {
        src.now.push(k);
        fails--;
        throw new Error('EIO');
      }
      return loadNow(k);
    };
    const { pw, tw } = await world(() => src);
    const c = clock(tw);
    const failed: string[] = [], recovered: string[] = [];
    tw.onFail = (k, e) => failed.push(`${k}: ${String(e)}`);
    tw.onRecover = (k) => recovered.push(k);
    const tries = () => src.now.filter((k) => k === '0_1').length;
    tw.update([P], 0, { urgent: [P] });
    expect([tw.loaded('0_1'), tries(), tw.failing()]).toEqual([false, 1, 1]);
    expect(failed).toEqual([expect.stringMatching(/0_1.*EIO/)]);
    for (const [ms, want] of [[500, 1], [999, 1], [1000, 2], [3999, 2], [4000, 3], [13_999, 3]] as const) {
      c.ms = ms;
      for (let i = 0; i < 5; i++) tw.update([P], 0, { urgent: [P] });
      expect(tries(), `at ${ms} ms`).toBe(want);
    }
    expect([tw.loaded('0_1'), tw.failing(), failed.length, recovered]).toEqual([false, 1, 1, []]);
    c.ms = 14_000;
    tw.update([P], 0, { urgent: [P] });
    expect([tw.loaded('0_1'), tries(), tw.failing(), recovered, failed.length]).toEqual([true, 4, 0, ['0_1'], 1]);
    // a new failure later is a new period: logged again
    tw.update([{ x: 50_000, z: 50_000 }], Infinity, { urgent: [] });
    fails = 1;
    tw.update([P], 0, { urgent: [P] });
    expect(failed.length).toBe(2);
    pw.world.free();
  });

  test('a chunk that is not urgent retries its fetch on the same backoff; one that left the plan forgets its failures', async () => {
    const tiles = synthWorld().tiles;
    const ok = memorySource(tiles);
    let fetches = 0, fail = true;
    const { pw, tw } = await world(() => ({ load: (k: string) => (k === '0_1' ? (fetches++, fail ? Promise.reject(new Error('EMFILE')) : ok.load(k)) : ok.load(k)) }));
    const c = clock(tw);
    const failed: string[] = [];
    tw.onFail = (k) => failed.push(k);
    const settle = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0)); };
    tw.update([P], 50, { urgent: [] });
    await settle();
    tw.update([P], 50, { urgent: [] });
    expect([fetches, tw.failing(), failed]).toEqual([1, 1, ['0_1']]);
    c.ms = 999;
    tw.update([P], 50, { urgent: [] });
    await settle();
    expect(fetches).toBe(1);
    fail = false;
    c.ms = 1000;
    tw.update([P], 50, { urgent: [] });
    await settle();
    tw.update([P], 50, { urgent: [] });
    expect([fetches, tw.loaded('0_1'), tw.failing()]).toEqual([2, true, 0]);
    pw.world.free();
  });

  test('a late fetch failure does not mark a chunk that is loaded or no longer planned; a tile arriving after a load failure is used', async () => {
    const tiles = synthWorld().tiles;
    const src = diskLike(tiles);
    const rejects: ((e: Error) => void)[] = [];
    const resolves: (() => void)[] = [];
    src.load = (k: string) => {
      src.async.push(k);
      if (k !== '0_1') return memorySource(tiles).load(k);
      return new Promise((res, rej) => { rejects.push(rej); resolves.push(() => res(tiles.find((t) => t.ix === 0 && t.iz === 1)!)); });
    };
    const { pw, tw } = await world(() => src);
    clock(tw);
    const failed: string[] = [];
    tw.onFail = (k) => failed.push(k);
    // (a) Q's plan starts the fetch of 0_1 (not urgent), then a player needs it: read at once; the fetch fails later
    tw.update([P], 0, { urgent: [] });
    expect(src.async).toContain('0_1');
    tw.update([P], 0, { urgent: [P] });
    expect(tw.loaded('0_1')).toBe(true);
    rejects.shift()!(new Error('late'));
    await new Promise((r) => setTimeout(r, 0));
    tw.update([P], 0, { urgent: [P] });
    expect([failed, tw.failing(), tw.loaded('0_1')]).toEqual([[], 0, true]);
    // (b) far away: the fetch started for 0_1 fails after it left the plan
    tw.update([{ x: 50_000, z: 50_000 }], Infinity, { urgent: [] });
    tw.update([P], 0, { urgent: [] });
    tw.update([{ x: 50_000, z: 50_000 }], Infinity, { urgent: [] });
    rejects.shift()!(new Error('late too'));
    await new Promise((r) => setTimeout(r, 0));
    tw.update([{ x: 50_000, z: 50_000 }], Infinity, { urgent: [] });
    expect([failed, tw.failing()]).toEqual([[], 0]);
    // (c) a load failure, then the tile of a retry arrives: it is built
    tw.update([P], 0, { urgent: [] });
    rejects.shift()!(new Error('once'));
    await new Promise((r) => setTimeout(r, 0));
    tw.update([P], 50, { urgent: [] });
    expect([failed, tw.failing()]).toEqual([['0_1'], 1]);
    tw.now = () => 60_000;
    tw.update([P], 50, { urgent: [] }); // (retry due: a new fetch)
    resolves.pop()!();
    await new Promise((r) => setTimeout(r, 0));
    tw.update([P], 50, { urgent: [] });
    expect([tw.loaded('0_1'), tw.failing()]).toEqual([true, 0]);
    pw.world.free();
  });

  test('a chunk whose removal throws (a pool callback) does not stop the update: logged once, left loaded, the others dropped', async () => {
    const src = diskLike(synthWorld().tiles);
    const { pw, tw } = await world(() => src);
    tw.update([P], 0, { urgent: [P] });
    const failed: string[] = [];
    tw.onFail = (k, e) => failed.push(`${k}: ${String(e)}`);
    const was = tw.onChunk;
    tw.onChunk = (k, added, t) => {
      if (!added && k === '0_0') throw new Error('pool on fire');
      was(k, added, t);
    };
    for (let i = 0; i < 20; i++) expect(() => tw.update([], Infinity, { urgent: [] })).not.toThrow();
    expect(tw.keys()).toEqual(['0_0']);
    expect(failed).toEqual([expect.stringMatching(/0_0.*pool on fire/)]);
    pw.world.free();
  });
});
