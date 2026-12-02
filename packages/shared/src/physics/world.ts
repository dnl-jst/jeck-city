import RAPIER from '@dimforge/rapier3d-compat';
import type { TerrainGrid } from '../assets/terrain';
import { SpatialGrid } from '../world/grid';
import { TUNING } from './tuning';

// The collision preparation lives in world/prepare.ts; kept importable from here.
export { COLLISION_TILE, MAX_PIECE_TRIANGLES, compactMesh, dropZeroAreaTriangles, splitDenseTiles, subdivideLargeTriangles, tileSteps, tileTriangles } from '../world/prepare';
export type { Piece, Tile } from '../world/prepare';

export type Rapier = typeof RAPIER;

/**
 * One Rapier world; the static city, terrain and boundary walls come per chunk from the sim tiles (TiledWorld). step()
 * advances exactly one fixed step (TUNING.world.dt).
 */
export type PhysicsWorld = {
  rapier: Rapier; world: RAPIER.World; step(): void;
  /**
   * The terrain heightfields (one per chunk: TerrainFields), and where the ground is open (stairwells down to the
   * underground, see Transit.openings): there, people and the camera ignore every heightfield (it cannot have holes).
   * isField is a plain lookup by handle (safe inside a query's predicate, where Collider methods throw "recursive
   * use"). area: the x/z square a field answers for (its chunk; the fields overlap beyond it).
   */
  terrain?: { isField(handle: number): boolean; open(x: number, z: number): boolean; area?(handle: number): Area | undefined };
  /**
   * A contact filter for step(): beforeStep runs right before world.step (after the onBeforeStep callbacks; Rapier
   * objects can be asked there, not inside the hooks), and the hooks are passed to it (TerrainFields: one owning field
   * per dynamic body).
   */
  contactFilter?: { beforeStep(): void; hooks: RAPIER.PhysicsHooks };
  /** Collider handles of the trains' floors (see Trains): walking people leave them out of the character controller. */
  trainFloors?: Set<number>;
};

/** The Rapier version this code is written for; must equal the dependency pinned in packages/shared/package.json. */
export const EXPECTED_RAPIER = '0.21.0';

let ready: Promise<void> | null = null;

/**
 * Loads the Rapier WASM once per process (memoised; safe to call from many places) and rejects if another
 * Rapier version got bundled: query-flag semantics differ between versions (in 0.12 EXCLUDE_KINEMATIC also
 * dropped fixed bodies, so wheel rays missed the ground), which would otherwise fail silently.
 */
export function initRapier(): Promise<void> {
  ready ??= RAPIER.init().then(() => {
    const v = RAPIER.version();
    if (v !== EXPECTED_RAPIER) throw new Error(`Rapier ${v} geladen, erwartet ${EXPECTED_RAPIER} – bitte node_modules neu installieren (npm ci)`);
  });
  return ready;
}

/**
 * Interaction groups (membership << 16 | filter). Bit layout:
 *   bit 0       the static city (keeps Rapier's default: member of all bits, collides with all)
 *   bit 1  0x02 street furniture (trees, lamps, bike rack hoops; see StreetProps, BikeRacks)
 *   bit 2  0x04 car chassis
 *   bit 3  0x08 people (walking capsules and their kinematic stand-ins)
 *   bit 4  0x10 bikes (ridden and parked)
 *   bit 8 0x100 parked bikes whose body was made at rest, locked until something moving touches them; they ignore each
 *               other (RESTING_BIKE_GROUPS, see ParkedBikes)
 * Cars ignore people in the solver (carHitsPeople handles that contact); everything else collides. A knocked-down
 * lamp only collides with the city and furniture (filter bits 0–1): no car body bulldozes it along, and no bike or
 * person is stopped by it; the wheel rays still roll over it.
 */
export const PROP_GROUPS = 0x0002_ffff;
export const LYING_PROP_GROUPS = 0x0002_0003;
/**
 * Car chassis: bit 2, ignores bit 3 (people), so a car never gets stopped by a person in the solver; the character
 * controller query still sees cars (it passes no groups), so a person cannot walk through one.
 */
export const CAR_GROUPS = 0x0004_fff7;
/** People (capsules and their kinematic stand-ins): bit 3, ignore cars (bit 2). */
export const CHARACTER_GROUPS = 0x0008_fffb;
/** Bikes (ridden and parked): bit 4, collide with everything. */
export const BIKE_GROUPS = 0x0010_ffff;
/** Train sections (kinematic): walls, roof and doors are bit 5, the floor bit 6 (people over it are carried along); both collide with everything. */
export const TRAIN_GROUPS = 0x0020_ffff;
export const TRAIN_FLOOR_GROUPS = 0x0040_ffff;
/**
 * The terrain heightfield: bits 0 and 7 only (the city's trimeshes keep Rapier's default, all bits). So a filter
 * without those two bits (OFF_TERRAIN) sees the city but not the terrain: what a car in a stairwell down to the
 * underground collides with (see PhysicsWorld.terrain; wheel rays take no predicate, only groups).
 */
export const TERRAIN_GROUPS = 0x0081_ffff;
export const OFF_TERRAIN = 0xff7e;

/**
 * Scene-query predicate for the static city: solid colliders on fixed bodies, plus dynamic bodies (other cars,
 * fallen lamps) if `withDynamic`, plus street furniture (trees, lamp posts) if `withProps`; never sensors, kinematic
 * bodies (characters) or `skip`. A predicate instead of QueryFilterFlags, whose meaning changed between Rapier versions.
 */
export function staticWorldFilter(withDynamic = false, skip?: RAPIER.RigidBody, withProps = false): (c: RAPIER.Collider) => boolean {
  return (c) => {
    if (c.isSensor()) return false;
    if (!withProps && c.collisionGroups() >>> 16 === PROP_GROUPS >>> 16) return false;
    const b = c.parent();
    if (!b) return true; // a collider without a body is static
    if (skip && b.handle === skip.handle) return false;
    return b.isFixed() || (withDynamic && b.isDynamic());
  };
}

/** Callbacks run right before every world.step() (vehicle controllers live here). */
const beforeStep = new WeakMap<PhysicsWorld, Set<() => void>>();

/** Registers fn to run before each step of pw; returns an unsubscribe function. */
export function onBeforeStep(pw: PhysicsWorld, fn: () => void): () => void {
  const set = beforeStep.get(pw)!;
  set.add(fn);
  return () => set.delete(fn);
}

/** Callbacks run right after every world.step() (a person carried along by the car they stand on). */
const afterStep = new WeakMap<PhysicsWorld, Set<() => void>>();

/** Registers fn to run after each step of pw; returns an unsubscribe function. */
export function onAfterStep(pw: PhysicsWorld, fn: () => void): () => void {
  const set = afterStep.get(pw)!;
  set.add(fn);
  return () => set.delete(fn);
}

/**
 * An empty world (gravity, the fixed step; nothing static in it: a TiledWorld adds the chunks' terrain, collision and
 * walls) with step() and its before/after callbacks.
 */
export async function createPhysicsWorld(): Promise<PhysicsWorld> {
  await initRapier();
  const world = new RAPIER.World({ x: 0, y: TUNING.world.gravity, z: 0 });
  world.timestep = TUNING.world.dt;
  skipSoftBodyRemap(world);
  // One empty step builds the broad phase, so ray casts and character queries work right away
  // (World.updateSceneQueries is declared in the typings but missing at runtime in 0.21.0).
  world.step();

  const hooks = new Set<() => void>(), after = new Set<() => void>();
  // (rapier.js 0.21 only passes physics hooks on when the step also gets an event queue; auto-drained, nothing reads it)
  let events: RAPIER.EventQueue | null = null;
  // (the queue is wasm memory of its own: freed with the world, whoever frees it)
  const freeWorld = world.free.bind(world);
  world.free = () => {
    events?.free();
    events = null;
    freeWorld();
  };
  const pw: PhysicsWorld = {
    rapier: RAPIER,
    world,
    step() {
      for (const fn of hooks) fn();
      const f = pw.contactFilter;
      if (f) {
        f.beforeStep();
        world.step((events ??= new RAPIER.EventQueue(true)), f.hooks);
      } else world.step();
      for (const fn of after) fn();
    },
  };
  beforeStep.set(pw, hooks);
  afterStep.set(pw, after);
  return pw;
}

/** A rectangle in x/z (world metres). */
export type Area = { x0: number; z0: number; x1: number; z1: number };

/**
 * rapier.js 0.21 ends every World.step with mapNewSoftBodies(): it walks every rigid-body and collider handle through
 * wasm→JS callbacks and filters both wrapper maps, to wrap the pieces soft-body tearing creates inside a step. With the
 * city's ~14k street props that bookkeeping cost ~4 ms per step, while the physics itself took ~0.03 ms. This world
 * has no soft bodies, so a step never creates or removes a body or collider; createRigidBody/createCollider and the
 * remove calls keep the wrapper maps up to date themselves. The remap therefore only runs while soft bodies exist.
 */
function skipSoftBodyRemap(world: RAPIER.World): void {
  const remap = world.mapNewSoftBodies.bind(world);
  world.mapNewSoftBodies = () => {
    if (world.softBodies.len() > 0) remap();
  };
}

/** Hears of rigid bodies changed from outside a step: see watchBodies. */
export type BodyWatcher = { touched(handle: number): void; removed?(handle: number): void };

/** Per world: the bodies at rest (see restAt), by handle, with what wakes each, and where they are (they do not move). */
const RESTING = new WeakMap<PhysicsWorld, { wake: Map<number, () => void>; grid: SpatialGrid<number> }>();
/** m: a mover looks for bodies at rest only with one this near (x/z): more than any mover's half size plus its step. */
const REST_LOOK = 40;

/**
 * Registers body `handle` as one at rest: made for a parked car or bike because someone came near, locked by its pool
 * until something moving comes to it. Before every step (a replay's too), every awake body that is neither fixed nor at
 * rest calls `wake` of the resting bodies within its reach (the box around its colliders, grown by twice its step at its
 * speed plus 0.3 m):
 * so the lock is gone before the contact, and a car driving into a parked one shoves it as before. Bodies at rest do
 * not wake each other (cars and bikes parked close, overlapping in the tiles). The pool calls unrest when it unlocks or
 * removes the body.
 */
export function restAt(pw: PhysicsWorld, handle: number, wake: () => void, at: { x: number; z: number }): void {
  let r = RESTING.get(pw);
  if (!r) {
    const { wake: map, grid } = (r = { wake: new Map<number, () => void>(), grid: new SpatialGrid<number>(32) });
    RESTING.set(pw, r);
    onBeforeStep(pw, () => {
      if (map.size === 0) return;
      const due: number[] = [];
      pw.world.forEachActiveRigidBody((b) => {
        if (b.isFixed() || map.has(b.handle)) return;
        const t = b.translation();
        if (grid.near(t.x, t.z, REST_LOOK).length === 0) return; // (most movers: nothing at rest anywhere near)
        const box = boxOf(b), v = b.linvel(), m = 2 * TUNING.world.dt * Math.hypot(v.x, v.y, v.z) + 0.3;
        const centre = { x: (box.x0 + box.x1) / 2, y: (box.y0 + box.y1) / 2, z: (box.z0 + box.z1) / 2 };
        const half = { x: (box.x1 - box.x0) / 2 + m, y: (box.y1 - box.y0) / 2 + m, z: (box.z1 - box.z0) / 2 + m };
        pw.world.collidersWithAabbIntersectingAabb(centre, half, (c) => {
          const o = c.parent();
          if (o && map.has(o.handle) && o.handle !== b.handle) due.push(o.handle);
          return true;
        });
      });
      for (const h of due) map.get(h)?.();
    });
  }
  r.wake.set(handle, wake);
  r.grid.set(handle, at.x, at.z);
}

/** Body `handle` is no longer at rest (unlocked or removed; see restAt). */
export function unrest(pw: PhysicsWorld, handle: number): void {
  const r = RESTING.get(pw);
  r?.wake.delete(handle);
  r?.grid.delete(handle);
}

/**
 * The axis-aligned box around body `b`'s colliders: a cuboid by its rotated half extents (exact), a ball, capsule,
 * cylinder or cone by a sphere around its centre, any other shape by a 2 m sphere.
 */
function boxOf(b: RAPIER.RigidBody): { x0: number; x1: number; y0: number; y1: number; z0: number; z1: number } {
  const box = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity, z0: Infinity, z1: -Infinity };
  const S = RAPIER.ShapeType;
  for (let k = 0; k < b.numColliders(); k++) {
    const c = b.collider(k), p = c.translation(), type = c.shapeType();
    let ex: number, ey: number, ez: number;
    if (type === S.Cuboid || type === S.RoundCuboid) {
      const h = c.halfExtents()!, q = c.rotation();
      // |R| · h, R the rotation matrix of q
      const { x, y, z, w } = q;
      const r = [
        [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
        [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
        [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
      ];
      [ex, ey, ez] = r.map((row) => Math.abs(row[0]!) * h.x + Math.abs(row[1]!) * h.y + Math.abs(row[2]!) * h.z) as [number, number, number];
    } else {
      const s = type === S.Ball ? c.radius() : type === S.Capsule || type === S.Cylinder || type === S.Cone ? c.halfHeight() + c.radius() : 2;
      ex = ey = ez = s;
    }
    box.x0 = Math.min(box.x0, p.x - ex); box.x1 = Math.max(box.x1, p.x + ex);
    box.y0 = Math.min(box.y0, p.y - ey); box.y1 = Math.max(box.y1, p.y + ey);
    box.z0 = Math.min(box.z0, p.z - ez); box.z1 = Math.max(box.z1, p.z + ez);
  }
  if (box.x0 > box.x1) { const t = b.translation(); return { x0: t.x, x1: t.x, y0: t.y, y1: t.y, z0: t.z, z1: t.z }; }
  return box;
}

const WATCHERS = new WeakMap<RAPIER.World, Set<BodyWatcher>>();
/** RawRigidBodySet methods that can move, wake, put to sleep or retype a body (all take its handle first). */
const TOUCHING = /^rb(Set|Apply|AddForce|AddTorque|WakeUp|Sleep|Reset|Lock|Enable)/;
/**
 * The RawRigidBodySet methods watchBodies relies on (rapier.js 0.21's names): the ones RigidBody's setters for pose,
 * velocity, type, kinematic targets, enabling, waking and sleeping call, and creation and removal. A rapier.js that
 * renamed any of them would silently stop the watch: watchBodies throws instead.
 */
export const WATCHED_RAW_METHODS: readonly string[] = [
  'rbSetTranslation', 'rbSetRotation', 'rbSetLinvel', 'rbSetAngvel', 'rbSetBodyType', 'rbSetNextKinematicTranslation',
  'rbSetNextKinematicRotation', 'rbSetEnabled', 'rbWakeUp', 'rbSleep', 'createRigidBody', 'remove',
];

/**
 * Tells `w` about every rigid body of `world` that is created (touched, with its new handle), removed, or changed by
 * a call between steps that can move it, wake it, put it to sleep or change its type (touched): what a pass over the
 * active set alone cannot see (Rapier puts a woken or new body into its active set only during the next step). Works
 * on the world's one RawRigidBodySet, through which every RigidBody method calls into wasm (instance overrides, as
 * skipSoftBodyRemap). Returns the unsubscribe.
 */
export function watchBodies(world: RAPIER.World, w: BodyWatcher): () => void {
  let all = WATCHERS.get(world);
  if (!all) {
    const set = (all = new Set());
    WATCHERS.set(world, set);
    type Fn = (h: number, ...a: unknown[]) => unknown;
    const raw = world.bodies.raw as unknown as Record<string, Fn>;
    const missing = WATCHED_RAW_METHODS.filter((n) => typeof raw[n] !== 'function');
    if (missing.length > 0) throw new Error(`watchBodies: rapier.js's RawRigidBodySet has no ${missing.join(', ')} (renamed in this rapier version?)`);
    for (const name of Object.getOwnPropertyNames(Object.getPrototypeOf(raw))) {
      if (!TOUCHING.test(name) || typeof raw[name] !== 'function') continue;
      const f = raw[name].bind(raw);
      raw[name] = (h, ...a) => {
        for (const x of set) x.touched(h);
        return f(h, ...a);
      };
    }
    const create = (raw.createRigidBody as (...a: unknown[]) => number).bind(raw);
    raw.createRigidBody = (...a: unknown[]) => {
      const h = create(...a);
      for (const x of set) x.touched(h);
      return h;
    };
    const remove = raw.remove!.bind(raw);
    raw.remove = (h, ...a) => {
      for (const x of set) x.removed?.(h);
      return remove(h, ...a);
    };
  }
  all.add(w);
  return () => all.delete(w);
}

/**
 * Rapier heightfield for the grid. Rapier wants an (nrows+1)×(ncols+1) matrix in column-major order, matrix rows along
 * local z and columns along local x, nrows/ncols being cell counts; the field spans ±scale/2 around the collider
 * translation, so it is placed at the grid centre. Verified against heightAt by the 'heightfield matches heightAt' test.
 * (TerrainFields builds one per chunk; the pipeline one per chunk world.)
 */
export function terrainCollider(t: TerrainGrid): RAPIER.ColliderDesc {
  const { cols, rows } = t;
  if (cols < 2 || rows < 2) throw new Error('terrain: grid needs at least 2×2 points');
  const h = new Float32Array(cols * rows);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) h[c * rows + r] = t.heights[r * cols + c]!;
  return RAPIER.ColliderDesc.heightfield(rows - 1, cols - 1, h, { x: cols - 1, y: 1, z: rows - 1 }, RAPIER.HeightFieldFlags.FIX_INTERNAL_EDGES)
    .setCollisionGroups(TERRAIN_GROUPS)
    .setTranslation(t.x0 + (cols - 1) / 2, 0, t.z0 + (rows - 1) / 2);
}

/**
 * The wall along boundary edge (x0, z0)–(x1, z1): a cuboid boundaryWallThickness thick from `bottom` up `height`
 * (len ≥ 1e-6), half a thickness longer at each end (closes the gaps at corners).
 */
export function boundaryWall(x0: number, z0: number, x1: number, z1: number, bottom: number, height: number): RAPIER.ColliderDesc {
  const t = TUNING.world.boundaryWallThickness;
  const len = Math.hypot(x1 - x0, z1 - z0);
  const a = Math.atan2(x1 - x0, z1 - z0); // rotation about +y that maps local +z onto the edge
  return RAPIER.ColliderDesc.cuboid(t / 2, height / 2, len / 2 + t / 2)
    .setTranslation((x0 + x1) / 2, bottom + height / 2, (z0 + z1) / 2)
    .setRotation({ x: 0, y: Math.sin(a / 2), z: 0, w: Math.cos(a / 2) });
}

/** Returns a function that yields to the event loop once `ms` have passed since the last yield (never without ms). */
export function timeSlicer(ms?: number): () => Promise<void> {
  if (ms === undefined) return async () => {};
  let last = performance.now();
  return async () => {
    if (performance.now() - last < ms) return;
    await new Promise((r) => setTimeout(r, 0));
    last = performance.now();
  };
}
