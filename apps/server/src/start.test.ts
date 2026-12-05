import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@colyseus/sdk';
import { afterAll, describe, expect, it } from 'vitest';
import { encodeSimTile, PROTOCOL_VERSION, simTileFile, MANIFEST_FILE, WORLD_INDEX_FILE, worldHash, type TileSource, type WorldIndex } from '@nn/shared';
import { fixtureWorld, type FixturePlan } from '../../../packages/shared/src/sim/fixture.test-util';
import { longStrip } from '../../../packages/shared/src/sim/strip.test-util';
import { loadConfig } from './config';
import { startServer } from './server';
import { fileHash } from './tile-world';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true }); // only the folders made here
});

/** The fixture (or `plan`) as a tile world on disk (sim tiles, the version 3 manifest, index.json); returns its folder. */
function fixtureDir(plan?: FixturePlan): string {
  const dir = mkdtempSync(join(tmpdir(), 'nn-tiles-'));
  dirs.push(dir);
  const w = fixtureWorld(plan);
  const files: Record<string, Uint8Array> = {};
  const chunks = w.manifest.chunks.map((e, i) => {
    const t = w.tiles[i]!;
    expect(`${t.ix}_${t.iz}`).toBe(e.key);
    const b = new Uint8Array(encodeSimTile(t));
    files[simTileFile(t.ix, t.iz)] = b;
    return { ...e, sim: { file: simTileFile(t.ix, t.iz), bytes: b.byteLength } };
  });
  files[MANIFEST_FILE] = new TextEncoder().encode(JSON.stringify({ ...w.manifest, chunks }));
  writeIndex(dir, files);
  return dir;
}

function writeIndex(dir: string, files: Record<string, Uint8Array>, edit: (i: WorldIndex) => void = () => {}): void {
  const index: WorldIndex = { version: 1, files: {} };
  for (const [name, b] of Object.entries(files)) {
    writeFileSync(join(dir, name), b);
    index.files[name] = { hash: fileHash(b), bytes: b.byteLength };
  }
  edit(index);
  writeFileSync(join(dir, WORLD_INDEX_FILE), JSON.stringify(index));
}

const readIndex = (dir: string): WorldIndex => JSON.parse(readFileSync(join(dir, WORLD_INDEX_FILE), 'utf8')) as WorldIndex;

/** A port nobody listens on right now. */
async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as { port: number }).port;
  await new Promise((r) => s.close(r));
  return port;
}

const config = (worldDir: string, port = 0, active: 'all' | 'players' = 'players') =>
  loadConfig({}, { port, worldDir, maxPlayers: 2, logLevel: 'error', joinPerMin: 1000, reconnectS: 3, clientDir: null, weather: 'off', active });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await sleep(10);
  }
}
type HealthBody = { worldHash: string; players: number; chunks: number; ticks: number; failing: number; held: number; needLoads: number };
const health = async (port: number) => (await (await fetch(`http://127.0.0.1:${port}/healthz`)).json()) as HealthBody;

/** Tiles held back per key until released (a slow disk for some chunks). */
function gated(): { wrap: (s: TileSource) => TileSource; hold: (...keys: string[]) => void; release: (...keys: string[]) => void; reads: string[] } {
  const held = new Map<string, Promise<void>>(), open = new Map<string, () => void>(), reads: string[] = [];
  return {
    reads,
    hold: (...keys) => { for (const k of keys) held.set(k, new Promise((r) => open.set(k, r))); },
    release: (...keys) => { for (const k of keys) { open.get(k)?.(); held.delete(k); } },
    wrap: (s) => ({ load: async (key) => { reads.push(key); await held.get(key); return s.load(key); }, ...(s.loadNow ? { loadNow: (k: string) => s.loadNow!(k) } : {}) }),
  };
}

describe('server start on a tile world', () => {
  it('loads the manifest and no tile; /healthz reports 0 chunks, then the chunks around a player who joined', async () => {
    const dir = fixtureDir();
    const g = gated();
    const srv = await startServer(config(dir), { wrapTiles: g.wrap });
    try {
      expect(srv.room.sim.tiled.keys()).toEqual([]);
      await sleep(200);
      expect(g.reads).toEqual([]);
      expect((await health(srv.port)).chunks).toBe(0);
      const hash = (await health(srv.port)).worldHash;
      const room = await new Client(`ws://127.0.0.1:${srv.port}`).join('nippes', { name: 'Anna', protocolVersion: PROTOCOL_VERSION, worldHash: hash });
      room.onMessage('s', () => undefined);
      room.onMessage('welcome', () => undefined);
      expect(srv.room.sim.tiled.ready([srv.room.sim.spawn])).toBe(true);
      const h = await health(srv.port);
      expect(h.chunks).toBe(srv.room.sim.tiled.keys().length);
      expect(h.chunks).toBeGreaterThan(0);
      // the player left: with nobody there every chunk goes
      await room.leave();
      await until(() => srv.room.sim.tiled.keys().length === 0);
      expect((await health(srv.port)).chunks).toBe(0);
    } finally {
      await srv.stop();
    }
  });

  it('NN_ACTIVE=all: loads every tile of the directory and reports the hash of index.json', async () => {
    const dir = fixtureDir();
    const srv = await startServer(config(dir, 0, 'all'));
    try {
      const tiled = srv.room.sim.tiled!;
      expect(tiled.keys().sort()).toEqual(tiled.dir.chunks.map((e) => e.key).sort());
      const h = (await (await fetch(`http://127.0.0.1:${srv.port}/healthz`)).json()) as { worldHash: string; players: number; chunks: number };
      expect(h.chunks).toBe(tiled.dir.chunks.length);
      const b = readFileSync(join(dir, WORLD_INDEX_FILE));
      expect(h.worldHash).toBe(await worldHash(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer));
      expect(h.players).toBe(0);
    } finally {
      await srv.stop();
    }
  });

  it('a world without the tile manifest fails with what to do', async () => {
    const dir = fixtureDir();
    unlinkSync(join(dir, MANIFEST_FILE));
    await expect(startServer(config(dir))).rejects.toThrow(`keine Kacheln in ${dir} (${MANIFEST_FILE} fehlt): 'npm run pipeline' ausführen oder NN_WORLD_DIR`);
  });

  it('a tile named in the directory but missing fails before the server listens, naming the file', async () => {
    const dir = fixtureDir();
    const tile = Object.keys(readIndex(dir).files).find((f) => f.startsWith('sim_'))!;
    unlinkSync(join(dir, tile));
    const port = await freePort();
    await expect(startServer(config(dir, port))).rejects.toThrow(new RegExp(`1 von \\d+ Kacheln aus ${MANIFEST_FILE} fehlen in .*\\(${tile}\\): 'npm run pipeline'`));
    await expect(fetch(`http://127.0.0.1:${port}/healthz`)).rejects.toThrow();
  });

  it('a tile whose hash differs from index.json fails the start and frees the port', async () => {
    const dir = fixtureDir();
    const index = readIndex(dir);
    const tile = Object.keys(index.files).filter((f) => f.startsWith('sim_')).at(-1)!;
    index.files[tile]!.hash = '0'.repeat(32);
    writeFileSync(join(dir, WORLD_INDEX_FILE), JSON.stringify(index));
    const port = await freePort();
    // (with NN_ACTIVE=all every tile is read at the start; with players a tile is checked when it is read: see below)
    await expect(startServer(config(dir, port, 'all'))).rejects.toThrow(`${tile} passt nicht zu ${WORLD_INDEX_FILE} in ${dir}: 'npm run world:index' ausführen`);
    await expect(fetch(`http://127.0.0.1:${port}/healthz`)).rejects.toThrow();
    // the failed start left nothing behind: the same process starts the world again
    index.files[tile]!.hash = fileHash(readFileSync(join(dir, tile)));
    writeFileSync(join(dir, WORLD_INDEX_FILE), JSON.stringify(index));
    const srv = await startServer(config(dir, port, 'all'));
    await srv.stop();
  });

  it('a manifest or a tile that index.json does not list fails as a stale index', async () => {
    const dir = fixtureDir();
    const index = readIndex(dir);
    const tile = Object.keys(index.files).find((f) => f.startsWith('sim_'))!;
    delete index.files[tile];
    writeFileSync(join(dir, WORLD_INDEX_FILE), JSON.stringify(index));
    await expect(startServer(config(dir))).rejects.toThrow(`${tile} passt nicht zu ${WORLD_INDEX_FILE}`);
    index.files[tile] = { hash: fileHash(readFileSync(join(dir, tile))), bytes: 1 };
    index.files[MANIFEST_FILE]!.hash = 'f'.repeat(32);
    writeFileSync(join(dir, WORLD_INDEX_FILE), JSON.stringify(index));
    await expect(startServer(config(dir))).rejects.toThrow(`${MANIFEST_FILE} passt nicht zu ${WORLD_INDEX_FILE}`);
  });

  it('/healthz answers 503 with loading: true while the world loads, then 200 without it', async () => {
    const dir = fixtureDir();
    const port = await freePort();
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    // a slow disk: no tile arrives before the gate opens
    const slow = (s: TileSource): TileSource => ({ load: async (key) => (await gate, s.load(key)) });
    const starting = startServer(config(dir, port, 'all'), { wrapTiles: slow });
    const get = async () => {
      const r = await fetch(`http://127.0.0.1:${port}/healthz`);
      return { status: r.status, body: (await r.json()) as Record<string, unknown> };
    };
    let first: Awaited<ReturnType<typeof get>> | null = null;
    for (let i = 0; i < 200 && !first; i++) {
      first = await get().catch(() => null); // not listening yet
      if (!first) await new Promise((r) => setTimeout(r, 10));
    }
    expect(first!.status).toBe(503);
    expect(first!.body).toMatchObject({ loading: true, players: 0, worldPublished: null });
    expect(typeof first!.body.worldHash).toBe('string');
    open();
    const srv = await starting;
    try {
      const after = await get();
      expect(after.status).toBe(200);
      expect(after.body).not.toHaveProperty('loading');
      expect(after.body).toMatchObject({ players: 0, worldHash: first!.body.worldHash });
      expect(typeof after.body.ticks).toBe('number');
    } finally {
      await srv.stop();
    }
  });

  it('of two quick dev teleports the later one wins, even when the earlier one finishes loading last', async () => {
    const dir = fixtureDir();
    const srv = await startServer(config(dir));
    try {
      const sim = srv.room.sim;
      const hash = ((await (await fetch(`http://127.0.0.1:${srv.port}/healthz`)).json()) as { worldHash: string }).worldHash;
      const room = await new Client(`ws://127.0.0.1:${srv.port}`).join('nippes', { name: 'Anna', protocolVersion: PROTOCOL_VERSION, worldHash: hash });
      room.onMessage('s', () => undefined);
      room.onMessage('welcome', () => undefined);
      const slot = srv.room.slotOf(room.sessionId)!;
      // the first teleport's tiles take 300 ms, the second's none
      const delays = [300, 0];
      sim.readyAround = () => new Promise((r) => setTimeout(r, delays.shift() ?? 0));
      room.send('devTeleport', { x: 60, z: 60 });
      room.send('devTeleport', { x: -60, z: -40 });
      await new Promise((r) => setTimeout(r, 600));
      const p = sim.player(slot).pos;
      expect(Math.hypot(p.x + 60, p.z + 40)).toBeLessThan(1);
      await room.leave();
    } finally {
      await srv.stop();
    }
  });

  describe('loading by players (a strip x −200..2800 on disk)', () => {
    const joinAs = async (port: number, name: string) => {
      const hash = (await health(port)).worldHash;
      const r = await new Client(`ws://127.0.0.1:${port}`).join('nippes', { name, protocolVersion: PROTOCOL_VERSION, worldHash: hash });
      r.onMessage('s', () => undefined);
      r.onMessage('welcome', () => undefined);
      return r;
    };

    it('a join waits for the need ring before the figure exists; the room keeps ticking for the others meanwhile', async () => {
      const dir = fixtureDir(longStrip());
      const g = gated();
      const srv = await startServer(config(dir), { wrapTiles: g.wrap });
      try {
        const a = await joinAs(srv.port, 'Anna');
        const sim = srv.room.sim, slotA = srv.room.slotOf(a.sessionId)!;
        // Anna goes 1.2 km east (dev teleport: also waits for the ground)
        a.send('devTeleport', { x: 1200, z: 0 });
        await until(() => Math.abs(sim.player(slotA).pos.x - 1200) < 1);
        // the spawn's tiles now come slowly: Bert's join waits, the room ticks on for Anna
        await until(() => sim.tiled.keys().every((k) => Number(k.split('_')[0]) >= 3));
        g.hold('-1_0', '-1_-1', '0_0', '0_-1');
        const t0 = sim.tick;
        let joined = false;
        const b = joinAs(srv.port, 'Bert').then((r) => ((joined = true), r));
        await sleep(400);
        expect(joined).toBe(false);
        expect([...sim.players()]).toEqual([slotA]);
        expect(sim.tick - t0).toBeGreaterThan(15);
        g.release('-1_0', '-1_-1', '0_0', '0_-1');
        const rb = await b;
        const slotB = srv.room.slotOf(rb.sessionId)!;
        expect(sim.hasPlayer(slotB)).toBe(true);
        expect(sim.tiled.ready([sim.player(slotB).pos])).toBe(true);
        // only the two rings: nothing between them
        expect(sim.tiled.loaded('3_0')).toBe(false);
        expect((await health(srv.port)).chunks).toBe(sim.tiled.keys().length);
        await Promise.all([a.leave(), rb.leave()]);
      } finally {
        await srv.stop();
      }
    });

    it('a join waits for the ring around the spot its figure is put on, not only around the manifest spawn', async () => {
      const plan = longStrip();
      // spawn at x = 230 facing +z (candidates side by side along x); parked cars on the line x 172 … 284 take every
      // candidate up to 60 m but the last
      plan.spawn = { x: 230, y: 0, z: 0, heading: 0 };
      for (let x = 172; x <= 284; x += 4) plan.parked.push({ x, z: 0, heading: Math.PI / 2, color: 0x888888 });
      const dir = fixtureDir(plan);
      const g = gated();
      g.hold('2_0', '2_-1'); // (wanted from the spawn, needed at the spot: they come slowly)
      const srv = await startServer(config(dir), { wrapTiles: g.wrap });
      try {
        let joined = false;
        const joining = joinAs(srv.port, 'Anna').then((r) => ((joined = true), r));
        await sleep(400);
        expect(joined).toBe(false);
        g.release('2_0', '2_-1');
        const a = await joining;
        const sim = srv.room.sim, p = sim.player(srv.room.slotOf(a.sessionId)!).pos;
        expect(p.x).toBeGreaterThan(285); // (put 60 m from the spawn)
        expect(sim.tiled.loaded('2_0')).toBe(true); // (needed there, not at the spawn: 400 − 230 > 160)
        expect(sim.tiled.stats.needBuilds).toBe(0); // (not read inside a tick after the figure was there)
        await a.leave();
      } finally {
        await srv.stop();
      }
    });

    it('a tile whose hash differs from index.json fails the join that needs it (naming the file); the server runs on', async () => {
      const dir = fixtureDir(longStrip());
      const index = readIndex(dir);
      index.files['sim_0_0.bin']!.hash = '0'.repeat(32);
      writeFileSync(join(dir, WORLD_INDEX_FILE), JSON.stringify(index));
      const srv = await startServer(config(dir));
      try {
        const err = await joinAs(srv.port, 'Anna').catch((e: unknown) => e);
        expect(String((err as Error).message ?? err)).toMatch(/sim tile 0_0: sim_0_0\.bin passt nicht zu index\.json/);
        expect(srv.room.playerCount()).toBe(0);
        const r = await fetch(`http://127.0.0.1:${srv.port}/healthz`);
        expect(r.status).toBe(200);
      } finally {
        await srv.stop();
      }
    });

    it('a wanted tile that cannot be read: /healthz counts it in failing (with the memory fields), the log names it once', async () => {
      const dir = fixtureDir(longStrip());
      const index = readIndex(dir);
      index.files['sim_1_0.bin']!.hash = '0'.repeat(32); // (wanted from the spawn: 200 m away)
      writeFileSync(join(dir, WORLD_INDEX_FILE), JSON.stringify(index));
      const logged: string[] = [];
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
        if (String(chunk).includes('tile failed')) logged.push(String(chunk));
        return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof process.stdout.write;
      const srv = await startServer({ ...config(dir), logLevel: 'warn' });
      try {
        const a = await joinAs(srv.port, 'Anna');
        await until(() => srv.room.sim.tiled.failing() === 1);
        await sleep(2500); // (retries at 1 s and 4 s: still the one failure period)
        const h = (await health(srv.port)) as HealthBody & Record<string, unknown>;
        expect(h).toMatchObject({ failing: 1, held: 0, needLoads: 0, stateCars: 0, stateBikes: 0, stateLamps: 0 });
        for (const f of ['heapUsedMb', 'externalMb', 'arrayBuffersMb', 'wasmMb']) expect(typeof h[f], f).toBe('number');
        expect(logged.length).toBe(1);
        expect(logged[0]).toMatch(/1_0.*sim_1_0\.bin passt nicht/);
        await a.leave();
      } finally {
        process.stdout.write = write;
        await srv.stop();
      }
    });

    it('a late wall-clock tick catches up its steps with one paced loading, not one per step', async () => {
      const dir = fixtureDir(longStrip());
      const srv = await startServer(config(dir));
      try {
        const room = srv.room as unknown as { advance(): void; lastTickMs: number | null };
        let loads = 0;
        const sim = srv.room.sim, was = sim.updateAround.bind(sim);
        sim.updateAround = (...a) => { loads++; was(...a); };
        await sleep(50);
        const t0 = sim.tick;
        loads = 0;
        room.lastTickMs = performance.now() - 50; // (three steps due)
        room.advance();
        expect(sim.tick - t0).toBeGreaterThanOrEqual(3);
        expect(loads).toBe(1);
      } finally {
        await srv.stop();
      }
    });

    it('a join whose client goes away while its ground loads leaves no seat and no figure behind', async () => {
      const dir = fixtureDir(longStrip());
      const g = gated();
      const srv = await startServer(config(dir), { wrapTiles: g.wrap });
      try {
        g.hold('0_0');
        const joining = joinAs(srv.port, 'Anna').catch((e: unknown) => e);
        await until(() => srv.room.clients.length === 1);
        (srv.room.clients[0]!.ref as unknown as { close(): void }).close(); // (the socket closes during onJoin)
        await sleep(100);
        g.release('0_0');
        const r = await joining;
        expect(r).toBeInstanceOf(Error);
        await until(() => srv.room.playerCount() === 0 && srv.room.clients.length === 0);
        await sleep(100);
        expect([...srv.room.sim.players()]).toEqual([]);
        expect(srv.room.playerCount()).toBe(0);
        // the join's waiting point is gone too: with nobody there the chunks go
        await until(() => srv.room.sim.tiled.keys().length === 0);
      } finally {
        await srv.stop();
      }
    });

    it('a teleport whose ground is still loading, then a second one: the figure ends at the second; nothing waits on the first', async () => {
      const dir = fixtureDir(longStrip());
      const g = gated();
      const srv = await startServer(config(dir), { wrapTiles: g.wrap });
      try {
        const a = await joinAs(srv.port, 'Anna');
        const sim = srv.room.sim, slot = srv.room.slotOf(a.sessionId)!;
        g.hold('7_0', '7_-1', '6_0', '6_-1', '8_0', '8_-1');
        a.send('devTeleport', { x: 1400, z: 0 }); // never arrives while held
        await sleep(100);
        a.send('devTeleport', { x: 2400, z: 0 });
        await until(() => Math.abs(sim.player(slot).pos.x - 2400) < 1);
        g.release('7_0', '7_-1', '6_0', '6_-1', '8_0', '8_-1');
        await sleep(300);
        expect(Math.abs(sim.player(slot).pos.x - 2400)).toBeLessThan(1);
        expect([...sim.players()]).toEqual([slot]);
        // the first target's chunks are not held for it: 1 km from the figure, they go
        await until(() => !sim.tiled.loaded('7_0') && !sim.tiled.loaded('0_0'));
        await a.leave();
      } finally {
        await srv.stop();
      }
    });

    it('a teleport whose ground is still loading, then the client leaves: no figure stays', async () => {
      const dir = fixtureDir(longStrip());
      const g = gated();
      const srv = await startServer(config(dir), { wrapTiles: g.wrap });
      try {
        const a = await joinAs(srv.port, 'Anna');
        g.hold('7_0');
        a.send('devTeleport', { x: 1400, z: 0 });
        await sleep(100);
        await a.leave();
        await until(() => srv.room.playerCount() === 0);
        g.release('7_0');
        await sleep(300);
        expect([...srv.room.sim.players()]).toEqual([]);
        await until(() => srv.room.sim.tiled.keys().length === 0);
      } finally {
        await srv.stop();
      }
    });

    /** What a room keeps for a join's or teleport's wait: its points, and the tiled world's waiters. */
    const waits = (srv: { room: unknown }) => {
      const r = srv.room as { pending: Set<unknown>; sim: { tiled: unknown } };
      return { pending: r.pending.size, waiters: (r.sim.tiled as { waiters: unknown[] }).waiters.length };
    };

    it('a join whose ground never comes (a tile read that never settles) is rejected after groundWaitMs; nothing waits on', async () => {
      const dir = fixtureDir(longStrip());
      const g = gated();
      const srv = await startServer(config(dir), { wrapTiles: g.wrap });
      try {
        expect(srv.room.groundWaitMs).toBe(30_000);
        srv.room.groundWaitMs = 500;
        g.hold('0_0'); // (never released while the join waits)
        const t0 = Date.now();
        const err = await joinAs(srv.port, 'Anna').catch((e: unknown) => e);
        expect(Date.now() - t0).toBeGreaterThanOrEqual(450);
        expect(err).toBeInstanceOf(Error);
        // a rejection the client shows as its join error (and tries again): not a name, version, rate or full answer
        expect((err as { code?: number }).code).toBe(503);
        expect(String((err as Error).message)).toMatch(/ground not loaded in time/);
        expect(srv.room.playerCount()).toBe(0);
        expect([...srv.room.sim.players()]).toEqual([]);
        expect(waits(srv)).toEqual({ pending: 0, waiters: 0 });
        expect((await health(srv.port)).players).toBe(0);
        // once the tile comes, a join succeeds
        g.release('0_0');
        const a = await joinAs(srv.port, 'Bert');
        expect(srv.room.playerCount()).toBe(1);
        await a.leave();
      } finally {
        await srv.stop();
      }
    });

    it('a teleport whose ground never comes is dropped after groundWaitMs: the figure stays, nothing waits on, a later one works', async () => {
      const dir = fixtureDir(longStrip());
      const g = gated();
      const srv = await startServer(config(dir), { wrapTiles: g.wrap });
      try {
        const a = await joinAs(srv.port, 'Anna');
        const sim = srv.room.sim, slot = srv.room.slotOf(a.sessionId)!;
        const at = { ...sim.player(slot).pos };
        srv.room.groundWaitMs = 500;
        g.hold('7_0');
        a.send('devTeleport', { x: 1400, z: 0 });
        await until(() => waits(srv).pending === 1);
        await until(() => waits(srv).pending === 0, 3000);
        expect(waits(srv)).toEqual({ pending: 0, waiters: 0 });
        expect(Math.hypot(sim.player(slot).pos.x - at.x, sim.player(slot).pos.z - at.z)).toBeLessThan(5);
        expect([...sim.players()]).toEqual([slot]);
        a.send('devTeleport', { x: 2400, z: 0 });
        await until(() => Math.abs(sim.player(slot).pos.x - 2400) < 1);
        g.release('7_0');
        await a.leave();
      } finally {
        await srv.stop();
      }
    });
  });
});
