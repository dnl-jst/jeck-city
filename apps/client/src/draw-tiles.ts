import type { ChunkDirectory, ChunkEntry, TileObjects } from '@nn/shared';
import type { DecodeTile } from './sim-tiles';

/** What the views need of the chunk directory: lookups by key and by place, never a scan of every chunk. */
export type ChunkIndex = Pick<ChunkDirectory, 'near' | 'entry' | 'firstId' | 'locate'>;

/** s: a decoded tile's objects no drawn chunk holds are kept this long (the GLB of a sim chunk may come a little later). */
export const UNHELD_KEEP_S = 30;

/**
 * The objects of the drawn chunks (lamps, trees, racks, tram stops, shop signs; cars and bikes for what the sim does
 * not hold): every sim tile the client decodes passes through `tap` (the simulation's own downloads), and a chunk that
 * is drawn but not simulated gets its objects file (`attach`: ClientObjectSource, a few KB instead of the whole tile;
 * it holds no parked cars and bikes, the views draw those from the simulation's pools). A chunk whose sim tile the
 * simulation is fetching waits for that tile instead. Only the objects are kept, never a tile's terrain or collision.
 *
 * WorldLoader decides what is drawn: `show` when a chunk's GLB is in the scene and its objects are here, `hide` when it
 * unloads. Lookups by place go through the directory's grid (`near`), never over every chunk.
 */
export class DrawTiles {
  /** Objects of the chunks drawn now. */
  readonly drawn = new Map<string, TileObjects>();
  /** Incremented when `drawn` changes. */
  revision = 0;
  /** Decoded objects by chunk (drawn or not yet), and when they were last wanted (ms, now()). */
  private readonly cache = new Map<string, { o: TileObjects; at: number }>();
  /** Loads waiting for a chunk's objects. */
  private readonly waiting = new Map<string, Promise<TileObjects>>();
  private readonly resolvers = new Map<string, { resolve: (o: TileObjects) => void; reject: (e: unknown) => void }>();
  private objects: { load(key: string): Promise<TileObjects> } | null = null;
  private simLoading: (key: string) => Promise<unknown> | undefined = () => undefined;

  constructor(readonly dir: ChunkIndex, private readonly now: () => number = () => performance.now()) {}

  /** `decode` that records the objects of every tile it decodes (pass it to the simulation's tile source). */
  tap(decode: DecodeTile): DecodeTile {
    return async (buf, file) => {
      const t = await decode(buf, file);
      this.offer(`${t.ix}_${t.iz}`, t.objects);
      return t;
    };
  }

  /** Objects of chunk `key` decoded elsewhere: kept, and handed to a load waiting for them. */
  offer(key: string, o: TileObjects): void {
    this.cache.set(key, { o, at: this.now() });
    const r = this.resolvers.get(key);
    if (r) {
      this.resolvers.delete(key);
      this.waiting.delete(key);
      r.resolve(o);
    }
  }

  /**
   * From now on chunks not decoded yet get their objects from `objects` (ClientObjectSource: the objects files), except
   * while `simLoading(key)` gives the simulation's download of the chunk's sim tile (ClientTileSource.pending): then
   * its decode (tap) brings them, and the objects file is asked for only if that download fails. Loads that waited for
   * this start now.
   */
  attach(objects: { load(key: string): Promise<TileObjects> }, simLoading: (key: string) => Promise<unknown> | undefined = () => undefined): void {
    this.objects = objects;
    this.simLoading = simLoading;
    for (const key of [...this.resolvers.keys()]) this.fetch(key);
  }

  /** The objects of chunk `key`: decoded already, or fetched (once at a time); rejects if its objects file fails. */
  load(key: string): Promise<TileObjects> {
    const c = this.cache.get(key);
    if (c) {
      c.at = this.now();
      return Promise.resolve(c.o);
    }
    let p = this.waiting.get(key);
    if (!p) {
      p = new Promise<TileObjects>((resolve, reject) => this.resolvers.set(key, { resolve, reject }));
      this.waiting.set(key, p);
      if (this.objects) this.fetch(key);
    }
    return p;
  }

  private fetch(key: string): void {
    const sim = this.simLoading(key);
    if (sim) {
      // (the tapped decode offers the objects before this resolves; still waiting after it: fetch them)
      sim.then(() => { if (this.resolvers.has(key)) this.fetchObjects(key); }, () => { if (this.resolvers.has(key)) this.fetchObjects(key); });
      return;
    }
    this.fetchObjects(key);
  }

  private fetchObjects(key: string): void {
    this.objects!.load(key).then(
      // (a sim tile decoded meanwhile was offered already and answered the load: keep its fuller objects, with the cars and bikes)
      (o) => { if (!this.cache.has(key)) this.offer(key, o); },
      (err: unknown) => {
        const r = this.resolvers.get(key);
        this.resolvers.delete(key);
        this.waiting.delete(key);
        r?.reject(err);
      },
    );
  }

  /** Chunk `key` is drawn with objects `o`. */
  show(key: string, o: TileObjects): void {
    if (this.drawn.get(key) === o) return;
    this.drawn.set(key, o);
    this.revision++;
  }

  /** Chunk `key` is no longer drawn. */
  hide(key: string): void {
    if (this.drawn.delete(key)) this.revision++;
    const c = this.cache.get(key);
    if (c) c.at = this.now();
  }

  /** Forgets decoded objects that no drawn chunk holds and nobody asked for in UNHELD_KEEP_S. */
  prune(): void {
    const old = this.now() - UNHELD_KEEP_S * 1000;
    for (const [key, c] of this.cache) if (!this.drawn.has(key) && c.at < old) this.cache.delete(key);
  }

  /** Chunks kept (drawn or not): a dev statistic. */
  get kept(): number {
    return this.cache.size;
  }

  /** The drawn chunks within `radius` of (x, z) (their 200 m squares), with their objects: one directory grid lookup. */
  near(x: number, z: number, radius: number): { e: ChunkEntry; o: TileObjects }[] {
    const out: { e: ChunkEntry; o: TileObjects }[] = [];
    for (const e of this.dir.near(x, z, radius)) {
      const o = this.drawn.get(e.key);
      if (o) out.push({ e, o });
    }
    return out;
  }

  /** A parked car or bike as its tile has it, if its chunk's objects are here (the type and colour of one the sim does not hold). */
  object(kind: 'car', id: number): TileObjects['parked'][number] | undefined;
  object(kind: 'bike', id: number): TileObjects['bikes'][number] | undefined;
  object(kind: 'car' | 'bike', id: number): TileObjects['parked'][number] | TileObjects['bikes'][number] | undefined {
    let at: { key: string; index: number };
    try {
      at = this.dir.locate(kind, id);
    } catch {
      return undefined;
    }
    const o = this.drawn.get(at.key) ?? this.cache.get(at.key)?.o;
    return kind === 'car' ? o?.parked[at.index] : o?.bikes[at.index];
  }
}

/** The tram stop nearest to (x, z) within `radius` among the drawn chunks, with its distance; null if there is none. */
export function nearestStop(tiles: Pick<DrawTiles, 'near'>, x: number, z: number, radius = STOP_SEARCH): { x: number; z: number; dist: number } | null {
  let best: { x: number; z: number; dist: number } | null = null;
  for (const { o } of tiles.near(x, z, radius)) {
    for (const st of o.tramStops) {
      const dist = Math.hypot(st.x - x, st.z - z);
      if (dist <= radius && (!best || dist < best.dist)) best = { x: st.x, z: st.z, dist };
    }
  }
  return best;
}

/** m: tram stops farther away do not matter (the tram bell rings within 80 m of one, cues.ts). */
export const STOP_SEARCH = 100;
