import { describe, expect, test, vi } from 'vitest';
import { ACTIVE_DISTANCES, chunkDistance, ChunkDirectory, decodeSimTile, WorldSim, type SimTile } from '@nn/shared';
import {
  Adopter, answerDecode, ClientObjectSource, ClientTileSource, TileBackoff, decodeHere, failedKeys, groundNotice, groundOf, HOLD_MARGIN, loadTiledSim, undergroundAt, retryDelayMs, tileTransfers, TileStreamer, workerDecoder,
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

  test('a download that does not answer within the timeout fails (aborted): backoff, then the next try loads it', async () => {
    const w = tileFiles(), dir = new ChunkDirectory(w.manifest.chunks), reads: string[] = [], signals: AbortSignal[] = [];
    let now = 0;
    const read = (file: string, signal: AbortSignal): Promise<ArrayBuffer> => {
      reads.push(file);
      signals.push(signal);
      return reads.length === 1 ? new Promise(() => {}) : Promise.resolve(copy(w.files.get(file)!)); // the first never answers
    };
    const src = new ClientTileSource(read, dir, decodeHere, () => now, 30);
    await expect(src.load('1_0')).rejects.toThrow(/sim tile 1_0: no answer within 0.03 s/);
    expect(signals[0]!.aborted).toBe(true);
    expect(src.failing().get('1_0')).toEqual({ count: 1, retryAt: 5_000 });
    await expect(src.load('1_0')).rejects.toBeInstanceOf(TileBackoff);
    expect(reads).toHaveLength(1);
    now = 5_000;
    expect((await src.load('1_0')).ix).toBe(1);
    expect(src.failing().size).toBe(0);
  });

  test('a decode that hangs counts against the same timeout', async () => {
    const w = tileFiles(), dir = new ChunkDirectory(w.manifest.chunks);
    const src = new ClientTileSource(async (f) => copy(w.files.get(f)!), dir, () => new Promise(() => {}), () => 0, 30);
    await expect(src.load('1_0')).rejects.toThrow(/no answer within/);
    expect(src.failing().has('1_0')).toBe(true);
  });

  test('loads of one key at the same time share one download (a failure counts once)', async () => {
    const { src, reads } = source(new Set(['sim_1_0.bin']));
    const r = await Promise.allSettled([src.load('1_0'), src.load('1_0')]);
    expect(r.map((x) => x.status)).toEqual(['rejected', 'rejected']);
    expect(reads).toEqual(['sim_1_0.bin']);
    expect(src.failing().get('1_0')!.count).toBe(1);
  });

  test('a tile holding another chunk is rejected', async () => {
    const w = tileFiles(), dir = new ChunkDirectory(w.manifest.chunks);
    const src = new ClientTileSource(async () => copy(w.files.get('sim_2_0.bin')!), dir, decodeHere);
    await expect(src.load('1_0')).rejects.toThrow(/1_0: sim_1_0.bin holds chunk 2_0/);
  });
});

describe('ClientObjectSource', () => {
  const none = { lamps: [], trees: [], parked: [], bikes: [], racks: [], shops: [], tramStops: [] };

  test('downloads a chunk\'s objects file (decoded here); one request at a time, the sim tiles\' backoff; no request for a chunk without one', async () => {
    const w = tileFiles(), dir = new ChunkDirectory(w.manifest.chunks), reads: string[] = [];
    let now = 0, fail = true;
    const read = async (file: string): Promise<ArrayBuffer> => {
      reads.push(file);
      if (fail) throw new Error('503');
      return copy(w.files.get(file)!);
    };
    const src = new ClientObjectSource(read, dir, () => now);
    const r = await Promise.allSettled([src.load('7_0'), src.load('7_0')]);
    expect(r.map((x) => x.status)).toEqual(['rejected', 'rejected']);
    expect(String((r[0] as PromiseRejectedResult).reason)).toMatch(/objects file 7_0: 503/);
    expect(reads).toEqual(['obj_7_0.bin']);
    expect(src.failing().get('7_0')).toEqual({ count: 1, retryAt: 5_000 });
    await expect(src.load('7_0')).rejects.toBeInstanceOf(TileBackoff);
    expect(reads).toHaveLength(1);
    now = 5_000;
    fail = false;
    const o = await src.load('7_0');
    expect([o.lamps.map((l) => l.x), o.parked]).toEqual([[1400], []]); // (the drawn objects only: car 2 stands there too)
    expect(reads).toEqual(['obj_7_0.bin', 'obj_7_0.bin']);
    // 1_0 holds nothing the client draws: no objects file, nothing asked
    expect(dir.entry('1_0')!.obj).toBeNull();
    expect(await src.load('1_0')).toEqual(none);
    expect(reads).toHaveLength(2);
    await expect(src.load('40_0')).rejects.toThrow(/40_0.*not in the chunk directory/);
  });

  test('a download that does not answer within the timeout fails (aborted); a file of another chunk is refused', async () => {
    const w = tileFiles(), dir = new ChunkDirectory(w.manifest.chunks), signals: AbortSignal[] = [];
    const hang = new ClientObjectSource((_f, signal) => { signals.push(signal); return new Promise(() => {}); }, dir, () => 0, 30);
    await expect(hang.load('7_0')).rejects.toThrow(/objects file 7_0: no answer within 0.03 s/);
    expect(signals[0]!.aborted).toBe(true);
    const wrong = new ClientObjectSource(async () => copy(w.files.get('obj_0_0.bin')!), dir);
    await expect(wrong.load('7_0')).rejects.toThrow(/7_0: obj_7_0.bin holds chunk 0_0/);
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

  /** A fake worker answering with answerDecode (asynchronously, as a real one); 'never' files get no answer. */
  function fakeWorker() {
    const posted: { m: DecodeRequest; transfer: Transferable[] }[] = [];
    const worker: WorkerLike = {
      onmessage: null,
      postMessage(m, transfer) {
        posted.push({ m, transfer });
        const clone = { ...m, buf: m.buf.slice(0) }; // (structured clone without transfer: a copy)
        queueMicrotask(() => {
          if (m.file.startsWith('never')) return;
          const { reply } = answerDecode(clone);
          worker.onmessage?.({ data: reply as DecodeReply });
        });
      },
    };
    return { worker, posted };
  }
  const tile = (f: string) => copy(tileFiles().files.get(f)!);

  test('workerDecoder posts a copy of the download and resolves with the answer; decode errors come back', async () => {
    const { worker, posted } = fakeWorker();
    const decode = workerDecoder(worker);
    const buf = tile('sim_1_0.bin');
    const t = await decode(buf, 'sim_1_0.bin');
    expect([t.ix, t.iz]).toEqual([1, 0]);
    expect(posted[0]!.transfer).toEqual([]);
    expect(buf.byteLength).toBeGreaterThan(0); // (kept here: the fallback if the worker dies)
    expect(t).toEqual(decodeSimTile(tile('sim_1_0.bin'), 'sim_1_0.bin'));
    await expect(decode(new ArrayBuffer(2), 'sim_5_5.bin')).rejects.toThrow(/sim_5_5.bin: truncated/);
  });

  test('a worker that fails to load (error before any answer): the open requests and all later ones decode here, logged once', async () => {
    const { worker, posted } = fakeWorker();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const decode = workerDecoder(worker);
      const open = decode(tile('sim_0_0.bin'), 'never_sim_0_0.bin');
      worker.onerror!({ message: 'script failed to load' });
      expect((await open).ix).toBe(0);
      const later = await decode(tile('sim_2_0.bin'), 'sim_2_0.bin');
      expect(later.ix).toBe(2);
      expect(posted).toHaveLength(1); // nothing posted to the dead worker
      worker.onerror?.({ message: 'again' });
      expect(errors).toHaveBeenCalledTimes(1);
    } finally {
      errors.mockRestore();
    }
  });

  test('a worker that dies later (messageerror): later requests decode here', async () => {
    const { worker, posted } = fakeWorker();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const decode = workerDecoder(worker);
      expect((await decode(tile('sim_1_0.bin'), 'sim_1_0.bin')).ix).toBe(1);
      const open = decode(tile('sim_0_0.bin'), 'never_sim_0_0.bin');
      worker.onmessageerror!({});
      expect((await open).ix).toBe(0);
      expect((await decode(tile('sim_2_0.bin'), 'sim_2_0.bin')).ix).toBe(2);
      expect(posted).toHaveLength(2);
      expect(errors).toHaveBeenCalledTimes(1);
    } finally {
      errors.mockRestore();
    }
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

  test('a need tile whose first download never answers: other tiles keep loading; after the timeout it is in backoff and the notice says so; once it answers the hold ends', async () => {
    const w = tileFiles(), dir = new ChunkDirectory(w.manifest.chunks), reads: string[] = [];
    let now = 0;
    const read = (file: string): Promise<ArrayBuffer> => {
      reads.push(file);
      const first = file === 'sim_1_0.bin' && reads.filter((f) => f === file).length === 1;
      return first ? new Promise(() => {}) : Promise.resolve(copy(w.files.get(file)!));
    };
    const src = new ClientTileSource(read, dir, decodeHere, () => now, 30);
    const sim = await WorldSim.create({ manifest: w.manifest, source: src }, { active: 'players' });
    sim.addPlayer(1);
    const st = new TileStreamer(sim);
    const here = { x: 200 - HOLD_MARGIN / 2, z: 0 }; // (as if the figure stood here: 1_0 is within the hold margin)
    st.focus(here);
    st.focus({ x: 1000, z: 0 }); // and something far, needed later
    const frames = async (n: number) => {
      for (let i = 0; i < n; i++) {
        st.update();
        await new Promise((r) => setTimeout(r, 1));
      }
    };
    await frames(5);
    expect(reads).toContain('sim_1_0.bin');
    expect(sim.tiled!.loaded('5_0')).toBe(true); // nothing waited on 1_0
    expect(sim.tiled!.loaded('1_0')).toBe(false);
    expect(st.groundAt(here.x, here.z)).toBe(false);
    await frames(40); // (past the 30 ms timeout)
    expect(src.failing().has('1_0')).toBe(true);
    expect(groundNotice(1, src.failing(), now, st.waitingAt(here.x, here.z))).toMatch(/konnte nicht geladen werden – neuer Versuch in 5 s/);
    now = 5_000; // the backoff is over: the next try answers
    await frames(5);
    expect(sim.tiled!.loaded('1_0')).toBe(true);
    expect(st.groundAt(here.x, here.z)).toBe(true);
    expect(st.waitingAt(here.x, here.z)).toEqual([]);
  });

  test('a need tile that downloads but cannot be built: settleAt rejects naming it, the notice says so, and it is not downloaded again before its backoff', async () => {
    const w = tileFiles(), dir = new ChunkDirectory(w.manifest.chunks), reads: string[] = [];
    let now = 0;
    const read = async (file: string): Promise<ArrayBuffer> => {
      reads.push(file);
      return copy(w.files.get(file)!);
    };
    // chunk 1_0's tile holds a lamp the directory does not count (as after a pipeline rerun behind an old manifest)
    const decode = async (buf: ArrayBuffer, file: string): Promise<SimTile> => {
      const t = decodeSimTile(buf, file);
      return file === 'sim_1_0.bin' ? { ...t, objects: { ...t.objects, lamps: [...t.objects.lamps, { x: 210, y: 0, z: 10 }] } } : t;
    };
    const src = new ClientTileSource(read, dir, decode, () => now);
    const sim = await WorldSim.create({ manifest: w.manifest, source: src }, { active: 'players' });
    sim.addPlayer(1);
    const st = new TileStreamer(sim);
    const here = { x: 200 - HOLD_MARGIN / 2, z: 0 };
    st.focus(here);
    const settled = st.settleAt(here).then(() => 'resolved', (err: unknown) => err);
    const frames = async (n: number) => {
      for (let i = 0; i < n; i++) {
        st.update();
        await new Promise((r) => setTimeout(r, 1));
      }
    };
    await frames(30);
    const err = await settled;
    expect(String(err)).toMatch(/1_0/);
    expect([...failedKeys(err)]).toEqual(['1_0']);
    expect(src.failing().get('1_0')).toEqual({ count: 1, retryAt: 5_000 });
    expect(groundNotice(1, src.failing(), now, st.waitingAt(here.x, here.z))).toMatch(/konnte nicht geladen werden – neuer Versuch in 5 s/);
    expect(reads.filter((f) => f === 'sim_1_0.bin')).toHaveLength(1);
    now = 5_000; // tried again after the backoff, and failing again: a longer one
    await frames(10);
    expect(reads.filter((f) => f === 'sim_1_0.bin')).toHaveLength(2);
    expect(src.failing().get('1_0')).toEqual({ count: 2, retryAt: 20_000 });
    expect(sim.tiled!.loaded('1_0')).toBe(false);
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
  test('loads the home tile of a car or bike the sim lacks (one request, shared with the chunk loading) and adopts it, once', async () => {
    const { sim, w, reads } = await clientSim();
    const car = w.ids.car(2); // at x = 1400, chunk 7_0 (not loaded)
    expect(sim.cars.has(car)).toBe(false);
    const adopter = new Adopter(sim);
    const before = reads.length;
    await Promise.all([adopter.want('car', car), adopter.want('car', car), sim.tiled!.tile('7_0')]);
    expect(reads.slice(before)).toEqual(['sim_7_0.bin']);
    expect(sim.cars.has(car)).toBe(true);
    expect(sim.cars.pose(car)!.x).toBeCloseTo(1400, 2);
    expect(sim.tiled!.loaded('7_0')).toBe(false);
    const bike = w.ids.bike(0);
    await adopter.want('bike', bike); // loaded already: nothing to do
    expect(sim.bikes.has(bike)).toBe(true);
    expect(reads.slice(before)).toEqual(['sim_7_0.bin']);
  });

  test('logs a failed tile once per failure (not while it waits for its retry), an id it cannot locate once', async () => {
    const { sim, w, at } = await clientSim(new Set(['sim_7_0.bin']));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const adopter = new Adopter(sim);
      for (let i = 0; i < 5; i++) await adopter.want('car', w.ids.car(2));
      expect(errors).toHaveBeenCalledTimes(1); // the download; then 4 × in its backoff
      at(6_000);
      await adopter.want('car', w.ids.car(2));
      expect(errors).toHaveBeenCalledTimes(2); // tried again after 5 s
      for (let i = 0; i < 3; i++) await adopter.want('car', 99_999);
      expect(errors).toHaveBeenCalledTimes(3);
    } finally {
      errors.mockRestore();
    }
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

test('groundNotice: nothing for a short hold, then loading, or when a tile the hold waits for failed, when it is tried again', () => {
  const none = new Map<string, { retryAt: number }>();
  const failing = new Map([['1_0', { retryAt: 14_200 }], ['2_0', { retryAt: 40_000 }], ['9_9', { retryAt: 3_000 }]]);
  expect(groundNotice(0.2, none, 0, ['1_0'])).toBe('');
  expect(groundNotice(1, none, 0, ['1_0'])).toBe('Umgebung lädt …');
  expect(groundNotice(1, failing, 2_000, ['1_0', '2_0'])).toBe('Umgebung konnte nicht geladen werden – neuer Versuch in 13 s');
  // (an old failure somewhere else is not what this hold waits for)
  expect(groundNotice(1, failing, 2_000, ['3_0'])).toBe('Umgebung lädt …');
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
  const { sim, dir } = await loadTiledSim(fetchFile, start, decodeHere);
  await sim.tiled!.settled();
  expect(fetched[0]).toBe('manifest.json');
  const tiles = fetched.slice(1);
  const near = (f: string) => dir.chunks.some((e) => e.sim.file === f && [w.manifest.spawn, start].some((p) => chunkDistance(e, p.x, p.z) <= ACTIVE_DISTANCES.want));
  expect(tiles.every((f) => /^sim_-?\d+_-?\d+\.bin$/.test(f) && near(f))).toBe(true);
  for (const p of [w.manifest.spawn, start]) for (const e of dir.near(p.x, p.z, ACTIVE_DISTANCES.need)) expect(tiles).toContain(e.sim.file);
  expect(tiles).not.toContain('sim_3_0.bin'); // (between the two, 500 m from both)
  expect(fetched.filter((f) => f === 'manifest.json')).toHaveLength(1);
  expect(sim.tiled!.ready([start])).toBe(true);
});

test('loadTiledSim: a spawn tile that fails is retried after its backoff (the notice says when), not fatal', async () => {
  const w = tileFiles();
  let now = 0, fails = 2;
  const fetchFile = async (name: string) => {
    if (name === 'sim_0_0.bin' && fails-- > 0) return new Response(null, { status: 503 });
    return new Response(w.files.get(name)!.slice(0));
  };
  const notices: string[] = [], waits: number[] = [];
  const sleep = async (ms: number) => { waits.push(ms); now += ms; };
  const { sim } = await loadTiledSim(fetchFile, undefined, decodeHere, { onRetry: (t) => notices.push(t), now: () => now, sleep });
  expect(sim.tiled!.loaded('0_0')).toBe(true);
  expect(waits).toEqual([5_000, 15_000]);
  expect(notices).toEqual(['Umgebung konnte nicht geladen werden – neuer Versuch in 5 s', 'Umgebung konnte nicht geladen werden – neuer Versuch in 15 s', '']); // ('' once it is built)
  // an error that names no chunk stays fatal
  await expect(loadTiledSim(async () => new Response('{}'), undefined, decodeHere)).rejects.toThrow();
});

test('failedKeys: the chunks an ensure error names, exactly (1_1 is not 1_10), through its causes', () => {
  expect([...failedKeys(new Error('sim tile 1_10: 503'))]).toEqual(['1_10']);
  expect(failedKeys(new Error('sim tile 1_10: 503')).has('1_1')).toBe(false);
  expect([...failedKeys(new Error('tiled world: x', { cause: new Error('sim tile -3_12: failed 2×, next try in 5 s') }))]).toEqual(['-3_12']);
  expect(failedKeys(null).size).toBe(0);
});
