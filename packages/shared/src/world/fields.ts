import type RAPIER from '@dimforge/rapier3d-compat';
import { CHUNK_SIZE } from '../assets/manifest';
import { heightAt, terrainNormal, type TerrainGrid } from '../assets/terrain';
import { removeFixedBody, terrainCollider, watchBodies, type Area, type PhysicsWorld } from '../physics/world';
import { openingTest } from '../transit';

/**
 * A dynamic body keeps its field until its origin (b.translation()) is this far (m) beyond that field's chunk. With
 * TERRAIN_RING (8 m) of overlap, a body whose parts reach up to 5 m from its origin stays on its own field's samples
 * (a transporter about 3 m; the seam test pins the pair). Two reach further: a lying lamp (origin at the foot of its
 * 6 m post) and the helicopter (tail 6.8 m behind its origin) can put a part up to 9–9.8 m past the line, 1–1.8 m
 * beyond the owning field's ring. That part has no terrain contact there (the other field's contacts are filtered
 * out): a lamp's tip or the tail sinks into the ground or rests on the body's other parts until the owner switches.
 * Server and client run the same rule, so this only adds to the documented owner noise; the ring stays 8 m.
 */
export const FIELD_HYSTERESIS = 3;

/**
 * A chunk's field: its heightfield collider on a fixed body of its own (none without terrain). One body per field: in
 * rapier 0.21 adding or removing a collider on a fixed body wakes every body resting on that body's other colliders,
 * so a body shared by all fields would wake every resting car and bike on each chunk load or unload anywhere.
 */
type Field = { ix: number; iz: number; grid: TerrainGrid; collider: RAPIER.Collider | null; body: RAPIER.RigidBody | null };

/** Numeric chunk key (|ix|, |iz| < 32768: ±6500 km). */
const slot = (ix: number, iz: number): number => (ix + 32768) * 65536 + (iz + 32768);
const name = (ix: number, iz: number): string => `${ix}_${iz}`;
/** Whether grid g's samples reach (x, z) (its closed extent; false without a cell). */
const within = (g: TerrainGrid, x: number, z: number): boolean =>
  g.cols >= 2 && g.rows >= 2 && x >= g.x0 && x <= g.x0 + g.cols - 1 && z >= g.z0 && z <= g.z0 + g.rows - 1;

/**
 * The terrain as one heightfield per CHUNK_SIZE chunk, added and removed as chunks load (a sim tile's terrain: the
 * chunk's cells plus TERRAIN_RING on every side, clipped to the world's grid). The fields overlap by the ring, so a
 * body touching the ground across a chunk line meets one field's inner triangles, not two fields' boundary edges.
 * In the overlap the triangles exist twice, so every dynamic body gets contacts with one field only: the one of the
 * chunk its centre is in, switching FIELD_HYSTERESIS m past the chunk line (a contact-pair hook; the seam test shows
 * this drives like one whole-world field). Kinematic movers (people, ridden bikes) and wheel rays use scene queries,
 * which see both fields there; that stays within the noise floor.
 *
 * Heights and normals come from the tile that owns the point (the chunk containing it, Math.floor(x / CHUNK_SIZE)),
 * not from a ring, so two tiles never disagree; a point in a chunk not loaded, or beyond its tile's grid (clipped at the
 * terrain's edge, or 0 × 0), throws (covers() asks without throwing).
 *
 * Sets pw.terrain (every field counts for the stairwell exemption) and pw.contactFilter; a world has either this or
 * createPhysicsWorld's one whole-grid heightfield, not both.
 */
export class TerrainFields {
  private readonly byChunk = new Map<number, Field>();
  private readonly byHandle = new Map<number, Field>();
  /**
   * Body handle → its field's collider handle, kept from step to step (the hysteresis needs the last owner). The owner
   * is history, not state of the simulation: it is in no snapshot, so a client and the server may pick different owners
   * for a body within FIELD_HYSTERESIS of a chunk line, where both candidate fields hold the same samples (the ring).
   */
  private readonly owner = new Map<number, number>();
  /**
   * Bodies the next owner pass looks at besides the active set: created, woken, moved or retyped from outside a step
   * since the last pass (watchBodies), and those whose owning field was removed.
   */
  private pending = new Set<number>();
  /** Dynamic bodies without an owner (their chunk has no field): looked at every pass, as a field may come. */
  private readonly orphans = new Set<number>();
  private readonly seen = new Set<number>();
  /** Bodies the last owner pass looked at (diagnostics, tests). */
  visited = 0;

  constructor(private readonly pw: PhysicsWorld, opts: { openings?: readonly (readonly number[])[] } = {}) {
    if (pw.terrain || pw.contactFilter) throw new Error('terrain fields: the world already has a terrain');
    const R = pw.rapier;
    watchBodies(pw.world, {
      touched: (h) => this.pending.add(h),
      removed: (h) => {
        this.owner.delete(h);
        this.pending.delete(h);
        this.orphans.delete(h);
      },
    });
    const open = opts.openings?.length ? openingTest(opts.openings) : () => false;
    pw.terrain = { isField: (h) => this.byHandle.has(h), open, area: (h) => this.area(h) };
    const { COMPUTE_IMPULSE, EMPTY } = R.SolverFlags;
    pw.contactFilter = {
      beforeStep: () => this.assignOwners(),
      hooks: {
        // (only pairs with a field reach here: only fields have the hook flag. No Rapier calls in here: "recursive use")
        filterContactPair: (c1, c2, b1, b2) => {
          const first = this.byHandle.has(c1);
          if (!first && !this.byHandle.has(c2)) return COMPUTE_IMPULSE;
          const o = this.owner.get(first ? b2 : b1);
          return o === undefined || o === (first ? c1 : c2) ? COMPUTE_IMPULSE : EMPTY;
        },
        filterIntersectionPair: () => true,
      },
    };
  }

  /** Adds chunk (ix, iz) with its tile's terrain (no field if it has fewer than 2 × 2 samples). Throws if it is loaded. */
  add(ix: number, iz: number, terrain: TerrainGrid): void {
    const k = slot(ix, iz);
    if (this.byChunk.has(k)) throw new Error(`terrain fields: chunk ${name(ix, iz)} is already loaded`);
    const R = this.pw.rapier;
    const body = terrain.cols >= 2 && terrain.rows >= 2 ? this.pw.world.createRigidBody(R.RigidBodyDesc.fixed()) : null;
    let collider: RAPIER.Collider | null = null;
    try {
      if (body) collider = this.pw.world.createCollider(terrainCollider(terrain).setActiveHooks(R.ActiveHooks.FILTER_CONTACT_PAIRS), body);
    } catch (err) {
      // (nothing of the chunk is recorded yet, so no remove() would find the body: take it out here)
      removeFixedBody(this.pw, body!);
      throw err;
    }
    const f: Field = { ix, iz, grid: terrain, collider, body };
    this.byChunk.set(k, f);
    if (collider) this.byHandle.set(collider.handle, f);
  }

  /** Removes chunk (ix, iz)'s field (no-op if it is not loaded). Bodies it owned get a new owner before the next step. */
  remove(ix: number, iz: number): void {
    const k = slot(ix, iz), f = this.byChunk.get(k);
    if (!f) return;
    this.byChunk.delete(k);
    if (f.collider) {
      const h = f.collider.handle;
      this.byHandle.delete(h);
      removeFixedBody(this.pw, f.body!); // (its collider with it)
      for (const [b, o] of this.owner) if (o === h) this.pending.add(b);
    }
  }

  has(ix: number, iz: number): boolean {
    return this.byChunk.has(slot(ix, iz));
  }

  /** Whether heightAt(x, z) answers: the chunk of (x, z) is loaded and its tile's grid reaches (x, z). */
  covers(x: number, z: number): boolean {
    const f = this.byChunk.get(slot(Math.floor(x / CHUNK_SIZE), Math.floor(z / CHUNK_SIZE)));
    return !!f && within(f.grid, x, z);
  }

  /**
   * The terrain of the tile that owns (x, z): its chunk's. Throws, naming the chunk, if that is not loaded, or its
   * grid does not reach (x, z): a tile clipped at the terrain's edge, or one without terrain (0 × 0). Never clamps.
   */
  gridAt(x: number, z: number): TerrainGrid {
    const ix = Math.floor(x / CHUNK_SIZE), iz = Math.floor(z / CHUNK_SIZE);
    const f = this.byChunk.get(slot(ix, iz));
    if (!f) throw new Error(`terrain: chunk ${name(ix, iz)} is not loaded (at ${x}, ${z})`);
    if (f.grid.cols === 0 || f.grid.rows === 0) throw new Error(`terrain: chunk ${name(ix, iz)} has no terrain (at ${x}, ${z})`);
    if (!within(f.grid, x, z)) throw new Error(`terrain: (${x}, ${z}) is outside chunk ${name(ix, iz)}'s terrain`);
    return f.grid;
  }

  /** Terrain height at (x, z) as heightAt on the whole grid (the owning tile holds the cell's far samples in its ring). */
  heightAt(x: number, z: number): number {
    return heightAt(this.gridAt(x, z), x, z);
  }

  /** Unit normal of the terrain triangle under (x, z), as terrainNormal on the whole grid. */
  normalAt(x: number, z: number): { x: number; y: number; z: number } {
    return terrainNormal(this.gridAt(x, z), x, z);
  }

  /** The collider handle of the field that owns dynamic body `body` (as of the last step), or undefined (tests, debugging). */
  ownerOf(body: number): number | undefined {
    return this.owner.get(body);
  }

  /** The chunk square field handle h answers for (undefined if h is no field). */
  private area(h: number): Area | undefined {
    const f = this.byHandle.get(h);
    return f && { x0: f.ix * CHUNK_SIZE, z0: f.iz * CHUNK_SIZE, x1: (f.ix + 1) * CHUNK_SIZE, z1: (f.iz + 1) * CHUNK_SIZE };
  }

  /**
   * Works out the owning field of every dynamic body that may need a new one, right before the step (inside it Rapier
   * objects cannot be asked), with the same result as a pass over every body: one asleep keeps its owner while that
   * field exists, any other gets the field of its chunk (the last owner kept within FIELD_HYSTERESIS), none if that
   * chunk has no field (it then meets every field; as do bodies created after this ran, for their first step).
   * Looked at: the active set (awake at the end of the last step), the bodies touched from outside a step since (new,
   * woken, moved or retyped: Rapier adds them to the active set only in the next step), those whose owning field was
   * removed, and those without an owner. Every other body is asleep, unmoved and keeps a field that exists, or is not
   * dynamic and has no entry: the pass would leave it as it is.
   */
  private assignOwners(): void {
    const look = this.pending;
    this.pending = new Set();
    for (const h of this.orphans) look.add(h);
    if (this.byHandle.size === 0) {
      // no field: no owners; what would get one keeps waiting for the first field
      this.owner.clear();
      this.pw.world.forEachActiveRigidBody((b) => { look.add(b.handle); });
      this.pending = look;
      this.visited = 0;
      return;
    }
    const seen = this.seen;
    seen.clear();
    const visit = (b: RAPIER.RigidBody) => {
      const h = b.handle;
      if (seen.has(h)) return;
      seen.add(h);
      if (!b.isDynamic()) {
        this.owner.delete(h);
        this.orphans.delete(h);
        return;
      }
      const o = this.owner.get(h);
      const lf = o === undefined ? undefined : this.byHandle.get(o);
      if (lf && b.isSleeping()) {
        this.orphans.delete(h);
        return;
      }
      const p = b.translation();
      if (lf) {
        // the last owner stays while the centre is within FIELD_HYSTERESIS of its chunk
        const dx = Math.max(lf.ix * CHUNK_SIZE - p.x, 0, p.x - (lf.ix + 1) * CHUNK_SIZE), dz = Math.max(lf.iz * CHUNK_SIZE - p.z, 0, p.z - (lf.iz + 1) * CHUNK_SIZE);
        if (Math.max(dx, dz) <= FIELD_HYSTERESIS) {
          this.orphans.delete(h);
          return;
        }
      }
      const c = this.byChunk.get(slot(Math.floor(p.x / CHUNK_SIZE), Math.floor(p.z / CHUNK_SIZE)))?.collider;
      if (c) {
        this.owner.set(h, c.handle);
        this.orphans.delete(h);
      } else {
        this.owner.delete(h);
        this.orphans.add(h);
      }
    };
    this.pw.world.forEachActiveRigidBody(visit);
    for (const h of look) {
      const b = this.pw.world.getRigidBody(h);
      if (b) visit(b);
      else {
        this.owner.delete(h);
        this.orphans.delete(h);
      }
    }
    this.visited = seen.size;
  }
}
