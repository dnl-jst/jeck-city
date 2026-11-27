import type RAPIER from '@dimforge/rapier3d-compat';
import { CHUNK_SIZE, chunkKey, type WorldManifestV3 } from '../assets/manifest';
import { heightAt, type TerrainGrid } from '../assets/terrain';
import { TUNING } from '../physics/tuning';
import { boundaryWall, type PhysicsWorld } from '../physics/world';
import { ActiveSet, type ActiveDistances } from './active';
import { ChunkDirectory } from './directory';
import { TerrainFields } from './fields';
import { compactMesh } from './prepare';
import type { SimTile } from './simtile';
import type { TileSource } from './source';

type XZ = { x: number; z: number };
/** The part of a boundary edge inside one chunk; y0/y1 interpolated between the manifest's ring heights. */
type Segment = { x0: number; y0: number; z0: number; x1: number; y1: number; z1: number };
/** A loaded chunk: its colliders (pieces and walls; the tile itself is not kept, the pools copy its objects). */
type Loaded = { ix: number; iz: number; colliders: RAPIER.Collider[] };

/** Tiles fetched at once by loadAll. */
const LOAD_ALL_PARALLEL = 8;

/**
 * The world as sim tiles, one per CHUNK_SIZE chunk of the version 3 manifest's directory, added and removed while the
 * simulation runs. A loaded chunk has its terrain field (TerrainFields), its collision pieces as trimesh colliders (as
 * CityTiles builds them) and the boundary walls along its part of the ring; its objects belong to whoever listens to
 * onChunk (the pools). Nothing here is sized by the world: only loaded chunks hold anything.
 */
export class TiledWorld {
  readonly dir: ChunkDirectory;
  readonly fields: TerrainFields;
  readonly active: ActiveSet;
  /** Called after a chunk was added (with its tile) and before one is removed (its physics still there). */
  onChunk: (key: string, added: boolean, tile?: SimTile) => void = () => {};
  /** The fixed body all pieces and walls belong to. */
  private readonly body: RAPIER.RigidBody;
  private readonly chunks = new Map<string, Loaded>();
  /** Per chunk key, the boundary ring's parts inside it. */
  private readonly walls = new Map<string, Segment[]>();
  /** Tiles being fetched, and want tiles fetched but not added yet (see ensure). */
  private readonly fetching = new Map<string, Promise<SimTile>>();
  private readonly fetched = new Map<string, SimTile>();
  /** ensure() calls run one after the other. */
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(private readonly pw: PhysicsWorld, manifest: WorldManifestV3, private readonly source: TileSource, distances?: ActiveDistances) {
    this.dir = new ChunkDirectory(manifest.chunks);
    this.active = new ActiveSet(this.dir, distances);
    this.fields = new TerrainFields(pw, { openings: manifest.transit?.openings });
    this.body = pw.world.createRigidBody(pw.rapier.RigidBodyDesc.fixed());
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
   */
  addChunk(tile: SimTile): void {
    const key = `${tile.ix}_${tile.iz}`;
    if (this.chunks.has(key)) throw new Error(`tiled world: chunk ${key} is already loaded`);
    const e = this.dir.entry(key), o = tile.objects;
    if (!e) throw new Error(`tiled world: chunk ${key} is not in the directory`);
    if (o.parked.length !== e.cars || o.bikes.length !== e.bikes || o.lamps.length !== e.lamps) {
      throw new Error(`tiled world: chunk ${key}'s tile has ${o.parked.length}/${o.bikes.length}/${o.lamps.length} cars/bikes/lamps, the directory ${e.cars}/${e.bikes}/${e.lamps}`);
    }
    const { rapier: R, world } = this.pw;
    const colliders: RAPIER.Collider[] = [];
    try {
      this.fields.add(tile.ix, tile.iz, tile.terrain);
      if (tile.pieces.length > 0) {
        const scratch = new Int32Array(tile.vertices.length / 3).fill(-1);
        for (const p of tile.pieces) {
          const mesh = compactMesh(tile.vertices, p.idx, scratch);
          // (as CityTiles.build: the same collider for the same triangles)
          colliders.push(world.createCollider(R.ColliderDesc.trimesh(mesh.vertices, mesh.indices, R.TriMeshFlags.DELETE_DEGENERATE_TRIANGLES), this.body));
        }
      }
      for (const s of this.walls.get(key) ?? []) {
        const { bottom, height } = wallSpan(s, tile.terrain);
        colliders.push(world.createCollider(boundaryWall(s.x0, s.z0, s.x1, s.z1, bottom, height), this.body));
      }
    } catch (err) {
      // never half a chunk: take out what was built
      for (const c of colliders) world.removeCollider(c, false);
      this.fields.remove(tile.ix, tile.iz);
      throw new Error(`tiled world: chunk ${key}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    this.chunks.set(key, { ix: tile.ix, iz: tile.iz, colliders });
    this.fetched.delete(key);
    this.onChunk(key, true, tile);
  }

  /** Removes chunk `key` (onChunk first, then its colliders and field); no-op if it is not loaded. */
  removeChunk(key: string): void {
    const c = this.chunks.get(key);
    if (!c) return;
    this.onChunk(key, false);
    for (const col of c.colliders) this.pw.world.removeCollider(col, false);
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
   * Brings the loaded set to `points`: drops chunks beyond the drop distance of all of them, loads every chunk within
   * the need distance completely before it resolves, and of those within the want distance starts fetching the
   * missing tiles in the background and adds the ones already fetched, nearest first, while budgetMs last. Rejects,
   * naming the chunk, if a needed tile fails to load; every other chunk is then loaded or not, never half. Calls run
   * one after the other.
   */
  ensure(points: readonly XZ[], budgetMs: number): Promise<void> {
    const pts = points.map((p) => ({ x: p.x, z: p.z }));
    const run = this.queue.then(() => this.ensureNow(pts, budgetMs));
    this.queue = run.catch(() => {});
    return run;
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

  private async ensureNow(points: readonly XZ[], budgetMs: number): Promise<void> {
    const plan = this.active.plan(points, this.chunks.keys());
    for (const k of plan.drop) this.removeChunk(k);
    const keep = new Set([...plan.need, ...plan.want]);
    for (const k of [...this.fetched.keys()]) if (!keep.has(k)) this.fetched.delete(k);

    const missing = plan.need.filter((k) => !this.chunks.has(k));
    const got = await Promise.allSettled(missing.map((k) => this.fetched.get(k) ?? this.fetch(k)));
    let failed: unknown = null;
    got.forEach((r, i) => {
      const key = missing[i]!;
      if (r.status === 'rejected') failed ??= r.reason;
      else if (!this.chunks.has(key)) {
        // (one bad tile must not keep the other needed ones out)
        try {
          this.addChunk(r.value);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          failed ??= msg.includes(key) ? err : new Error(`sim tile ${key}: ${msg}`, { cause: err });
        }
      }
    });

    const t0 = performance.now();
    for (const k of plan.want) {
      if (this.chunks.has(k)) continue;
      const t = this.fetched.get(k);
      if (!t) {
        if (!this.fetching.has(k)) this.fetch(k).then((x) => { if (!this.chunks.has(k)) this.fetched.set(k, x); }, () => {}); // (retried by the next call)
      } else if (performance.now() - t0 < budgetMs) this.addChunk(t);
    }
    if (failed !== null) throw failed;
  }

  /** Chunk `key`'s tile from the source (one fetch per key at a time); the error names the chunk. */
  private fetch(key: string): Promise<SimTile> {
    let p = this.fetching.get(key);
    if (!p) {
      p = this.source.load(key).then(
        (t) => {
          if (`${t.ix}_${t.iz}` !== key) throw new Error(`sim tile ${key}: the source gave chunk ${t.ix}_${t.iz}`);
          return t;
        },
        (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          throw msg.includes(key) ? err : new Error(`sim tile ${key}: ${msg}`, { cause: err });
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
