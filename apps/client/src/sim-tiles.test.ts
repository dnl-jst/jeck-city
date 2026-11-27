import { describe, expect, test } from 'vitest';
import { ACTIVE_DISTANCES, chunkDistance, ChunkDirectory, decodeSimTile, WorldSim, type SimTile } from '@nn/shared';
import {
  Adopter, answerDecode, ClientTileSource, decodeHere, groundNotice, groundOf, HOLD_MARGIN, loadTiledSim, undergroundAt, retryDelayMs, tileTransfers, TileStreamer, workerDecoder,
  type DecodeReply, type DecodeRequest, type WorkerLike,
} from './sim-tiles';
import { tileFiles } from './tile-world.test-util';

const copy = (b: ArrayBuffer): ArrayBuffer => b.slice(0);

/** A source over the encoded strip; `reads` records every file asked for, `fail` makes a file's download throw. */
function source(fail = new Set<string>()) {
  const w = tileFiles(), dir = new ChunkDirectory(w.manifest.chunks), reads: string[] = [];
  let now = 0;
  const read = async (file: string): Promise<ArrayBuffer> => {
    reads.push(file);
    if (fail.has(file)) throw new Error('503');
    return copy(w.files.get(file)!);
  };
  const src = new ClientTileSource(read, dir, decodeHere, () => now);
  return { w, dir, reads, src, at: (t: number) => { now = t; } };
}

describe('ClientTileSource', () => {
  test('downloads a chunk\'s sim tile by its file name and decodes it', async () => {
    const { src, reads } = source();
    const t = await src.load('1_0');
    expect([t.ix, t.iz, reads]).toEqual([1, 0, ['sim_1_0.bin']]);
    await expect(src.load('40_0')).rejects.toThrow(/40_0.*not in the chunk directory/);
  });

  test('a failed tile is retried after the loader\'s backoff (5, 15, 45 s, then every 45 s), not before', async () => {
    const fail = new Set(['sim_1_0.bin']);
    const { src, reads, at } = source(fail);
    await expect(src.load('1_0')).rejects.toThrow(/sim tile 1_0: 503/);
    expect(reads).toEqual(['sim_1_0.bin']);
    const tries: number[] = [];
    for (let t = 0; t <= 200_000; t += 1000) {
      at(t);
      const before = reads.length;
      await src.load('1_0').catch(() => {});
      if (reads.length > before) tries.push(t);
    }
    expect(tries).toEqual([5_000, 20_000, 65_000, 110_000, 155_000, 200_000]);
    expect([retryDelayMs(1), retryDelayMs(2), retryDelayMs(3), retryDelayMs(7)]).toEqual([5_000, 15_000, 45_000, 45_000]);
    expect(src.failing().get('1_0')).toEqual({ count: 7, retryAt: 245_000 });
    await expect(src.load('1_0')).rejects.toThrow(/1_0: failed 7×, next try in 45 s/);
    // back: the next try succeeds and the failures are forgotten
    fail.clear();
    at(245_000);
    expect((await src.load('1_0')).ix).toBe(1);
    expect(src.failing().size).toBe(0);
  });

  test('a tile holding another chunk is rejected', async () => {
    const w = tileFiles(), dir = new ChunkDirectory(w.manifest.chunks);
    const src = new ClientTileSource(async () => copy(w.files.get('sim_2_0.bin')!), dir, decodeHere);
    await expect(src.load('1_0')).rejects.toThrow(/1_0: sim_1_0.bin holds chunk 2_0/);
  });
});

describe('the decode worker', () => {
  test('answers with the tile and moves its arrays back (each buffer once); errors come back as text', () => {
    const w = tileFiles(), buf = copy(w.files.get('sim_0_0.bin')!);
    const { reply, transfer } = answerDecode({ id: 7, file: 'sim_0_0.bin', buf });
    expect('tile' in reply && reply.id).toBe(7);
    const t = (reply as { tile: SimTile }).tile;
    expect(transfer).toEqual(tileTransfers(t));
    expect(new Set(transfer).size).toBe(transfer.length);
    expect(transfer).toContain(t.terrain.heights.buffer);
    expect(transfer).toContain(t.vertices.buffer);
    const bad = answerDecode({ id: 8, file: 'sim_9_9.bin', buf: new ArrayBuffer(3) });
    expect(bad).toEqual({ reply: { id: 8, error: expect.stringMatching(/sim_9_9.bin: truncated/) }, transfer: [] });
  });

  test('workerDecoder posts the download (transferred) and resolves with the answer; a failing worker rejects what is open', async () => {
    const posted: { m: DecodeRequest; transfer: Transferable[] }[] = [];
    const worker: WorkerLike = {
      onmessage: null,
      postMessage(m, transfer) {
        posted.push({ m, transfer });
        // (as structured clone with transfer: the worker gets the buffer; it answers asynchronously)
        queueMicrotask(() => {
          if (m.file === 'never') return;
          const { reply } = answerDecode(m);
          worker.onmessage!({ data: reply as DecodeReply });
        });
      },
    };
    const decode = workerDecoder(worker);
    const w = tileFiles(), buf = copy(w.files.get('sim_1_0.bin')!);
    const t = await decode(buf, 'sim_1_0.bin');
    expect([t.ix, t.iz]).toEqual([1, 0]);
    expect(posted[0]!.transfer).toEqual([buf]);
    expect(t).toEqual(decodeSimTile(copy(w.files.get('sim_1_0.bin')!), 'sim_1_0.bin'));
    await expect(decode(new ArrayBuffer(2), 'sim_5_5.bin')).rejects.toThrow(/sim_5_5.bin: truncated/);
    const open = decode(new ArrayBuffer(2), 'never');
    worker.onerror!(new Error('boom'));
    await expect(open).rejects.toThrow(/sim tile worker/);
  });
});

/** A players-mode sim of the strip over a ClientTileSource. */
async function clientSim(fail = new Set<string>()) {
  const s = source(fail);
  const sim = await WorldSim.create({ manifest: s.w.manifest, source: s.src }, { active: 'players' });
  return { ...s, sim };
}

describe('TileStreamer', () => {
  test('one ensure at a time, every frame; want chunks are built ahead within the budget; revision counts chunk changes', async () => {
    const { sim } = await clientSim();
    const st = new TileStreamer(sim, 50);
    sim.addPlayer(1, { x: 20, z: 0 });
    const rev = st.revision;
    for (let i = 0; i < 20 && !sim.tiled!.loaded('1_0'); i++) {
      st.update();
      st.update(); // (a second call while one runs starts nothing)
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(sim.tiled!.loaded('1_0')).toBe(true); // want (180 m), built ahead
    expect(st.revision).toBeGreaterThan(rev);
    expect(st.buildMs.length).toBe(st.revision - rev);
  });

  test('a followed point (the free-fly camera) keeps the tiles around it loaded as well', async () => {
    const { sim } = await clientSim();
    const st = new TileStreamer(sim);
    sim.addPlayer(1);
    st.follow({ x: 1000, z: 0 });
    for (let i = 0; i < 10 && !sim.tiled!.loaded('5_0'); i++) {
      st.update();
      await new Promise((r) => setTimeout(r, 0));
    }
    expect([sim.tiled!.loaded('5_0'), sim.tiled!.loaded('0_0')]).toEqual([true, true]);
    st.follow(null);
    await st.settle();
    expect(sim.tiled!.loaded('5_0')).toBe(false);
  });

  test('groundAt: the chunks within the hold margin of a point are loaded', async () => {
    const { sim } = await clientSim();
    const st = new TileStreamer(sim);
    expect(st.groundAt(0, 0)).toBe(true);
    expect(st.groundAt(1400, 0)).toBe(false);
    // the need distance (160 m) around the spawn reaches the chunks 0_*: loaded ground ends at x = 200
    expect(st.groundAt(200 - HOLD_MARGIN - 1, 0)).toBe(true);
    expect(st.groundAt(200 - HOLD_MARGIN + 1, 0)).toBe(false);
  });

  test('a focused point stays loaded until released; settle rejects naming a failed chunk', async () => {
    const { sim } = await clientSim(new Set(['sim_7_0.bin']));
    const st = new TileStreamer(sim);
    sim.addPlayer(1);
    const release = st.focus({ x: 1000, z: 0 });
    await st.settle();
    expect(sim.tiled!.loaded('5_0')).toBe(true);
    st.update();
    await st.settle();
    expect(sim.tiled!.loaded('5_0')).toBe(true);
    release();
    await st.settle();
    expect(sim.tiled!.loaded('5_0')).toBe(false);
    st.focus({ x: 1400, z: 0 });
    await expect(st.settle()).rejects.toThrow(/7_0/);
    st.update();
    await new Promise((r) => setTimeout(r, 0));
    expect(String(st.error)).toMatch(/7_0/);
  });
});

describe('Adopter', () => {
  test('loads the home tile of a car or bike the sim lacks and adopts it, once', async () => {
    const { sim, dir, w } = await clientSim();
    const car = w.ids.car(2); // at x = 1400, chunk 7_0 (not loaded)
    expect(sim.cars.has(car)).toBe(false);
    const own = source();
    const adopter = new Adopter(sim, own.src, dir);
    await Promise.all([adopter.want('car', car), adopter.want('car', car)]);
    expect(own.reads).toEqual(['sim_7_0.bin']);
    expect(sim.cars.has(car)).toBe(true);
    expect(sim.cars.pose(car)!.x).toBeCloseTo(1400, 2);
    expect(sim.tiled!.loaded('7_0')).toBe(false);
    const bike = w.ids.bike(0);
    await adopter.want('bike', bike); // loaded already: nothing to do
    expect(sim.bikes.has(bike)).toBe(true);
    expect(own.reads).toEqual(['sim_7_0.bin']);
  });
});

describe('ground for cosmetic callers', () => {
  test('groundOf: the height where a tile is loaded, null elsewhere; undergroundAt skips (null) without ground', async () => {
    const { sim } = await clientSim();
    const g = groundOf(sim);
    expect(g(10, 10)).toBeCloseTo(0, 5);
    expect(g(1400, 0)).toBeNull();
    expect([undergroundAt(-3, 0), undergroundAt(-2, 0), undergroundAt(-3, null)]).toEqual([1, 0, null]);
  });
});

test('groundNotice: nothing for a short hold, then loading, or when a failed tile is tried again', () => {
  const none = new Map<string, { retryAt: number }>();
  expect(groundNotice(0.2, none, 0)).toBe('');
  expect(groundNotice(1, none, 0)).toBe('Umgebung lädt …');
  expect(groundNotice(1, new Map([['1_0', { retryAt: 14_200 }], ['2_0', { retryAt: 40_000 }]]), 2_000)).toBe('Umgebung konnte nicht geladen werden – neuer Versuch in 13 s');
});

test('loadTiledSim fetches the version 3 manifest and the tiles around the spawn and the start, nothing of the whole world', async () => {
  const w = tileFiles(), fetched: string[] = [];
  const fetchFile = async (name: string) => {
    fetched.push(name);
    const b = w.files.get(name);
    if (!b) return new Response(null, { status: 404 });
    return new Response(b.slice(0));
  };
  const start = { x: 1300, z: 0 };
  const { sim, dir } = await loadTiledSim(fetchFile, start, decodeHere, 12);
  await sim.tiled!.settled();
  expect(fetched[0]).toBe('manifest3.json');
  const tiles = fetched.slice(1);
  const near = (f: string) => dir.chunks.some((e) => e.sim.file === f && [w.manifest.spawn, start].some((p) => chunkDistance(e, p.x, p.z) <= ACTIVE_DISTANCES.want));
  expect(tiles.every((f) => /^sim_-?\d+_-?\d+\.bin$/.test(f) && near(f))).toBe(true);
  for (const p of [w.manifest.spawn, start]) for (const e of dir.near(p.x, p.z, ACTIVE_DISTANCES.need)) expect(tiles).toContain(e.sim.file);
  expect(tiles).not.toContain('sim_3_0.bin'); // (between the two, 500 m from both)
  for (const f of ['collision.bin', 'terrain.bin', 'transit-collision.bin', 'manifest.json']) expect(fetched).not.toContain(f);
  expect(sim.tiled!.ready([start])).toBe(true);
});
