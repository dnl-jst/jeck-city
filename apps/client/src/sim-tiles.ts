import {
  ChunkDirectory, ChunkUnavailable, decodeObjTile, decodeSimTile, GROUND_MARGIN, parseManifestV3, MANIFEST_FILE, WorldSim, type ChunkEntry, type SimTile,
  type TileObjects, type TileSource, type WorldManifestV3,
} from '@nn/shared';
import { RETRY_DELAYS_MS } from './loader';
import type { DecodeReply, DecodeRequest } from './sim-tile-decode';

export { answerDecode, tileTransfers, type DecodeReply, type DecodeRequest } from './sim-tile-decode';

type XZ = { x: number; z: number };

/** Decodes a downloaded sim tile (`file` names it in errors): in a worker in the browser, here in tests. */
export type DecodeTile = (buf: ArrayBuffer, file: string) => Promise<SimTile>;

/** Decodes on the calling thread (tests; a browser without module workers). */
export const decodeHere: DecodeTile = async (buf, file) => decodeSimTile(buf, file);

/** What workerDecoder needs of a Worker. */
export type WorkerLike = {
  postMessage(m: DecodeRequest, transfer: Transferable[]): void;
  onmessage: ((e: { data: DecodeReply }) => void) | null;
  onerror?: ((e: unknown) => void) | null;
  onmessageerror?: ((e: unknown) => void) | null;
  terminate?(): void;
};

/**
 * Decodes tiles in `worker`; the decoded arrays are moved back (transferred), the download is sent as a copy and kept
 * here until the answer comes. The main thread spends no decode time, only the collider building. A worker that fails
 * (error, messageerror; also one whose script never loads) is dropped: the requests still open and every later one are
 * decoded by `fallback` on this thread (logged once).
 */
export function workerDecoder(worker: WorkerLike, fallback: DecodeTile = decodeHere): DecodeTile {
  let next = 0, dead = false;
  const open = new Map<number, { buf: ArrayBuffer; file: string; resolve: (t: SimTile) => void; reject: (e: unknown) => void }>();
  worker.onmessage = (e) => {
    const r = e.data, p = open.get(r.id);
    if (!p) return;
    open.delete(r.id);
    if ('error' in r) p.reject(new Error(r.error));
    else p.resolve(r.tile);
  };
  const die = (why: string): void => {
    if (dead) return;
    dead = true;
    console.error(`sim tile worker: ${why}; decoding on the main thread from now on`);
    worker.onmessage = worker.onerror = worker.onmessageerror = null;
    try {
      worker.terminate?.();
    } catch { /* gone already */ }
    for (const p of open.values()) fallback(p.buf, p.file).then(p.resolve, p.reject);
    open.clear();
  };
  worker.onerror = (e) => die((e as { message?: string } | null)?.message || 'failed');
  worker.onmessageerror = () => die('a message could not be read');
  return (buf, file) => {
    if (dead) return fallback(buf, file);
    return new Promise<SimTile>((resolve, reject) => {
      const id = next++;
      open.set(id, { buf, file, resolve, reject });
      worker.postMessage({ id, file, buf }, []); // (a copy: the original stays here for the fallback)
    });
  };
}

/** The browser's decoder: a module worker, falling back to this thread where it cannot be made or fails. */
export function browserDecoder(): DecodeTile {
  try {
    return workerDecoder(new Worker(new URL('./sim-tiles.worker.ts', import.meta.url), { type: 'module' }) as unknown as WorkerLike);
  } catch (err) {
    console.error('sim tile worker:', err, '; decoding on the main thread');
    return decodeHere;
  }
}

/** Wait (ms) before the retry after the n-th failure of a tile in a row (the loader's backoff; the last one repeats). */
export const retryDelayMs = (failures: number): number => RETRY_DELAYS_MS[Math.min(failures, RETRY_DELAYS_MS.length) - 1]!;

/**
 * ms a tile may take, download and decode together, before it counts as failed (and its backoff starts). The largest
 * tile (1.3 MB) still arrives at about 0.5 Mbit/s; a request that hangs costs 20 s, then 5 s of backoff, so a dead
 * connection is noticed (the notice) and retried within half a minute.
 */
export const TILE_TIMEOUT_MS = 20_000;

/** A tile asked for while it waits for its retry: the load rejects at once (no request is made). */
export class TileBackoff extends ChunkUnavailable {}

/** Reads a world file through WorldFiles.fetch (the signal aborts it); an HTTP error throws. */
export const fileReader = (fetchFile: (name: string, init?: { signal?: AbortSignal }) => Promise<Response>) =>
  async (file: string, signal: AbortSignal): Promise<ArrayBuffer> => {
    const r = await fetchFile(file, { signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.arrayBuffer();
  };

/**
 * One file per chunk (`what`: its name in errors), downloaded through `read` (WorldFiles: the bucket or /world/; the
 * signal aborts it) and decoded by `decode`. A file that does not arrive within timeoutMs, or fails, is not asked for
 * again before its backoff (5, 15, 45 s, then every 45 s) is over: until then load rejects at once (TileBackoff), so
 * the calls of every frame do not hammer the server. Loads of one key at the same time share one request.
 */
class ChunkFiles<T extends { ix: number; iz: number }> {
  protected readonly failed = new Map<string, { count: number; retryAt: number }>();
  private readonly loading = new Map<string, Promise<T>>();

  constructor(
    private readonly what: string, private readonly fileOf: (e: ChunkEntry) => string,
    private readonly read: (file: string, signal: AbortSignal) => Promise<ArrayBuffer>, protected readonly dir: ChunkDirectory,
    private readonly decode: (buf: ArrayBuffer, file: string) => Promise<T>, protected readonly now: () => number, private readonly timeoutMs: number,
  ) {}

  protected fetch(key: string): Promise<T> {
    const busy = this.loading.get(key);
    if (busy) return busy;
    const e = this.dir.entry(key);
    if (!e) return Promise.reject(new ChunkUnavailable(key, `${this.what} ${key}: not in the chunk directory`));
    const f = this.failed.get(key);
    if (f && this.now() < f.retryAt) {
      return Promise.reject(new TileBackoff(key, `${this.what} ${key}: failed ${f.count}×, next try in ${Math.ceil((f.retryAt - this.now()) / 1000)} s`));
    }
    const p = this.download(key, this.fileOf(e), e.ix, e.iz, f?.count ?? 0).finally(() => this.loading.delete(key));
    this.loading.set(key, p);
    return p;
  }

  private async download(key: string, file: string, ix: number, iz: number, failures: number): Promise<T> {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        reject(new Error(`no answer within ${this.timeoutMs / 1000} s`));
      }, this.timeoutMs);
    });
    const work = (async () => this.decode(await this.read(file, abort.signal), file))();
    work.catch(() => {}); // (an answer after the timeout is dropped)
    let t: T;
    try {
      t = await Promise.race([work, late]);
      if (t.ix !== ix || t.iz !== iz) throw new Error(`${file} holds chunk ${t.ix}_${t.iz}`);
    } catch (err) {
      const count = failures + 1;
      this.failed.set(key, { count, retryAt: this.now() + retryDelayMs(count) });
      if (err instanceof ChunkUnavailable && err.key === key) throw err;
      const msg = err instanceof Error ? err.message : String(err), head = `${this.what} ${key}:`;
      throw new ChunkUnavailable(key, msg.startsWith(head) ? msg : `${head} ${msg}`, { cause: err });
    } finally {
      clearTimeout(timer);
    }
    this.failed.delete(key);
    return t;
  }

  /** The download of `key` in flight, if any (it resolves or fails as load does). */
  pending(key: string): Promise<T> | undefined {
    return this.loading.get(key);
  }

  /** Files whose last download failed: how often in a row, and when (now() clock) they are tried again. */
  failing(): ReadonlyMap<string, { count: number; retryAt: number }> {
    return this.failed;
  }
}

/**
 * The client's sim tiles (ChunkFiles: timeout, backoff, one request per key at a time), decoded by `decode` (the
 * worker). A tile that arrived but could not be built (unusable) enters the same backoff; its count grows with each
 * such failure in a row.
 */
export class ClientTileSource extends ChunkFiles<SimTile> implements TileSource {
  /** Builds in a row that failed per key (a download that succeeds does not reset it; one that builds is not reported). */
  private readonly unbuilt = new Map<string, number>();

  constructor(
    read: (file: string, signal: AbortSignal) => Promise<ArrayBuffer>, dir: ChunkDirectory, decode: DecodeTile,
    now: () => number = () => performance.now(), timeoutMs = TILE_TIMEOUT_MS,
  ) {
    super('sim tile', (e) => e.sim.file, read, dir, decode, now, timeoutMs);
  }

  load(key: string): Promise<SimTile> {
    return this.fetch(key);
  }

  /** The tile of `key` arrived but its chunk could not be built: a failure as a download's, with the backoff. */
  unusable(key: string): void {
    const count = (this.unbuilt.get(key) ?? 0) + 1;
    this.unbuilt.set(key, count);
    this.failed.set(key, { count, retryAt: this.now() + retryDelayMs(count) });
  }
}

const noObjects = (): TileObjects => ({ lamps: [], trees: [], parked: [], bikes: [], racks: [], shops: [], tramStops: [] });

/**
 * The objects files (obj_<ix>_<iz>.bin: what the client draws of a chunk it does not simulate), with the sim tiles'
 * download rules (ChunkFiles). They are small (median ≈ 0.4 KB, largest ≈ 9 KB), so they are decoded here, not in the worker. A chunk
 * without an objects file has none of those objects: it resolves at once with empty lists, nothing is asked.
 */
export class ClientObjectSource extends ChunkFiles<{ ix: number; iz: number; objects: TileObjects }> {
  constructor(read: (file: string, signal: AbortSignal) => Promise<ArrayBuffer>, dir: ChunkDirectory, now: () => number = () => performance.now(), timeoutMs = TILE_TIMEOUT_MS) {
    super('objects file', (e) => e.obj!.file, read, dir, async (buf, file) => decodeObjTile(buf, file), now, timeoutMs);
  }

  async load(key: string): Promise<TileObjects> {
    if (this.dir.entry(key)?.obj === null) return noObjects();
    return (await this.fetch(key)).objects;
  }
}

/** m: the simulation holds while the ground within this distance of the own figure is not loaded (see TileStreamer.groundAt). */
export const HOLD_MARGIN = GROUND_MARGIN;
/** ms per frame for building the chunks within the want distance ahead of time (see WorldSim.ensureAround). */
export const WANT_BUDGET_MS = 4;

/**
 * Keeps the simulation's tiles around the players (active 'players'): one ensureAround at a time, started every frame,
 * with a small budget for the want chunks; extra points (a teleport's target) stay loaded while focused. revision
 * counts chunk adds and removals (views that follow the loaded ground rebuild on a change).
 */
export class TileStreamer {
  revision = 0;
  /** The last ensure's error (a needed tile failed), null after one that succeeded. */
  error: unknown = null;
  /** ms each chunk took to build (colliders, field, objects), the newest last (at most 200), and chunks built so far (dev statistics). */
  readonly buildMs: number[] = [];
  built = 0;
  private busy = false;
  private readonly extra = new Map<number, XZ>();
  private nextFocus = 0;
  private followed: XZ | null = null;
  private waiters: { p: XZ; resolve: () => void; reject: (err: unknown) => void }[] = [];

  constructor(private readonly sim: WorldSim, private readonly budgetMs = WANT_BUDGET_MS) {
    const tw = sim.tiled;
    if (tw) {
      const inner = tw.onChunk;
      tw.onChunk = (key, added, tile) => {
        inner(key, added, tile);
        this.revision++;
      };
      const add = tw.addChunk.bind(tw);
      tw.addChunk = (tile) => {
        const t0 = performance.now();
        try {
          add(tile);
        } finally {
          this.buildMs.push(performance.now() - t0);
          this.built++;
          if (this.buildMs.length > 200) this.buildMs.shift();
        }
      };
    }
  }

  /**
   * A point the tiles follow besides the players, null for none: the dev free-fly camera, so that a flight loads the
   * ground as a helicopter would and T lands at once.
   */
  follow(p: XZ | null): void {
    this.followed = p && { x: p.x, z: p.z };
  }

  /**
   * Call every frame: the loaded set follows the players at once (WorldSim.updateAround: drops, adds what has arrived,
   * starts the missing fetches; nothing waits), and an ensure runs alongside, one at a time, to learn of failures.
   */
  update(): void {
    if (!this.sim.tiled) return;
    this.checkWaiters();
    const points = [...this.extra.values()];
    if (this.followed) points.push(this.followed);
    if (this.busy) {
      this.sim.updateAround(points, this.budgetMs);
      return;
    }
    this.busy = true;
    this.sim.ensureAround(points, this.budgetMs).then(
      () => { this.error = null; },
      (err: unknown) => { this.error = err; },
    ).finally(() => { this.busy = false; });
  }

  /** An ensure that starts now (after any running one); rejects if a needed tile failed. */
  settle(): Promise<void> {
    return this.sim.ensureAround([...this.extra.values(), ...(this.followed ? [this.followed] : [])], this.budgetMs);
  }

  /**
   * Resolves once the chunks needed around `p` are loaded (checked by update; focus p meanwhile), whatever else is
   * still loading, e.g. around a held figure; rejects when an ensure failed on one of them.
   */
  settleAt(p: XZ): Promise<void> {
    return new Promise((resolve, reject) => {
      this.waiters.push({ p: { x: p.x, z: p.z }, resolve, reject });
      this.checkWaiters();
    });
  }

  private checkWaiters(): void {
    const tw = this.sim.tiled;
    if (!tw || this.waiters.length === 0) return;
    const failed = failedKeys(this.error);
    this.waiters = this.waiters.filter((w) => {
      if (tw.ready([w.p])) w.resolve();
      else if (failed.size > 0 && tw.active.plan([w.p]).need.some((k) => failed.has(k))) w.reject(this.error);
      else return true;
      return false;
    });
  }

  /** Keeps the chunks around `p` loaded (as if a player stood there) until the returned function is called. */
  focus(p: XZ): () => void {
    const id = this.nextFocus++;
    this.extra.set(id, { x: p.x, z: p.z });
    return () => { this.extra.delete(id); };
  }

  /**
   * Whether every chunk within HOLD_MARGIN of (x, z) is loaded: where it is, a correction
   * replays its inputs (WorldSim.replay) and the prediction may step. (The first step after a chunk arrived does not
   * see its colliders in scene queries yet, the character controller and the wheel rays: Rapier updates its query
   * pipeline in the step. After a hold that can cost one tick of mismatch and a correction, as for addPlayer.)
   */
  groundAt(x: number, z: number): boolean {
    return this.sim.tiled?.ready([{ x, z }], HOLD_MARGIN) ?? true;
  }

  /** The chunks within HOLD_MARGIN of (x, z) that are not loaded: what a hold there waits for. */
  waitingAt(x: number, z: number): string[] {
    const tw = this.sim.tiled;
    return tw ? tw.dir.near(x, z, HOLD_MARGIN).filter((e) => !tw.loaded(e.key)).map((e) => e.key) : [];
  }
}

/**
 * The chunk keys an ensure error names, through its causes: the key of a ChunkUnavailable, or "sim tile <ix>_<iz>: …"
 * in a message (exact keys, 1_1 is not 1_10).
 */
export function failedKeys(err: unknown): Set<string> {
  const out = new Set<string>();
  for (let e = err, depth = 0; e && depth < 5; e = e instanceof Error ? e.cause : null, depth++) {
    if (e instanceof ChunkUnavailable) out.add(e.key);
    const msg = e instanceof Error ? e.message : String(e);
    for (const m of msg.matchAll(/sim tile (-?\d+_-?\d+)(?![\d_])/g)) out.add(m[1]!);
  }
  return out;
}

/**
 * Cars and bikes the simulation needs but does not hold (a correction into a car whose chunk this client never loaded,
 * a car the server streams from far away): their home tile is loaded (TiledWorld.tile: the same request as the chunk
 * loading's) and the entry adopted (CarPool.adopt, ParkedBikes.adopt); the next correction applies. One request per
 * object at a time; a tile in its backoff is not logged, an id that cannot be located once.
 */
export class Adopter {
  private readonly asked = new Set<string>();
  private readonly unknown = new Set<string>();

  constructor(private readonly sim: WorldSim) {}

  want(kind: 'car' | 'bike', id: number): Promise<void> {
    const tw = this.sim.tiled, pool = kind === 'car' ? this.sim.cars : this.sim.bikes, tag = `${kind}:${id}`;
    if (!tw || pool.has(id) || this.asked.has(tag) || this.unknown.has(tag)) return Promise.resolve();
    let at: { key: string; index: number };
    try {
      at = tw.dir.locate(kind, id);
    } catch (err) {
      this.unknown.add(tag);
      console.error(err);
      return Promise.resolve();
    }
    this.asked.add(tag);
    return tw.tile(at.key).then(
      (t) => adopt(this.sim, kind, id, t.objects, at.index),
      (err: unknown) => { if (!(err instanceof TileBackoff) && !(err instanceof Error && err.cause instanceof TileBackoff)) console.error(err); },
    ).finally(() => this.asked.delete(tag));
  }

  /** Everything sim.missing() names. */
  missing(m: { cars: readonly number[]; bikes: readonly number[] }): void {
    for (const c of m.cars) void this.want('car', c);
    for (const b of m.bikes) void this.want('bike', b);
  }
}

function adopt(sim: WorldSim, kind: 'car' | 'bike', id: number, o: TileObjects, index: number): void {
  if (kind === 'car') {
    const c = o.parked[index];
    if (c && !sim.cars.has(id)) sim.cars.adopt(id, c);
  } else {
    const b = o.bikes[index];
    if (b && !sim.bikes.has(id)) sim.bikes.adopt(id, b);
  }
}

/** The terrain height of the loaded tiles at (x, z); null where none is loaded (cosmetic callers skip then). */
export function groundOf(sim: WorldSim): (x: number, z: number) => number | null {
  const f = sim.tiled?.fields;
  if (!f) return () => null;
  return (x, z) => (f.covers(x, z) ? f.heightAt(x, z) : null);
}

/** m: a figure this far below the terrain is underground (a station, the tunnel). */
export const UNDERGROUND_DEPTH = 2.5;

/** Whether a point at height y is underground (1) or not (0); null where the ground is not loaded (keep the last value). */
export function undergroundAt(y: number, ground: number | null): 0 | 1 | null {
  return ground === null ? null : y < ground - UNDERGROUND_DEPTH ? 1 : 0;
}

/** s: the figure must have stood still this long before the notice shows (a short wait for a tile is not worth it). */
export const NOTICE_AFTER_S = 0.5;

/**
 * The notice while the simulation holds (heldS: for how long): loading, or, when one of the tiles the hold waits for
 * (waitingFor) failed, when it is tried again (retryAt on the now() clock of the source).
 */
export function groundNotice(heldS: number, failing: ReadonlyMap<string, { retryAt: number }>, nowMs: number, waitingFor: readonly string[]): string {
  if (heldS < NOTICE_AFTER_S) return '';
  let next = Infinity;
  for (const k of waitingFor) next = Math.min(next, failing.get(k)?.retryAt ?? Infinity);
  if (next === Infinity) return 'Umgebung lädt …';
  return `Umgebung konnte nicht geladen werden – neuer Versuch in ${Math.max(1, Math.ceil((next - nowMs) / 1000))} s`;
}

/**
 * The simulation the client starts with: the version 3 manifest, then (WorldSim.create, active 'players') the sim tiles
 * needed around the manifest's spawn and `start` (a ?cam link), the ones wanted around them fetched ahead; nothing of
 * the whole world. The needed chunks are built in one go. A needed tile that fails is tried again after its backoff
 * (ClientTileSource), onRetry(text) saying when (the hold's notice); an error that names no chunk rejects.
 * fetchFile: WorldFiles.fetch. now, sleep: the clock and the wait (tests).
 */
export async function loadTiledSim(
  fetchFile: (name: string, init?: { signal?: AbortSignal }) => Promise<Response>, start: XZ | undefined, decode: DecodeTile,
  opts: { onRetry?: (text: string) => void; now?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<{ sim: WorldSim; manifest: WorldManifestV3; dir: ChunkDirectory; source: ClientTileSource }> {
  const now = opts.now ?? (() => performance.now());
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const manifest = parseManifestV3(await (await fetchFile(MANIFEST_FILE)).json());
  const dir = new ChunkDirectory(manifest.chunks);
  const source = new ClientTileSource(fileReader(fetchFile), dir, decode, now);
  const retry = async (err: unknown): Promise<void> => {
    const keys = failedKeys(err);
    if (keys.size === 0) throw err;
    console.error(err);
    let next = Infinity;
    for (const k of keys) next = Math.min(next, source.failing().get(k)?.retryAt ?? Infinity);
    const wait = Number.isFinite(next) ? Math.max(0, next - now()) : retryDelayMs(1);
    opts.onRetry?.(groundNotice(Infinity, new Map([...keys].map((k) => [k, { retryAt: now() + wait }])), now(), [...keys]));
    await sleep(wait);
  };
  const sim = await WorldSim.create({ manifest, source }, { active: 'players', streamCity: start ? [start] : [], retry });
  opts.onRetry?.('');
  return { sim, manifest, dir, source };
}
