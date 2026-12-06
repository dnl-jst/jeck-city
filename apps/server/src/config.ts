import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { JOIN_PER_IP_PER_MIN, MAX_PLAYERS, RECONNECT_S, MANIFEST_FILE, WEATHER_PRESETS, weatherPreset, type Weather } from '@nn/shared';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

/** Dev-only network degradation: delay ms ± jitterMs per message, stallPct % of messages held back further. */
export type FakeLag = { ms: number; jitterMs: number; stallPct: number };

/** Where the weather comes from: Open-Meteo, nowhere (clear sky), or a fixed preset (dev only). */
export type WeatherSource = 'live' | 'off' | { fixed: Weather };

export type Config = {
  port: number;
  maxPlayers: number;
  /**
   * Colyseus' publicAddress: host[:port][/path] the clients open the game socket on, without a scheme (the client
   * adds ws:// or wss:// itself). From PUBLIC_URL, which may be given with https:// and a trailing slash. Not needed
   * when the clients reach the server on the address the page came from.
   */
  publicUrl: string | null;
  logLevel: LogLevel;
  /** NODE_ENV !== 'production': dev hooks (devTeleport, fake lag, client fly mode) allowed. */
  dev: boolean;
  /** Directory with index.json, the version 3 manifest (MANIFEST_FILE) and the sim tiles (sim_<ix>_<iz>.bin); NN_WORLD_DIR. */
  worldDir: string;
  /** Built client to serve (apps/client/dist), or null when there is none. */
  clientDir: string | null;
  fakeLag: FakeLag | null;
  /** Seconds a dropped player keeps their figure and car . */
  reconnectS: number;
  /** Joins allowed per address in a sliding 60 s window; NN_JOIN_PER_MIN raises it, in dev only (load test: all bots share one address). */
  joinPerMin: number;
  weather: WeatherSource;
  /**
   * Base URL the world files are fetched from (object storage), always ending in exactly one '/'; from WORLD_URL.
   * null: the client loads them by name from /world/ as before.
   */
  worldUrl: string | null;
  /** Seconds between the restart notice to the players and the shutdown; RESTART_NOTICE_S, 60 in production, 0 in dev. */
  restartNoticeS: number;
  /**
   * Which chunks the server holds: 'players' (default) those around the connected players, loaded as they move;
   * 'all' every chunk from the start, as before (comparisons, and a way back); NN_ACTIVE.
   */
  active: 'players' | 'all';
};

type Env = Record<string, string | undefined>;

/** Highest MAX_PLAYERS accepted from the environment (the default is MAX_PLAYERS = 60, sized for 2 vCPU). */
export const PLAYER_LIMIT = 100;
/** Highest NN_MAX_PLAYERS (dev only: load tests with more bots than a production server takes); slots travel as u8. */
export const DEV_PLAYER_LIMIT = 250;

const repoPath = (p: string): string => fileURLToPath(new URL(`../../../${p}`, import.meta.url));

/**
 * `dist` (the built client's world) if its manifest is a tile world (version 3), else `pub` (the pipeline output): a
 * client built before the tiles has a version 2 manifest there, which the server cannot load.
 */
export function pickWorldDir(dist: string, pub: string): string {
  try {
    const m = JSON.parse(readFileSync(`${dist}/${MANIFEST_FILE}`, 'utf8')) as { version?: unknown };
    return m.version === 3 ? dist : pub;
  } catch {
    return pub; // (none there, or unreadable)
  }
}

/** apps/client/dist/world if it holds a tile world, else apps/client/public/world (see pickWorldDir). */
function defaultWorldDir(): string {
  return pickWorldDir(repoPath('apps/client/dist/world'), repoPath('apps/client/public/world'));
}

/** apps/client/dist if it has been built. */
function defaultClientDir(): string | null {
  const dist = repoPath('apps/client/dist');
  return existsSync(`${dist}/index.html`) ? dist : null;
}

function intEnv(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer in ${min}..${max}, got "${raw}"`);
  return n;
}

/** NN_FAKE_LAG = "ms,jitter,stallPct", e.g. "80,20,1". */
function parseFakeLag(raw: string): FakeLag {
  const parts = raw.split(',').map((s) => Number(s.trim()));
  const [ms, jitterMs, stallPct] = parts;
  if (parts.length !== 3 || !parts.every((v) => Number.isFinite(v) && v >= 0) || stallPct! > 100) {
    throw new Error(`NN_FAKE_LAG must be "ms,jitter,stallPct", got "${raw}"`);
  }
  return { ms: ms!, jitterMs: jitterMs!, stallPct: stallPct! };
}

/** NN_WEATHER = live | off | a preset name; presets are dev-only (production falls back to live). */
function parseWeather(raw: string | undefined, dev: boolean): WeatherSource {
  if (!raw || raw === 'live') return 'live';
  if (raw === 'off') return 'off';
  const fixed = weatherPreset(raw);
  if (!fixed) throw new Error(`NN_WEATHER must be one of live|off|${WEATHER_PRESETS.join('|')}, got "${raw}"`);
  return dev ? { fixed } : 'live';
}

/** WORLD_URL: http(s) URL with exactly one trailing '/', or null when unset or empty. */
function parseWorldUrl(raw: string | undefined): string | null {
  const url = raw?.trim();
  if (!url) return null;
  if (!/^https?:\/\//i.test(url)) throw new Error(`WORLD_URL must start with http:// or https://, got "${url}"`);
  return `${url.replace(/\/+$/, '')}/`;
}

/** NN_ACTIVE = players (default) | all. */
function parseActive(raw: string | undefined): 'players' | 'all' {
  if (!raw || raw === 'players') return 'players';
  if (raw === 'all') return 'all';
  throw new Error(`NN_ACTIVE must be players or all, got "${raw}"`);
}

/** Server configuration from environment variables; `overrides` (tests) win over the environment. */
export function loadConfig(env: Env = process.env, overrides: Partial<Config> = {}): Config {
  const logLevel = (env.LOG_LEVEL || 'info') as LogLevel;
  if (!LOG_LEVELS.includes(logLevel)) throw new Error(`LOG_LEVEL must be one of ${LOG_LEVELS.join('|')}, got "${env.LOG_LEVEL}"`);
  const dev = env.NODE_ENV !== 'production';
  return {
    port: intEnv(env, 'PORT', 2567, 0, 65535),
    // NN_MAX_PLAYERS (dev only) wins over MAX_PLAYERS and may go beyond PLAYER_LIMIT
    maxPlayers: dev && env.NN_MAX_PLAYERS
      ? intEnv(env, 'NN_MAX_PLAYERS', MAX_PLAYERS, 1, DEV_PLAYER_LIMIT)
      : intEnv(env, 'MAX_PLAYERS', MAX_PLAYERS, 1, PLAYER_LIMIT),
    publicUrl: env.PUBLIC_URL ? env.PUBLIC_URL.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/\/+$/, '') || null : null,
    logLevel,
    dev,
    worldDir: env.NN_WORLD_DIR || defaultWorldDir(),
    clientDir: env.NN_CLIENT_DIR || defaultClientDir(),
    fakeLag: dev && env.NN_FAKE_LAG ? parseFakeLag(env.NN_FAKE_LAG) : null,
    reconnectS: RECONNECT_S,
    joinPerMin: dev ? intEnv(env, 'NN_JOIN_PER_MIN', JOIN_PER_IP_PER_MIN, 1, 100_000) : JOIN_PER_IP_PER_MIN,
    weather: parseWeather(env.NN_WEATHER, dev),
    worldUrl: parseWorldUrl(env.WORLD_URL),
    restartNoticeS: intEnv(env, 'RESTART_NOTICE_S', dev ? 0 : 60, 0, 600),
    active: parseActive(env.NN_ACTIVE),
    ...overrides,
  };
}
