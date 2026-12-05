import type RAPIER from '@dimforge/rapier3d-compat';
import { CHUNK_SIZE, chunkKey, type WorldManifestV3 } from '../assets/manifest';
import { heightAt, type TerrainGrid } from '../assets/terrain';
import { TUNING } from '../physics/tuning';
import { boundaryWall, removeBody, type PhysicsWorld } from '../physics/world';
import { ActiveSet, type ActiveDistances } from './active';
import { ChunkDirectory } from './directory';
import { TerrainFields } from './fields';
import { compactMesh } from './prepare';
import type { SimTile } from './simtile';
import { ChunkUnavailable, chunkUnavailable, type TileSource } from './source';

type XZ = { x: number; z: number };
/** The part of a boundary edge inside one chunk; y0/y1 interpolated between the manifest's ring heights. */
type Segment = { x0: number; y0: number; z0: number; x1: number; y1: number; z1: number };
/** A loaded chunk: its colliders (pieces and walls; the tile itself is not kept, the pools copy its objects). */
/**
 * A loaded chunk: its pieces and walls on a fixed body of its own (null if it has neither). One body per chunk, not one
 * for all: in rapier 0.21 adding or removing a collider on a fixed body wakes every body resting on that body's other
 * colliders, so a shared body would wake every resting car, bike and lamp on each chunk load or unload anywhere.
 */
type Loaded = { ix: number; iz: number; body: RAPIER.RigidBody | null };

/** Tiles fetched at once by loadAll. */
const LOAD_ALL_PARALLEL = 8;

/**
 * How an update paces its work (the server, every tick; the client's updates go without). urgent: the points whose
 * need chunks must be complete when the call returns, whatever it costs (the players being simulated): a tile that has
 * not arrived is read through TileSource.loadNow, a chunk under construction is finished. Everything else is done
 * within the call's budget: the need chunks of the other points (a join or teleport target, waiting in whenReady)
 * first, then the want chunks, both built a piece at a time; then the drops (at least one per call). With no points at
 * all every chunk is dropped.
 */
export type Pace = { urgent: readonly XZ[] };

/** A chunk built a piece at a time (paced): its colliders so far, disabled until the chunk is complete. */
type Build = { tile: SimTile; body: RAPIER.RigidBody | null; colliders: RAPIER.Collider[]; scratch: Int32Array<ArrayBuffer> | null };

/**
 * ms after which a chunk that failed (paced) is tried again: after the 1st, 2nd, 3rd failure, then the last one again.
 * The disk is local: quicker than the client's 5/15/45 s, but never every tick.
 */
export const RETRY_MS: readonly number[] = [1000, 3000, 10_000];
/** m: a paced update plans again (ActiveSet.plan) only once one of its points has moved this far, or the points changed. */
export const REPLAN_M = 8;

/** The plan of the last paced update (see REPLAN_M), with the points it was made for. */
type Planned = { pts: XZ[]; urgentPts: XZ[]; need: string[]; want: string[]; urgent: string[]; drop: string[]; keep: Set<string> };

/** A whenReady call: its need chunks, settled by a later paced update. */
type Waiter = { need: string[]; resolve: () => void; reject: (err: unknown) => void };

/**
 * The world as sim tiles, one per CHUNK_SIZE chunk of the version 3 manifest's directory, added and removed while the
 * simulation runs. A loaded chunk has its terrain field (TerrainFields), its collision pieces as trimesh colliders (as
 * the server built them before the tiles) and the boundary walls along its part of the ring; its objects belong to whoever listens to
 * onChunk (the pools). Nothing here is sized by the world: only loaded chunks hold anything.
 */
export class TiledWorld {
  readonly dir: ChunkDirectory;
  readonly fields: TerrainFields;
  readonly active: ActiveSet;
  /** Called after a chunk was added (with its tile) and before one is removed (its physics still there). */
  onChunk: (key: string, added: boolean, tile?: SimTile) => void = () => {};
  private readonly chunks = new Map<string, Loaded>();
  /** Per chunk key, the boundary ring's parts inside it. */
  private readonly walls = new Map<string, Segment[]>();
  /** Tiles being fetched (one fetch per key at a time), and tiles fetched but not added yet (see update). */
  private readonly fetching = new Map<string, Promise<SimTile>>();
  private readonly fetched = new Map<string, SimTile>();
  /** Needed tiles whose chunk could not be built (addChunk threw), until an ensure asks for them again. */
  private readonly broken = new Map<string, unknown>();
  /** The points of the newest update or ensure: what is needed now. */
  private points: XZ[] = [];
  /** Chunks under construction (paced updates), by key. */
  private readonly building = new Map<string, Build>();
  private waiters: Waiter[] = [];
  /**
   * Paced updates: need chunks of urgent points that were not complete at the call (needBuilds), and of those the
   * ones whose tile had to be read inside the call (syncReads). Both stay 0 while the want ring keeps ahead of the players.
   */
  readonly stats = { syncReads: 0, needBuilds: 0 };
  /** The clock the budgets are measured with (ms; tests replace it). */
  now: () => number = () => performance.now();
  /**
   * A chunk failed to load or to build in a paced update, or its removal threw: once per failure period (retries
   * that fail again stay quiet; see RETRY_MS).
   */
  onFail: (key: string, err: unknown) => void = () => {};
  /** A chunk that failed (onFail) was loaded after all. */
  onRecover: (key: string) => void = () => {};
  /** Paced: per failing chunk, its failures in a row, when it is tried again (now() ms), and whether its tile had arrived. */
  private readonly failures = new Map<string, { count: number; retryAt: number; built: boolean }>();
  /** Chunks whose removal threw (a listener): left loaded, not tried again. */
  private readonly undroppable = new Set<string>();
  private planned: Planned | null = null;
  /** The need chunks of the last paced update's urgent points that it could not complete (see unready). */
  private unreadyKeys: string[] = [];

  private constructor(private readonly pw: PhysicsWorld, manifest: WorldManifestV3, private readonly source: TileSource, distances?: ActiveDistances) {
    this.dir = new ChunkDirectory(manifest.chunks);
    this.active = new ActiveSet(this.dir, distances);
    this.fields = new TerrainFields(pw, { openings: manifest.transit?.openings });
    for (const s of ringSegments(manifest.boundary)) {
      const key = chunkKey((s.x0 + s.x1) / 2, (s.z0 + s.z1) / 2);
      let list = this.walls.get(key);
      if (!list) this.walls.set(key, (list = []));
      list.push(s);
    }
  }

  /**
   * An empty tiled world in pw (which must have no terrain of its own: createPhysicsWorld without a grid). distances:
   * of the active set (default need 160, want 260, drop 400 m).
   */
  static create(pw: PhysicsWorld, manifest: WorldManifestV3, source: TileSource, distances?: ActiveDistances): TiledWorld {
    return new TiledWorld(pw, manifest, source, distances);
  }

  /**
   * Adds chunk (tile.ix, tile.iz): field, pieces, walls, then onChunk. Throws, before adding anything, if it is loaded,
   * not in the directory, or its tile holds other numbers of cars, bikes or lamps than the directory says (the ids).
   * A failure while building, onChunk included, takes out what was added (onChunk(key, false) for the listener's part)
   * and throws a ChunkUnavailable for the key.
   */
  addChunk(tile: SimTile): void {
    const key = this.check(tile);
    this.cancel(key);
    const { rapier: R, world } = this.pw;
    const walls = this.walls.get(key) ?? [];
    let body: RAPIER.RigidBody | null = null;
    let field = false;
    try {
      this.fields.add(tile.ix, tile.iz, tile.terrain);
      field = true;
      if (tile.pieces.length + walls.length > 0) body = world.createRigidBody(R.RigidBodyDesc.fixed());
      if (tile.pieces.length > 0) {
        const scratch = new Int32Array(tile.vertices.length / 3).fill(-1);
        for (const p of tile.pieces) {
          const mesh = compactMesh(tile.vertices, p.idx, scratch);
          // (the same collider for the same triangles on client and server)
          world.createCollider(R.ColliderDesc.trimesh(mesh.vertices, mesh.indices, R.TriMeshFlags.DELETE_DEGENERATE_TRIANGLES), body!);
        }
      }
      for (const s of walls) {
        const { bottom, height } = wallSpan(s, tile.terrain);
        world.createCollider(boundaryWall(s.x0, s.z0, s.x1, s.z1, bottom, height), body!);
      }
      this.chunks.set(key, { ix: tile.ix, iz: tile.iz, body });
      this.onChunk(key, true, tile);
    } catch (err) {
      // never half a chunk: take out what was built, and what the listener took (its physics still there, as on removal)
      if (this.chunks.delete(key)) {
        try {
          this.onChunk(key, false);
        } catch (undo) {
          console.error(`tiled world: chunk ${key}: rolling back its objects failed`, undo);
        }
      }
      if (body) removeBody(this.pw, body); // (its colliders with it)
      if (field) this.fields.remove(tile.ix, tile.iz); // (only the field this call added)
      throw new ChunkUnavailable(key, `tiled world: chunk ${key}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    this.fetched.delete(key);
    this.recovered(key);
  }

  /** Chunk `key` is loaded: a failure period it had is over. */
  private recovered(key: string): void {
    if (this.failures.delete(key)) this.onRecover(key);
  }

  /** Number of chunks failing now (paced: broken and waiting for their retry, or being retried). */
  failing(): number {
    return this.failures.size;
  }

  /**
   * The need chunks of the last paced update's urgent points that are still not loaded (a tile that failed and waits
   * for its retry): a player whose need ring has one of them stands at the edge of missing ground.
   */
  unready(): readonly string[] {
    return this.unreadyKeys;
  }

  /** The key of `tile`; throws if it is loaded, not in the directory, or holds other numbers of objects than the directory says. */
  private check(tile: SimTile): string {
    const key = `${tile.ix}_${tile.iz}`;
    if (this.chunks.has(key)) throw new Error(`tiled world: chunk ${key} is already loaded`);
    const e = this.dir.entry(key), o = tile.objects;
    if (!e) throw new Error(`tiled world: chunk ${key} is not in the directory`);
    if (o.parked.length !== e.cars || o.bikes.length !== e.bikes || o.lamps.length !== e.lamps) {
      throw new Error(`tiled world: chunk ${key}'s tile has ${o.parked.length}/${o.bikes.length}/${o.lamps.length} cars/bikes/lamps, the directory ${e.cars}/${e.bikes}/${e.lamps}`);
    }
    return key;
  }

  /**
   * One unit of a paced build of chunk `key` (whose tile has passed check): the next collision piece as a disabled
   * collider, or, once every piece is there, the rest at once: the field, the walls, the pieces enabled, onChunk. Until
   * then nothing of the chunk takes part in a step or a scene query, and loaded() is false. True once complete. A
   * failure takes out what was built and throws a ChunkUnavailable for the key (as addChunk).
   */
  private buildStep(key: string, b: Build): boolean {
    const { rapier: R, world } = this.pw, t = b.tile;
    let field = false;
    try {
      const walls = this.walls.get(key) ?? [];
      if (!b.body && t.pieces.length + walls.length > 0) b.body = world.createRigidBody(R.RigidBodyDesc.fixed());
      if (b.colliders.length < t.pieces.length) {
        b.scratch ??= new Int32Array(t.vertices.length / 3).fill(-1);
        const mesh = compactMesh(t.vertices, t.pieces[b.colliders.length]!.idx, b.scratch);
        b.colliders.push(world.createCollider(R.ColliderDesc.trimesh(mesh.vertices, mesh.indices, R.TriMeshFlags.DELETE_DEGENERATE_TRIANGLES).setEnabled(false), b.body!));
        return false;
      }
      this.building.delete(key);
      this.fields.add(t.ix, t.iz, t.terrain);
      field = true;
      for (const s of walls) {
        const { bottom, height } = wallSpan(s, t.terrain);
        b.colliders.push(world.createCollider(boundaryWall(s.x0, s.z0, s.x1, s.z1, bottom, height), b.body!));
      }
      for (const c of b.colliders) c.setEnabled(true);
      this.chunks.set(key, { ix: t.ix, iz: t.iz, body: b.body });
      this.onChunk(key, true, t);
      this.recovered(key);
      return true;
    } catch (err) {
      this.building.delete(key);
      if (this.chunks.delete(key)) {
        try {
          this.onChunk(key, false);
        } catch (undo) {
          console.error(`tiled world: chunk ${key}: rolling back its objects failed`, undo);
        }
      }
      if (b.body) removeBody(this.pw, b.body); // (its colliders with it)
      if (field) this.fields.remove(t.ix, t.iz);
      throw new ChunkUnavailable(key, `tiled world: chunk ${key}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
  }

  /** Takes out chunk `key`'s paced build in progress, if any (its disabled colliders). */
  private cancel(key: string): void {
    const b = this.building.get(key);
    if (!b) return;
    this.building.delete(key);
    if (b.body) removeBody(this.pw, b.body); // (its disabled pieces with it)
  }

  /** Removes chunk `key` (onChunk first, then its colliders and field); no-op if it is not loaded. A build in progress is taken out. */
  removeChunk(key: string): void {
    this.cancel(key);
    const c = this.chunks.get(key);
    if (!c) return;
    this.onChunk(key, false);
    if (c.body) removeBody(this.pw, c.body); // (its pieces and walls with it)
    this.fields.remove(c.ix, c.iz);
    this.chunks.delete(key);
  }

  loaded(key: string): boolean {
    return this.chunks.has(key);
  }

  /** Whether the chunk containing (x, z) is loaded (it may have no terrain: see fields.covers). */
  loadedAt(x: number, z: number): boolean {
    return this.chunks.has(chunkKey(x, z));
  }

  /** Keys of the loaded chunks. */
  keys(): string[] {
    return [...this.chunks.keys()];
  }

  /** Whether every chunk within the need distance (or `within` m) of `points` is loaded. */
  ready(points: readonly XZ[], within?: number): boolean {
    if (within === undefined) return this.active.plan(points).need.every((k) => this.chunks.has(k));
    return points.every((p) => this.dir.near(p.x, p.z, within).every((e) => this.chunks.has(e.key)));
  }

  /**
   * Brings the loaded set to `points`, at once and without waiting: drops the chunks beyond the drop distance of all of
   * them, adds every needed chunk whose tile has arrived (in plan order) and, while budgetMs last, the wanted ones
   * nearest first, and starts fetching the missing tiles of both. Tiles arriving later are added by a later call. A
   * newer call replaces the points of an older one: nothing waits on tiles that are no longer needed.
   */
  update(points: readonly XZ[], budgetMs: number, pace?: Pace): void {
    this.points = points.map((p) => ({ x: p.x, z: p.z }));
    if (pace) this.paced(budgetMs, pace);
    else this.apply(budgetMs);
  }

  /**
   * Resolves once every chunk within the need distance of `points` is loaded, as later paced updates build them (the
   * caller keeps `points` among the update's points meanwhile); rejects, naming the chunk, if one of them fails to load
   * or to build. A chunk that failed before is tried again. `signal`: aborting it gives up the wait (rejects with its
   * reason; nothing is kept for it).
   */
  whenReady(points: readonly XZ[], signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const need = this.active.plan(points).need.filter((k) => !this.chunks.has(k));
    if (need.length === 0) return Promise.resolve();
    for (const k of need) this.broken.delete(k); // (asked for again)
    return new Promise((resolve, reject) => {
      const w: Waiter = { need, resolve, reject };
      this.waiters.push(w);
      signal?.addEventListener('abort', () => {
        const before = this.waiters.length;
        this.waiters = this.waiters.filter((x) => x !== w);
        if (this.waiters.length < before) reject(signal.reason); // (not settled yet)
      }, { once: true });
    });
  }

  /**
   * update(points, budgetMs), then resolves once every chunk within the need distance of `points` is loaded, or no
   * longer needed by a newer call. Rejects, naming the chunk, if one of them failed to load or to build; every other
   * chunk is then loaded or not, never half. Calls do not wait on each other: a slow tile delays only the calls that
   * need it, and a later call's requests start at once.
   */
  async ensure(points: readonly XZ[], budgetMs: number): Promise<void> {
    const mine = this.active.plan(points).need.filter((k) => !this.chunks.has(k));
    for (const k of mine) this.broken.delete(k); // (asked for again: fetched and built anew)
    this.update(points, budgetMs);
    const got = await Promise.allSettled(mine.map((k) => this.fetching.get(k) ?? Promise.resolve()));
    this.apply(0);
    // (a chunk a newer call no longer needs is not waited for: its failure is not this call's)
    const needed = new Set(this.active.plan(this.points).need);
    let failed: unknown = null;
    got.forEach((r, i) => {
      const k = mine[i]!;
      if (this.chunks.has(k) || !needed.has(k) || failed !== null) return;
      if (r.status === 'rejected') failed = r.reason;
      else if (this.broken.has(k)) failed = this.broken.get(k);
    });
    if (failed !== null) throw failed;
  }

  /** Loads every chunk of the directory (the server: active 'all'), adding them in directory order. slice: lets others run between tiles. */
  async loadAll(slice?: () => Promise<void>): Promise<void> {
    const keys = this.dir.chunks.map((e) => e.key).filter((k) => !this.chunks.has(k));
    for (let i = 0; i < keys.length; i += LOAD_ALL_PARALLEL) {
      const batch = keys.slice(i, i + LOAD_ALL_PARALLEL);
      const tiles = await Promise.all(batch.map((k) => this.fetch(k)));
      for (const t of tiles) {
        if (!this.chunks.has(`${t.ix}_${t.iz}`)) this.addChunk(t);
        await slice?.();
      }
    }
  }

  /** Resolves once no tile fetch is running (tests). */
  async settled(): Promise<void> {
    while (this.fetching.size > 0) await Promise.allSettled([...this.fetching.values()]);
  }

  /** See Pace: one paced update for the newest points. */
  private paced(budgetMs: number, pace: Pace): void {
    const t0 = this.now(), end = t0 + budgetMs;
    const plan = this.replan(pace);
    const keep = plan.keep;
    for (const k of [...this.fetched.keys()]) if (!keep.has(k)) this.fetched.delete(k);
    for (const k of [...this.broken.keys()]) if (!keep.has(k)) this.broken.delete(k);
    for (const k of [...this.failures.keys()]) if (!keep.has(k)) this.failures.delete(k); // (a new period if it comes back)
    for (const k of [...this.building.keys()]) if (!keep.has(k)) this.cancel(k);
    // failed chunks whose retry is due are tried again (RETRY_MS)
    for (const [k, f] of this.failures) if (f.retryAt <= t0) this.broken.delete(k);
    // the players' surroundings: complete now
    for (const k of plan.urgent) {
      if (this.chunks.has(k) || this.broken.has(k)) continue;
      this.stats.needBuilds++;
      const b = this.building.get(k);
      if (b) {
        this.guard(k, () => { while (!this.buildStep(k, b)); });
        continue;
      }
      let t = this.fetched.get(k);
      if (!t && this.source.loadNow) {
        this.stats.syncReads++;
        try {
          t = this.source.loadNow(k);
        } catch (err) {
          this.fail(k, chunkUnavailable(k, err), false);
          continue;
        }
      }
      if (t) this.guard(k, () => this.addChunk(t));
      else if (!this.fetching.has(k)) this.fetchPaced(k);
    }
    this.unreadyKeys = plan.urgent.filter((k) => !this.chunks.has(k));
    // the rest a piece at a time while the budget lasts: other need chunks first, then the wanted ones nearest first
    for (const list of [plan.need, plan.want]) {
      for (const k of list) {
        if (this.chunks.has(k) || this.broken.has(k)) continue;
        const b = this.building.get(k), t = b ? null : this.fetched.get(k);
        if (!b && !t) {
          if (!this.fetching.has(k)) this.fetchPaced(k);
          continue;
        }
        if (this.now() >= end) continue; // (out of time: only fetches are started)
        if (t) {
          this.fetched.delete(k);
          if (!this.guard(k, () => this.check(t))) continue;
          this.building.set(k, { tile: t, body: null, colliders: [], scratch: null });
        }
        const job = this.building.get(k)!;
        this.guard(k, () => { while (!this.buildStep(k, job) && this.now() < end); });
      }
    }
    // beyond the drop distance of every point (with no points at all: everything), paced
    let dropped = 0;
    for (const k of this.points.length === 0 ? [...this.chunks.keys()] : plan.drop) {
      if (!this.chunks.has(k) || this.undroppable.has(k)) continue;
      if (dropped > 0 && this.now() >= end) break;
      dropped++;
      try {
        this.removeChunk(k);
      } catch (err) {
        // (a listener threw: the chunk stays loaded, and the room ticks on)
        this.undroppable.add(k);
        this.onFail(k, chunkUnavailable(k, err));
      }
    }
    this.settleWaiters();
  }

  /**
   * The plan for the newest points and pace.urgent: the last one while no point has moved REPLAN_M or more since it
   * was made and the points are the same in number. (The need ring then reaches at least need − REPLAN_M m around
   * every point, far beyond GROUND_MARGIN; chunks loaded since are within want, so none of them is due to be dropped.)
   */
  private replan(pace: Pace): Planned {
    const p = this.planned, pts = this.points, up = pace.urgent;
    const moved = (a: readonly XZ[], b: readonly XZ[]) => a.length !== b.length || a.some((q, i) => Math.hypot(q.x - b[i]!.x, q.z - b[i]!.z) >= REPLAN_M);
    if (p && !moved(pts, p.pts) && !moved(up, p.urgentPts)) return p;
    const plan = this.active.plan(pts, this.chunks.keys());
    const urgent = up.length > 0 ? this.active.plan(up).need : [];
    return (this.planned = {
      pts: pts.map((q) => ({ x: q.x, z: q.z })), urgentPts: up.map((q) => ({ x: q.x, z: q.z })),
      need: plan.need, want: plan.want, urgent, drop: plan.drop, keep: new Set([...plan.need, ...plan.want]),
    });
  }

  /** Runs `f` for chunk `key`; a failure marks the chunk broken (see fail). False if it threw. */
  private guard(key: string, f: () => unknown): boolean {
    try {
      f();
      return true;
    } catch (err) {
      this.fail(key, chunkUnavailable(key, err));
      return false;
    }
  }

  /**
   * Chunk `key` failed (paced): not tried again before its retry (RETRY_MS) or until asked for (whenReady); onFail hears
   * of it once per failure period, the source each time its tile could not be built (`built`: it arrived).
   */
  private fail(key: string, err: ChunkUnavailable, built = true): void {
    this.fetched.delete(key);
    this.cancel(key);
    this.broken.set(key, err);
    const count = (this.failures.get(key)?.count ?? 0) + 1;
    this.failures.set(key, { count, retryAt: this.now() + RETRY_MS[Math.min(count, RETRY_MS.length) - 1]!, built });
    if (built) this.source.unusable?.(key, err);
    if (count === 1) this.onFail(key, err);
  }

  /**
   * Starts fetching `key` for a paced update: a failure marks it broken (no fetch per tick for a tile that is not there),
   * unless the chunk was loaded meanwhile (read at once for a player) or is no longer planned.
   */
  private fetchPaced(key: string): void {
    this.fetch(key).catch((err: unknown) => {
      if (!this.chunks.has(key) && this.planned?.keep.has(key) === true) this.fail(key, chunkUnavailable(key, err), false);
    });
  }

  /** Resolves the whenReady calls whose chunks are loaded, rejects those with a broken one. */
  private settleWaiters(): void {
    if (this.waiters.length === 0) return;
    this.waiters = this.waiters.filter((w) => {
      const bad = w.need.find((k) => !this.chunks.has(k) && this.broken.has(k));
      if (bad !== undefined) w.reject(this.broken.get(bad));
      else if (w.need.every((k) => this.chunks.has(k))) w.resolve();
      else return true;
      return false;
    });
  }

  /** See update: the plan for the newest points, applied now (adds run here only, one after the other, in plan order). */
  private apply(budgetMs: number): void {
    const plan = this.active.plan(this.points, this.chunks.keys());
    for (const k of plan.drop) this.removeChunk(k);
    const keep = new Set([...plan.need, ...plan.want]);
    for (const k of [...this.fetched.keys()]) if (!keep.has(k)) this.fetched.delete(k);
    for (const k of [...this.broken.keys()]) if (!keep.has(k)) this.broken.delete(k);
    for (const k of [...this.building.keys()]) if (!keep.has(k)) this.cancel(k);
    for (const k of plan.need) {
      if (this.chunks.has(k) || this.broken.has(k)) continue;
      const t = this.fetched.get(k) ?? this.building.get(k)?.tile;
      if (t) this.build(k, t);
      else if (!this.fetching.has(k)) this.fetch(k).catch(() => {}); // (its error reaches the ensure calls that need it)
    }
    const t0 = this.now();
    for (const k of plan.want) {
      if (this.chunks.has(k) || this.broken.has(k)) continue;
      const t = this.fetched.get(k) ?? this.building.get(k)?.tile;
      if (!t) {
        if (!this.fetching.has(k)) this.fetch(k).catch(() => {}); // (retried by a later call)
      } else if (this.now() - t0 < budgetMs) this.build(k, t);
    }
    this.settleWaiters();
  }

  /**
   * addChunk; a tile that cannot be built is dropped and its error (a ChunkUnavailable for the key) kept for the ensure
   * calls (one bad tile must not keep the others out); the source hears of it (TileSource.unusable: its backoff).
   */
  private build(key: string, t: SimTile): void {
    try {
      this.addChunk(t);
    } catch (err) {
      this.fetched.delete(key);
      const e = chunkUnavailable(key, err);
      this.broken.set(key, e);
      this.source.unusable?.(key, e);
    }
  }

  /**
   * Chunk `key`'s tile, shared with the loading (one fetch per key at a time; the client's adopter loads objects of
   * chunks it does not need through this); the error names the chunk.
   */
  tile(key: string): Promise<SimTile> {
    return this.fetching.get(key) ?? this.fetch(key);
  }

  /** Chunk `key`'s tile from the source (one fetch per key at a time); the error names the chunk. */
  private fetch(key: string): Promise<SimTile> {
    let p = this.fetching.get(key);
    if (!p) {
      p = this.source.load(key).then(
        (t) => {
          if (`${t.ix}_${t.iz}` !== key) throw new ChunkUnavailable(key, `sim tile ${key}: the source gave chunk ${t.ix}_${t.iz}`);
          if (!this.chunks.has(key) && !this.building.has(key)) this.fetched.set(key, t); // (added by the next update that needs it)
          // (a chunk whose earlier fetch failed: this tile is good, the next update builds it)
          if (this.failures.get(key)?.built === false) this.broken.delete(key);
          return t;
        },
        (err: unknown) => {
          throw chunkUnavailable(key, err);
        },
      ).finally(() => this.fetching.delete(key));
      this.fetching.set(key, p);
    }
    return p;
  }
}

/** The boundary ring (closed: the last point connects to the first) cut at every chunk line. */
function ringSegments(ring: readonly (readonly [number, number, number])[]): Segment[] {
  const out: Segment[] = [];
  for (let i = 0; i < ring.length; i++) {
    const [x0, y0, z0] = ring[i]!, [x1, y1, z1] = ring[(i + 1) % ring.length]!;
    if (Math.hypot(x1 - x0, z1 - z0) < 1e-6) continue; // repeated closing point
    const ts = [0, 1];
    const cuts = (a: number, b: number) => {
      for (let k = Math.floor(Math.min(a, b) / CHUNK_SIZE) + 1; k * CHUNK_SIZE < Math.max(a, b); k++) ts.push((k * CHUNK_SIZE - a) / (b - a));
    };
    cuts(x0, x1);
    cuts(z0, z1);
    ts.sort((a, b) => a - b);
    const at = (t: number) => [x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, z0 + (z1 - z0) * t] as const;
    for (let k = 0; k + 1 < ts.length; k++) {
      const [ax, ay, az] = at(ts[k]!), [bx, by, bz] = at(ts[k + 1]!);
      if (Math.hypot(bx - ax, bz - az) < 1e-6) continue;
      out.push({ x0: ax, y0: ay, z0: az, x1: bx, y1: by, z1: bz });
    }
  }
  return out;
}

/**
 * A wall segment reaches from 1 m below the lowest ground along it (sampled every 1 m) to boundarySkyHeight above the
 * highest, as createPhysicsWorld's walls do on the whole grid. Ground: the tile's terrain where its grid reaches, else
 * the ring's own heights.
 */
function wallSpan(s: Segment, g: TerrainGrid): { bottom: number; height: number } {
  const len = Math.hypot(s.x1 - s.x0, s.z1 - s.z0), steps = Math.max(1, Math.ceil(len));
  const inside = (x: number, z: number) => g.cols >= 2 && g.rows >= 2 && x >= g.x0 && x <= g.x0 + g.cols - 1 && z >= g.z0 && z <= g.z0 + g.rows - 1;
  let lo = Infinity, hi = -Infinity;
  for (let k = 0; k <= steps; k++) {
    const f = k / steps, x = s.x0 + (s.x1 - s.x0) * f, z = s.z0 + (s.z1 - s.z0) * f;
    const y = inside(x, z) ? heightAt(g, x, z) : s.y0 + (s.y1 - s.y0) * f;
    lo = Math.min(lo, y);
    hi = Math.max(hi, y);
  }
  return { bottom: lo - 1, height: TUNING.world.boundarySkyHeight + (hi - lo) + 1 };
}
