import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@colyseus/sdk';
import { afterAll, describe, expect, it } from 'vitest';
import { encodeSimTile, PROTOCOL_VERSION, simTileFile, TILE_MANIFEST_FILE, WORLD_INDEX_FILE, worldHash, type TileSource, type WorldIndex } from '@nn/shared';
import { fixtureWorld } from '../../../packages/shared/src/sim/fixture.test-util';
import { loadConfig } from './config';
import { startServer } from './server';
import { fileHash } from './tile-world';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true }); // only the folders made here
});

/** The fixture as a tile world on disk (sim tiles, the version 3 manifest, index.json); returns its folder. */
function fixtureDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nn-tiles-'));
  dirs.push(dir);
  const w = fixtureWorld();
  const base = Math.min(0, ...w.tiles.flatMap((t) => [...t.terrain.heights]));
  const files: Record<string, Uint8Array> = {};
  const chunks = w.manifest.chunks.map((e, i) => {
    const t = w.tiles[i]!;
    expect(`${t.ix}_${t.iz}`).toBe(e.key);
    const b = new Uint8Array(encodeSimTile(t, base));
    files[simTileFile(t.ix, t.iz)] = b;
    return { ...e, sim: { file: simTileFile(t.ix, t.iz), bytes: b.byteLength } };
  });
  files[TILE_MANIFEST_FILE] = new TextEncoder().encode(JSON.stringify({ ...w.manifest, chunks }));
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

const config = (worldDir: string, port = 0) =>
  loadConfig({}, { port, worldDir, maxPlayers: 2, logLevel: 'error', joinPerMin: 1000, reconnectS: 3, clientDir: null, weather: 'off' });

describe('server start on a tile world', () => {
  it('loads every tile of the directory and reports the hash of index.json', async () => {
    const dir = fixtureDir();
    const srv = await startServer(config(dir));
    try {
      const tiled = srv.room.sim.tiled!;
      expect(tiled.keys().sort()).toEqual(tiled.dir.chunks.map((e) => e.key).sort());
      const h = (await (await fetch(`http://127.0.0.1:${srv.port}/healthz`)).json()) as { worldHash: string; players: number };
      const b = readFileSync(join(dir, WORLD_INDEX_FILE));
      expect(h.worldHash).toBe(await worldHash(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer));
      expect(h.players).toBe(0);
    } finally {
      await srv.stop();
    }
  });

  it('a world without the tile manifest fails with what to do', async () => {
    const dir = fixtureDir();
    unlinkSync(join(dir, TILE_MANIFEST_FILE));
    await expect(startServer(config(dir))).rejects.toThrow(`keine Kacheln in ${dir} (${TILE_MANIFEST_FILE} fehlt): 'npm run pipeline' ausführen oder NN_WORLD_DIR`);
  });

  it('a tile named in the directory but missing fails before the server listens, naming the file', async () => {
    const dir = fixtureDir();
    const tile = Object.keys(readIndex(dir).files).find((f) => f.startsWith('sim_'))!;
    unlinkSync(join(dir, tile));
    const port = await freePort();
    await expect(startServer(config(dir, port))).rejects.toThrow(new RegExp(`1 von \\d+ Kacheln aus ${TILE_MANIFEST_FILE} fehlen in .*\\(${tile}\\): 'npm run pipeline'`));
    await expect(fetch(`http://127.0.0.1:${port}/healthz`)).rejects.toThrow();
  });

  it('a tile whose hash differs from index.json fails the start and frees the port', async () => {
    const dir = fixtureDir();
    const index = readIndex(dir);
    const tile = Object.keys(index.files).filter((f) => f.startsWith('sim_')).at(-1)!;
    index.files[tile]!.hash = '0'.repeat(32);
    writeFileSync(join(dir, WORLD_INDEX_FILE), JSON.stringify(index));
    const port = await freePort();
    await expect(startServer(config(dir, port))).rejects.toThrow(`${tile} passt nicht zu ${WORLD_INDEX_FILE} in ${dir}: 'npm run world:index' ausführen`);
    await expect(fetch(`http://127.0.0.1:${port}/healthz`)).rejects.toThrow();
    // the failed start left nothing behind: the same process starts the world again
    index.files[tile]!.hash = fileHash(readFileSync(join(dir, tile)));
    writeFileSync(join(dir, WORLD_INDEX_FILE), JSON.stringify(index));
    const srv = await startServer(config(dir, port));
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
    index.files[TILE_MANIFEST_FILE]!.hash = 'f'.repeat(32);
    writeFileSync(join(dir, WORLD_INDEX_FILE), JSON.stringify(index));
    await expect(startServer(config(dir))).rejects.toThrow(`${TILE_MANIFEST_FILE} passt nicht zu ${WORLD_INDEX_FILE}`);
  });

  it('/healthz answers 503 with loading: true while the world loads, then 200 without it', async () => {
    const dir = fixtureDir();
    const port = await freePort();
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    // a slow disk: no tile arrives before the gate opens
    const slow = (s: TileSource): TileSource => ({ load: async (key) => (await gate, s.load(key)) });
    const starting = startServer(config(dir, port), { wrapTiles: slow });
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
      sim.ensureAround = () => new Promise((r) => setTimeout(r, delays.shift() ?? 0));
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
});
