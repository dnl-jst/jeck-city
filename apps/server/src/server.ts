import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { defineRoom, defineServer, matchMaker, WebSocketTransport } from 'colyseus';
import { parseWorldIndex, WORLD_INDEX_FILE, worldHash, type TileSource } from '@nn/shared';
import type { Config } from './config';
import { log, setLogLevel } from './log';
import { memoryStats, watchWasmMemory } from './memory';
import { staticHandler } from './static';
import { WeatherService } from './weather';
import { restartOnSignal } from './restart';
import { nippesRoom, type NippesRoom } from './room';
import { SERVER_VERSION } from './version';
import { checkWorldPublished } from './world-published';
import { openTileWorld } from './tile-world';
import { missingIndexHint, missingWorldFiles } from './world-complete';

export type RunningServer = { port: number; room: NippesRoom; stop(): Promise<void> };

/**
 * Checks the tile world against index.json, starts Colyseus on cfg.port (0 = any free port) and creates the one
 * 'nippes' room, which loads the tiles around its players as they come (cfg.active 'players'), or every tile now ('all',
 * in time slices: /healthz answers meanwhile). A start that fails while loading shuts the server down again. Until the
 * room exists /healthz answers 503 with `loading: true`.
 * `wrapTiles` (tests): wraps the checked tile source (a slow disk).
 * `exitOnShutdown` (main): SIGINT/SIGTERM announce a restart (cfg.restartNoticeS ahead), then shut the server down
 * gracefully and end the process; a second signal shuts down at once (see restartOnSignal).
 */
export async function startServer(cfg: Config, opts: { exitOnShutdown?: boolean; wrapTiles?: (s: TileSource) => TileSource } = {}): Promise<RunningServer> {
  setLogLevel(cfg.logLevel);
  watchWasmMemory(); // (before the physics is initialised: /healthz reports Rapier's memory)
  const SIGNALS = ['SIGTERM', 'SIGINT'] as const;
  // Until the room exists there is nobody to warn: a signal during the world load ends the process at once instead of
  // letting `docker stop` wait out its grace period. Replaced by the restart handler below.
  const exitNow = () => {
    log('info', 'stopped while starting');
    process.exit(0);
  };
  if (opts.exitOnShutdown) for (const signal of SIGNALS) process.on(signal, exitNow);
  if (!existsSync(join(cfg.worldDir, WORLD_INDEX_FILE))) {
    throw new Error(`${WORLD_INDEX_FILE} fehlt in ${cfg.worldDir}: ${missingIndexHint(cfg.worldDir)}`);
  }
  const indexFile = await readFile(join(cfg.worldDir, WORLD_INDEX_FILE));
  const indexBytes = indexFile.buffer.slice(indexFile.byteOffset, indexFile.byteOffset + indexFile.byteLength) as ArrayBuffer;
  const index = parseWorldIndex(JSON.parse(new TextDecoder().decode(indexBytes)));
  // The world hash comes from index.json: a server file changed without a new index would run under a wrong hash, so
  // the manifest and every tile are checked against it (the tiles as they are loaded).
  const checked = await openTileWorld(cfg.worldDir, index);
  const world = opts.wrapTiles ? { ...checked, source: opts.wrapTiles(checked.source) } : checked;
  if (!cfg.worldUrl) {
    // Without WORLD_URL the browsers load the world from this server: an image built with WORLD_FILES=server has only
    // the server's files and would serve a world that cannot load.
    const present = new Set(await readdir(cfg.worldDir, { recursive: true }));
    const missing = missingWorldFiles(index, present);
    if (missing.length > 0) {
      throw new Error(
        `world directory has only the server files (${missing.length} of ${Object.keys(index.files).length} files from ` +
          `${WORLD_INDEX_FILE} are missing): set WORLD_URL or use an image built with WORLD_FILES=full`,
      );
    }
  }
  const hash = await worldHash(indexBytes);

  const transport = new WebSocketTransport();
  let room: NippesRoom | undefined;
  /** Whether worlds/<hash>.json is in the bucket: null without WORLD_URL and until the check has answered. */
  let worldPublished: boolean | null = null;
  const server = defineServer({
    rooms: { nippes: defineRoom(nippesRoom({ cfg, world, worldHash: hash })) },
    transport,
    greet: false,
    express: (app) => {
      // while the world loads (no room yet) 503: listening, but nobody can join
      app.get('/healthz', (_req: unknown, res: { status(code: number): { json(b: unknown): void }; json(b: unknown): void }) => {
        if (room) return res.json({ ...room.health(), worldPublished });
        res.status(503).json({
          players: 0, tickP95Ms: 0, tickMaxMs: 0, dropped: 0, chunks: 0, needLoads: 0, failing: 0, held: 0, ...memoryStats(), version: SERVER_VERSION, worldHash: hash,
          worldPublished, loading: true,
        });
      });
      app.get('/config.json', (_req: unknown, res: { setHeader(k: string, v: string): void; json(b: unknown): void }) => {
        res.setHeader('Cache-Control', 'no-cache');
        res.json({ worldUrl: cfg.worldUrl });
      });
      if (cfg.clientDir) {
        const serve = staticHandler(cfg.clientDir);
        app.get('/', serve); // an explicit root route keeps Colyseus from adding its own greeting there
        app.use(serve);
      }
    },
    gracefullyShutdown: false, // our own signal handlers below
    ...(cfg.publicUrl ? { publicAddress: cfg.publicUrl } : {}),
  });
  await server.listen(cfg.port);
  const port = (transport.server!.address() as AddressInfo).port;
  let listing: Awaited<ReturnType<typeof matchMaker.createRoom>>;
  try {
    listing = await matchMaker.createRoom('nippes', {}); // loads the world
  } catch (e) {
    await server.gracefullyShutdown(false);
    throw e;
  }
  room = matchMaker.getLocalRoomById(listing.roomId) as NippesRoom;
  let weather: WeatherService | undefined;
  if (cfg.weather === 'live') {
    weather = new WeatherService({ onUpdate: (w) => room!.setWeather(w) });
    weather.start();
  } else if (cfg.weather !== 'off') {
    room.setWeather(cfg.weather.fixed);
  }
  log('info', 'listening', { port, worldHash: hash, dev: cfg.dev });
  if (cfg.worldUrl) {
    // never awaited: the bucket must neither delay nor fail the start
    const worldUrl = cfg.worldUrl;
    void checkWorldPublished(worldUrl, hash).then((ok) => {
      worldPublished = ok;
      if (!ok) log('warn', 'world not published', { worldUrl, worldHash: hash });
    });
  }
  if (opts.exitOnShutdown) {
    const onSignal = restartOnSignal({
      noticeS: cfg.restartNoticeS,
      players: () => room!.playerCount(),
      announce: (seconds) => room!.announceRestart(seconds),
      shutdown: async () => {
        weather?.stop();
        await server.gracefullyShutdown(true); // exits the process
        process.exit(0); // only reached if Colyseus was already shutting down
      },
    });
    for (const signal of SIGNALS) {
      // on before off: a signal that arrived during the (synchronous) world decoding may not have been dispatched yet,
      // and removing the last listener would drop it; it now reaches the restart handler.
      process.on(signal, () => void onSignal());
      process.off(signal, exitNow);
    }
  }
  return { port, room, stop: () => {
    weather?.stop();
    return server.gracefullyShutdown(false);
  } };
}
