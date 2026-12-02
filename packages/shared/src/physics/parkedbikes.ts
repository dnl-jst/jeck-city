import type RAPIER from '@dimforge/rapier3d-compat';
import { SortedIds, SpatialGrid } from '../world/grid';
import type { TileObjects } from '../world/simtile';
import { RiddenBike, bikeColliderRadius } from './bike';
import { BIKE_SPECS, BIKE_TYPES, type BikeType } from './biketypes';
import { TUNING } from './tuning';
import { BIKE_GROUPS, CAR_GROUPS, onBeforeStep, PROP_GROUPS, staticWorldFilter, type PhysicsWorld } from './world';

/**
 * Ground under the wheels (y) and heading (forward = (sin h, cos h)). fall: lying on its left side (1, rider's left),
 * its right side (−1) or standing (0, also when missing).
 */
export type BikePose = { x: number; y: number; z: number; heading: number; fall?: number };

/** The fall of a pose: 1 (lying on its left side), −1 (right side) or 0 (standing). */
export const fallOf = (p: BikePose): -1 | 0 | 1 => (p.fall === undefined || p.fall === 0 ? 0 : p.fall > 0 ? 1 : -1);

const T = TUNING.bike;
/** Parked bike box: half height; it rests on the ground. */
const BOX_HALF_Y = 0.45;
/** Ground friction of a parked bike (low: it rolls out after getting off) and extra damping. */
const FRICTION = 0.3;
const LINEAR_DAMPING = 0.4;
/** Half width of a parked dutch/road/mtb box: the frame, not the handlebar (rack slots are 0.5 m apart). */
const SLIM_HALF_X = 0.15;
const CARGO: ReadonlySet<BikeType> = new Set(['longjohn', 'trike', 'soundjohn']);
const ANGULAR_DAMPING = 3;
/**
 * A lying bike's box: flat (half height LIE_HALF_Y) and beside the line between its wheels, on the side it lies on
 * (centre LIE_HALF_X out). It collides with the static city only (LYING_BIKE_GROUPS): no car body bulldozes it, no
 * bike, person or rack is shoved by it, the wheel rays still roll over it.
 */
const LIE_HALF_X = 0.45;
const LIE_HALF_Y = 0.15;
/** A bike on its side scrapes over the ground: it stops after a short slide. */
const LIE_FRICTION = 0.8;
const LIE_LINEAR_DAMPING = 2;
/** Bikes (bit 4) that only collide with the static city (bit 0): see LIE_HALF_X. */
export const LYING_BIKE_GROUPS = 0x0010_0001;
/**
 * A standing bike whose body was made at rest and that nothing has touched since (see create): bit 8, colliding with
 * everything but other such bikes (in the tiles bikes in a rack overlap each other).
 */
export const RESTING_BIKE_GROUPS = 0x0100_feff;
/** What knocks a standing bike over (membership bits): a car's chassis or a bike (ridden, or a parked one shoved into it). */
const KNOCKERS = (CAR_GROUPS >>> 16) | (BIKE_GROUPS >>> 16);
/** A standing bike a car or bike shoves along faster than SHOVE_SPEED (m/s) for parkedShoveSeconds falls over too. */
const SHOVE_SPEED = 0.3;
const SHOVE_TICKS = Math.round(T.parkedShoveSeconds / TUNING.world.dt);

const yawQuat = (h: number) => ({ x: 0, y: Math.sin(h / 2), z: 0, w: Math.cos(h / 2) });
const yawOf = (q: { x: number; y: number; z: number; w: number }) => 2 * Math.atan2(q.y, q.w);
/** A bike counts as moved once it is this far (m) or this much turned (rad) from its manifest spot. */
const MOVED_DIST = 0.05;
const MOVED_ANGLE = (2 * Math.PI) / 180;
/** Cell size (m) of the grid of bikes (as CarPool's, POOL_CELL). */
const CELL = 32;
/** The longest a parked bike's axis reaches from its centre (m): half the longest wheelbase plus the 0.3 m nearest() adds. */
const MAX_HALF = Math.max(...Object.values(BIKE_SPECS).map((s) => s.wheelbase / 2 + 0.3));

/** One bike: its last known pose, its home (manifest or tile), model, colour, rider; loaded: its chunk is loaded. */
type Bike = { pose: BikePose; readonly home: BikePose; readonly type: BikeType; readonly color: number; rider: number | null; loaded: boolean; readonly seq: number };

/**
 * Unridden bikes (approach B of the bike design): dynamic boxes that can only turn about the vertical axis, so the
 * solver never tips them. Falling over is a state instead (BikePose.fall): a standing bike that a car or another bike
 * hits hard (its speed jumps by at least parkedFallDv in one step, see sync) falls to the side it was pushed to; its
 * box becomes a flat one beside it (LIE_HALF_X) and the client rolls the model over. Getting on picks it up; ridden
 * bikes never fall this way. Bodies exist only near the player (parkedPhysicsNear/Far, like parked cars); the others
 * keep their pose. mount() swaps a bike's body for a kinematic RiddenBike, dismount() back. Any number of bikes can be
 * ridden at once, each by one rider.
 *
 * Bikes by id: those of the loaded chunks (addChunk, removeChunk) plus displaced ones (ridden, followed, moved or fallen
 * since), which keep their state, without a body, while their chunk is not loaded.
 */
export class ParkedBikes {
  /** Bikes in the world (ids 0 … count − 1); not all of them need be here (see ids). */
  readonly count: number;
  /**
   * Bikes whose body was made at rest and that nothing moving has touched since: the body is locked (no translation,
   * no rotation), so the bike stays exactly at its stored pose (see create).
   */
  private readonly resting = new Set<number>();
  /** Whether a bike at (x, z) may get a body: the ground there is loaded (WorldSim sets it from the terrain fields). */
  hasGround: (x: number, z: number) => boolean = () => true;
  /** Terrain height at (x, z) where known, else null (the fallback under a bike being mounted; WorldSim sets it). */
  groundAt: (x: number, z: number) => number | null = () => 0;
  private readonly bikes = new Map<number, Bike>();
  /** ids() cache, null when bikes changed. */
  private sorted: number[] | null = null;
  private readonly bodies = new Map<number, RAPIER.RigidBody>();
  /** Bikes placed kinematically on a streamed pose (client prediction, see follow). */
  private readonly followed = new Set<number>();
  /** Horizontal velocity (x, z) and yaw rate of every awake body after the last sync: a hit is a jump from there. */
  private readonly lastVel = new Map<number, [number, number, number]>();
  /** Consecutive steps a car or bike has been shoving each standing bike along. */
  private readonly shoved = new Map<number, number>();
  /** Bikes that fell over since the last takeFallen(). */
  private fallenNow: number[] = [];
  /**
   * Whether sync() knocks bikes over (the server and offline play). The client's prediction leaves that to the server:
   * the fall arrives with the streamed or resting pose.
   */
  decideFalls = true;
  /** The bikes here by stored pose. */
  private readonly grid = new SpatialGrid<number>(CELL);
  /** Body handle → bike, for isParkedBike. */
  private readonly byHandle = new Map<number, number>();
  /** Displaced bikes (ridden, followed, or moved or fallen: isMoved), as of the last flush. */
  private readonly disp = new SortedIds();
  /** Bikes whose displaced state may have changed since the last flush (pose, fall, rider or followed). */
  private readonly dirty = new Set<number>();
  /** Bikes flushed since the last takeChanged. */
  private changed = new Set<number>();
  /** Bikes put into the pool so far. */
  private puts = 0;

  /** An empty pool for a world of `count` bikes (ids 0 … count − 1), filled per chunk by addChunk. */
  constructor(private readonly pw: PhysicsWorld, count = 0) {
    this.count = count;
    // before every step (also a replay's): a bike at rest that something moving touched in the last one is unlocked
    onBeforeStep(pw, () => {
      for (const id of this.resting) {
        const b = this.bodies.get(id);
        if (b && !b.isSleeping() && this.touchedByMover(b)) this.wake(id, b);
      }
    });
  }

  /** Ids of the displaced bikes (ridden, followed, or moved or fallen: isMoved), ascending; see CarPool.displaced. */
  displaced(): readonly number[] {
    this.flush();
    return this.disp.list;
  }

  /** As CarPool.takeChanged: the bikes whose displaced state, rider or pose may have changed since the last call. */
  takeChanged(): number[] {
    this.flush();
    const out = [...this.changed].sort((a, b) => a - b);
    this.changed = new Set();
    return out;
  }

  /** As CarPool.putCount. */
  putCount(): number {
    return this.puts;
  }

  /** As CarPool.putSince. */
  putSince(id: number, mark: number): boolean {
    const b = this.bikes.get(id);
    return !!b && b.seq > mark;
  }

  /** The bikes of a chunk's tile (final poses), as ids firstId …; a bike still here (displaced) keeps its state. */
  addChunk(firstId: number, bikes: TileObjects['bikes']): void {
    bikes.forEach((b, k) => {
      const had = this.bikes.get(firstId + k);
      if (had) had.loaded = true; // (displaced: its state is unchanged)
      else this.put(firstId + k, { x: b.x, y: b.y, z: b.z, heading: b.heading, fall: b.down ? 1 : 0 }, b.type, b.color);
    });
  }

  /** Registers bike `id` from its tile entry without its chunk being loaded, as CarPool.adopt. No-op if it is here. */
  adopt(id: number, b: TileObjects['bikes'][number]): void {
    if (this.bikes.has(id)) return;
    this.put(id, { x: b.x, y: b.y, z: b.z, heading: b.heading, fall: b.down ? 1 : 0 }, b.type, b.color);
    this.bikes.get(id)!.loaded = false;
  }

  /** The chunk of bikes firstId … firstId + n − 1 unloads: bikes at home go (with their body); displaced ones stay. */
  removeChunk(firstId: number, n: number): void {
    for (let id = firstId; id < firstId + n; id++) {
      const b = this.bikes.get(id);
      if (!b) continue;
      b.loaded = false;
      const body = this.bodies.get(id);
      if (body && !this.followed.has(id)) this.read(id, body);
      this.forgetIfHome(id);
    }
  }

  /** The ground where `gone` holds is unloaded: bikes with a (dynamic) body there keep their pose and lose the body. */
  leaveGround(gone: (x: number, z: number) => boolean): void {
    for (const [id, b] of [...this.bodies]) {
      if (this.followed.has(id)) continue;
      const t = b.translation();
      if (!gone(t.x, t.z)) continue;
      this.read(id, b);
      this.removeBody(id, b);
      this.forgetIfHome(id);
    }
  }

  /** Ids of the bikes here (loaded chunks and displaced ones), ascending. */
  ids(): readonly number[] {
    return (this.sorted ??= [...this.bikes.keys()].sort((a, b) => a - b));
  }

  /** Whether bike `id` is here. */
  has(id: number): boolean {
    return this.bikes.has(id);
  }

  /** Last known pose of bike `id` (ground under the wheels); undefined if it is not here. */
  pose(id: number): BikePose | undefined {
    return this.bikes.get(id)?.pose;
  }

  typeOf(id: number): BikeType | undefined {
    return this.bikes.get(id)?.type;
  }

  colorOf(id: number): number | undefined {
    return this.bikes.get(id)?.color;
  }

  /** Who rides bike `id` (a player id), null while it is free or not here. */
  riderOf(id: number): number | null {
    return this.bikes.get(id)?.rider ?? null;
  }

  /** Client prediction: someone else rides bike `id` (or nobody). Ignored for a bike not here. */
  setRider(id: number, who: number | null): void {
    const b = this.bikes.get(id);
    if (!b) return;
    b.rider = who;
    this.dirty.add(id);
  }

  /** Ids of the bikes someone rides, ascending (all of them displaced). */
  riddenIds(): number[] {
    return this.displaced().filter((id) => this.bikes.get(id)!.rider !== null);
  }

  /** Ids with a physics body, ascending. */
  activeIds(): number[] {
    return [...this.bodies.keys()].sort((a, b) => a - b);
  }

  /** The physics body of a bike, if it has one now. */
  body(id: number): RAPIER.RigidBody | undefined {
    return this.bodies.get(id);
  }

  /** Creates bodies within parkedPhysicsNear of (x, z), removes those beyond parkedPhysicsFar (keeping the pose). */
  updatePhysics(x: number, z: number): void {
    this.updateProximity([{ x, z }]);
  }

  /** updatePhysics for several foci (players): the distance to the nearest one counts. */
  updateProximity(foci: readonly { x: number; z: number }[]): void {
    const dist = (p: BikePose): number => {
      let d = Infinity;
      for (const f of foci) d = Math.min(d, Math.hypot(p.x - f.x, p.z - f.z));
      return d;
    };
    for (const [id, b] of [...this.bodies]) {
      if (!this.followed.has(id) && dist(this.bikes.get(id)!.pose) > T.parkedPhysicsFar) {
        this.read(id, b);
        this.removeBody(id, b);
        this.forgetIfHome(id);
      }
    }
    // (only bikes within parkedPhysicsNear of a focus can get a body: those from the grid, in id order)
    const look = new Set<number>();
    for (const f of foci) for (const id of this.grid.near(f.x, f.z, T.parkedPhysicsNear)) look.add(id);
    for (const id of [...look].sort((a, b) => a - b)) {
      const b = this.bikes.get(id)!, p = b.pose;
      if (b.rider === null && !this.bodies.has(id) && dist(p) <= T.parkedPhysicsNear && this.hasGround(p.x, p.z)) this.create(id, true);
    }
  }

  /**
   * Reads the poses of all bikes with an awake body. With decideFalls, a standing one falls over when a car or bike
   * hits it hard (its speed jumps by parkedFallDv in this step) or keeps shoving it (for parkedShoveSeconds).
   */
  sync(): void {
    for (const [id, b] of this.bodies) {
      if (this.followed.has(id)) continue;
      if (b.isSleeping()) {
        this.lastVel.delete(id);
        this.shoved.delete(id);
        continue;
      }
      if (this.resting.has(id)) continue; // (locked: nothing to read)
      this.read(id, b);
      const v = b.linvel(), w = b.angvel().y;
      const last = this.lastVel.get(id) ?? [0, 0, 0];
      this.lastVel.set(id, [v.x, v.z, w]);
      if (!this.decideFalls || fallOf(this.bikes.get(id)!.pose) !== 0) continue;
      // the jump in speed this step, of the centre and of the bike's ends (a hit at the front wheel spins it)
      const dx = v.x - last[0], dz = v.z - last[1];
      const ends = Math.abs(w - last[2]) * (BIKE_SPECS[this.bikes.get(id)!.type].wheelbase / 2 + 0.3);
      const hit = Math.max(Math.hypot(dx, dz), ends) >= T.parkedFallDv;
      if ((!hit && Math.hypot(v.x, v.z) < SHOVE_SPEED) || !this.touchesKnocker(b)) {
        this.shoved.delete(id);
        continue;
      }
      const n = (this.shoved.get(id) ?? 0) + 1;
      this.shoved.set(id, n);
      if (!hit && n < SHOVE_TICKS) continue;
      // pushed to its left (cos h, −sin h) or right; straight along it (front or back): the left, where it leans
      const [px, pz] = hit ? [dx, dz] : [v.x, v.z];
      const h = this.bikes.get(id)!.pose.heading;
      this.setFall(id, px * Math.cos(h) - pz * Math.sin(h) >= 0 ? 1 : -1);
      this.shoved.delete(id);
      this.fallenNow.push(id);
    }
  }

  /** Ids of the bikes that fell over since the last call, ascending. */
  takeFallen(): number[] {
    const out = this.fallenNow.sort((a, b) => a - b);
    this.fallenNow = [];
    return out;
  }

  /** Whether a car or a bike touches the body of a parked bike. */
  /** Whether a collider of a body that is neither fixed nor a bike at rest touches bike body `b`. */
  private touchedByMover(b: RAPIER.RigidBody): boolean {
    let hit = false;
    this.pw.world.contactPairsWith(b.collider(0), (c) => {
      const o = c.parent();
      if (o && !o.isFixed() && c.collisionGroups() !== RESTING_BIKE_GROUPS) hit = true;
    });
    return hit;
  }

  /** Bike `id`, at rest so far: its body is unlocked and an ordinary bike's from now on. */
  private wake(id: number, b: RAPIER.RigidBody): void {
    this.resting.delete(id);
    b.setEnabledTranslations(true, true, true, true);
    b.setEnabledRotations(false, true, false, true);
    const c = b.collider(0);
    if (c.collisionGroups() === RESTING_BIKE_GROUPS) c.setCollisionGroups(BIKE_GROUPS);
  }

  private touchesKnocker(b: RAPIER.RigidBody): boolean {
    const w = this.pw.world, mine = b.collider(0), near: RAPIER.Collider[] = [];
    // (pairs exist for overlapping bounding boxes, and for groups that do not collide: only real contact points count.
    // Collected first: a query inside the pair callback would be a recursive use of the world.)
    w.contactPairsWith(mine, (c) => { if (((c.collisionGroups() >>> 16) & KNOCKERS) !== 0) near.push(c); });
    let hit = false;
    for (const c of near) w.contactPair(mine, c, (m) => { if (m.numContacts() > 0) hit = true; });
    return hit;
  }

  /** Bike `id` stands (0) or lies on its left (1) or right (−1) side; a body it has gets the matching box. */
  private setFall(id: number, fall: -1 | 0 | 1): void {
    const p = this.bikes.get(id)!.pose;
    if (fallOf(p) === fall) return;
    p.fall = fall;
    this.dirty.add(id);
    const b = this.bodies.get(id);
    if (!b) return;
    this.pw.world.removeCollider(b.collider(0), false);
    this.pw.world.createCollider(this.collider(id), b);
    b.setLinearDamping(fall !== 0 ? LIE_LINEAR_DAMPING : LINEAR_DAMPING);
  }

  /** The side unridden bike `id` lies on (1 left, −1 right; knocked over, or so in the manifest), 0 standing or ridden. */
  fallSide(id: number): -1 | 0 | 1 {
    const b = this.bikes.get(id);
    return b && b.rider === null ? fallOf(b.pose) : 0;
  }

  /** Ids of the bikes with an awake dynamic body (pushed, rolling; not one at rest), ascending. */
  awake(): number[] {
    const out: number[] = [];
    // (a bike at rest is locked: awake or not, it does not move)
    for (const [id, b] of this.bodies) if (!this.followed.has(id) && !this.resting.has(id) && !b.isSleeping()) out.push(id);
    return out.sort((a, b) => a - b);
  }

  /** The closest unridden bike whose axis (wheelbase) is within maxDist of p, or null. */
  nearestMountable(p: { x: number; z: number }, maxDist = 2): number | null {
    return this.nearest(p, maxDist, false);
  }

  /** The closest bike someone rides within maxDist of p (as nearestMountable), or null: E there is refused. */
  nearestRidden(p: { x: number; z: number }, maxDist = 2): number | null {
    return this.nearest(p, maxDist, true);
  }

  private nearest(p: { x: number; z: number }, maxDist: number, ridden: boolean): number | null {
    let best: number | null = null, bestD = maxDist;
    // (an axis point within maxDist has its centre within maxDist + MAX_HALF; the mm only guards rounding)
    for (const id of this.grid.near(p.x, p.z, maxDist + MAX_HALF + 1e-3)) {
      const { pose: b, rider, type } = this.bikes.get(id)!;
      if ((rider !== null) !== ridden) continue;
      const half = BIKE_SPECS[type].wheelbase / 2 + 0.3;
      const fx = Math.sin(b.heading), fz = Math.cos(b.heading);
      const t = Math.max(-half, Math.min(half, (p.x - b.x) * fx + (p.z - b.z) * fz));
      const d = Math.hypot(p.x - (b.x + fx * t), p.z - (b.z + fz * t));
      if (d <= bestD) [best, bestD] = [id, d];
    }
    return best;
  }

  /** Player `who` gets on bike `id`: removes its body and returns a RiddenBike at its pose. */
  mount(id: number, who: number): RiddenBike {
    const bike = this.bikes.get(id);
    if (!bike) throw new Error(`parked bikes: no bike ${id} here`);
    const b = this.bodies.get(id);
    if (b) this.read(id, b);
    // the parked box stays level, so on a slope it rests on its lowest corner: start on the surface below its centre
    // (queried before the body goes: a removed collider stays in the query pipeline until the next step)
    const p = bike.pose;
    // (a vertical ray exactly on a heightfield cell edge can miss it: fall back to the terrain height)
    const y = this.surface(p.x, p.z, p.y + 0.6) ?? this.groundAt(p.x, p.z) ?? p.y;
    if (b) this.removeBody(id, b);
    this.followed.delete(id);
    bike.rider = who;
    p.fall = 0; // getting on picks a lying bike up
    this.dirty.add(id);
    return new RiddenBike(this.pw, bike.type, { x: p.x, y, z: p.z, heading: p.heading });
  }

  /** Disposes the ridden bike and puts a dynamic body in its place, moving at its speed (it rolls out). */
  dismount(id: number, bike: RiddenBike): void {
    const s = bike.state();
    bike.dispose();
    const it = this.bikes.get(id)!;
    this.store(id, { x: s.x, y: s.y, z: s.z, heading: s.heading, fall: 0 });
    it.rider = null;
    const b = this.create(id);
    const v = { x: Math.sin(s.heading) * s.speed, y: 0, z: Math.cos(s.heading) * s.speed };
    b.setLinvel(v, true);
    this.lastVel.set(id, [v.x, v.z, 0]); // rolling out is no hit
  }

  /**
   * Bike `id` as a kinematic body on `pose` (client prediction: a bike someone else rides, or one the server streams
   * because it rolls). It moves there in the next step and shoves the own figure, car or bike; it is never pushed itself.
   * Ignored for a bike not here.
   */
  follow(id: number, pose: BikePose): void {
    const it = this.bikes.get(id);
    if (!it) return;
    this.setFall(id, fallOf(pose));
    this.store(id, { ...pose });
    let b = this.bodies.get(id);
    if (b && this.resting.has(id)) this.wake(id, b);
    if (!b) b = this.create(id);
    const t = { x: pose.x, y: pose.y + BOX_HALF_Y + 0.005, z: pose.z }, q = yawQuat(pose.heading);
    if (!this.followed.has(id)) {
      this.followed.add(id);
      b.setBodyType(this.pw.rapier.RigidBodyType.KinematicPositionBased, true);
      b.setTranslation(t, true);
      b.setRotation(q, true);
    }
    b.setNextKinematicTranslation(t);
    b.setNextKinematicRotation(q);
  }

  /**
   * A followed bike the server no longer streams: dynamic again, at rest on `pose` (where the server says it stands).
   * Over ground not loaded it keeps no body, as CarPool.release.
   */
  release(id: number, pose: BikePose): void {
    if (!this.followed.delete(id)) return;
    this.dirty.add(id);
    const b = this.bodies.get(id)!;
    if (!this.hasGround(pose.x, pose.z)) {
      this.removeBody(id, b);
      this.setFall(id, fallOf(pose));
      this.store(id, { ...pose });
      this.forgetIfHome(id);
      return;
    }
    b.setBodyType(this.pw.rapier.RigidBodyType.Dynamic, false);
    this.rest(id, pose);
  }

  /**
   * Client prediction: puts unridden, unfollowed bike `id` at rest on `pose` (where the server's slow state says it
   * stands). No-op while ridden or followed, or for a bike not here.
   */
  place(id: number, pose: BikePose): void {
    const b = this.bikes.get(id);
    if (!b || b.rider !== null || this.followed.has(id)) return;
    this.rest(id, pose);
    this.forgetIfHome(id);
  }

  /** Bike `id` on `pose`, its body (if any) there at rest and asleep. */
  private rest(id: number, pose: BikePose): void {
    this.setFall(id, fallOf(pose));
    this.store(id, { ...pose });
    this.lastVel.delete(id);
    this.shoved.delete(id);
    const b = this.bodies.get(id);
    if (!b) return;
    b.setTranslation({ x: pose.x, y: pose.y + BOX_HALF_Y + 0.005, z: pose.z }, false);
    b.setRotation(yawQuat(pose.heading), false);
    b.setLinvel({ x: 0, y: 0, z: 0 }, false);
    b.setAngvel({ x: 0, y: 0, z: 0 }, false);
    b.sleep();
  }

  /** The home pose of bike `id` (manifest or tile); undefined if it is not here. */
  homePose(id: number): BikePose | undefined {
    const b = this.bikes.get(id);
    return b && { ...b.home };
  }

  /** Bikes currently followed (see follow). */
  following(): ReadonlySet<number> {
    return this.followed;
  }

  /** Whether bike `id` stands more than 5 cm or 2° away from its manifest spot, or fell over (or got up) since. */
  isMoved(id: number): boolean {
    const b = this.bikes.get(id);
    if (!b) return false;
    const p = b.pose, h = b.home;
    if (fallOf(p) !== fallOf(h)) return true;
    if (Math.hypot(p.x - h.x, p.y - h.y, p.z - h.z) > MOVED_DIST) return true;
    const d = p.heading - h.heading;
    return Math.abs(Math.atan2(Math.sin(d), Math.cos(d))) > MOVED_ANGLE;
  }

  /**
   * Puts unridden bike `id` back on its home spot (a resting body there if it had one). No-op while ridden or followed.
   * Its chunk not loaded: it is forgotten (its tile has it at home).
   */
  reset(id: number): void {
    const it = this.bikes.get(id);
    if (!it || it.rider !== null || this.followed.has(id)) return;
    this.store(id, { ...it.home });
    const b = this.bodies.get(id);
    if (b) this.removeBody(id, b);
    if (this.forgetIfHome(id)) return;
    if (b) this.create(id, true);
  }

  /** A standing person (capsule from the ground at y) at (x, z) touches nothing solid. */
  standFree(x: number, z: number, y: number): boolean {
    const { rapier: R, world: w } = this.pw;
    const C = TUNING.character;
    const capsule = new R.Capsule(C.height / 2 - C.radius, C.radius);
    const centre = { x, y: y + 0.3 + C.height / 2, z }; // 0.3 m up: clears kerbs
    return w.intersectionWithShape(centre, { x: 0, y: 0, z: 0, w: 1 }, capsule, undefined, undefined, undefined, undefined, staticWorldFilter(true, undefined, true)) === null;
  }

  /**
   * The rider can step off the bike at `bike` to (x, z): the way there is clear at hip height (no wall, car or post in
   * between – a spot inside a closed building touches nothing, so standFree alone would accept it) and a standing
   * capsule fits at the spot.
   */
  canStepOff(bike: { x: number; y: number; z: number }, x: number, z: number): boolean {
    const { rapier: R, world: w } = this.pw;
    const dx = x - bike.x, dz = z - bike.z, d = Math.hypot(dx, dz);
    if (d > 1e-6) {
      const solid = staticWorldFilter(true, undefined, true);
      const hit = w.castRay(new R.Ray({ x: bike.x, y: bike.y + 0.9, z: bike.z }, { x: dx / d, y: 0, z: dz / d }), d + TUNING.character.radius, true,
        undefined, undefined, undefined, undefined, (c) => solid(c) && !this.isParkedBike(c));
      if (hit) return false;
    }
    return this.standFree(x, z, bike.y);
  }

  private isParkedBike(c: RAPIER.Collider): boolean {
    const b = c.parent();
    return !!b && this.byHandle.has(b.handle);
  }

  private surface(x: number, z: number, fromY: number): number | null {
    return surfaceBelow(this.pw, x, z, fromY);
  }

  private removeBody(id: number, b: RAPIER.RigidBody): void {
    this.resting.delete(id);
    this.byHandle.delete(b.handle);
    this.pw.world.removeRigidBody(b);
    this.bodies.delete(id);
    this.lastVel.delete(id);
    this.shoved.delete(id);
  }

  /** The box of bike `id` (relative to its body), standing or lying as its pose. */
  private collider(id: number): RAPIER.ColliderDesc {
    const { type, pose } = this.bikes.get(id)!;
    const R = this.pw.rapier, spec = BIKE_SPECS[type], fall = fallOf(pose);
    const hz = spec.wheelbase / 2 + 0.3;
    if (fall !== 0) {
      // on the ground beside the wheels, on the side it lies on (local +x is the bike's left)
      return R.ColliderDesc.cuboid(LIE_HALF_X, LIE_HALF_Y, hz).setTranslation(fall * LIE_HALF_X, LIE_HALF_Y - BOX_HALF_Y, 0)
        .setMass(spec.massParked).setFriction(LIE_FRICTION).setCollisionGroups(LYING_BIKE_GROUPS);
    }
    return R.ColliderDesc.cuboid(CARGO.has(type) ? bikeColliderRadius(spec) : SLIM_HALF_X, BOX_HALF_Y, hz)
      .setMass(spec.massParked)
      .setFriction(FRICTION)
      .setCollisionGroups(this.resting.has(id) ? RESTING_BIKE_GROUPS : BIKE_GROUPS);
  }

  /**
   * A body for bike `id` at its stored pose. rest: it stands (or lies) there untouched (a body made for someone coming
   * near, or after a reset): the body is locked until something that moves touches it (checked before every step). Unlocked it would
   * slide down a steep spot, settle onto a surface a few cm above its stored height, or be pushed out by its
   * neighbours in a rack: a bike nobody touched would count as moved (isMoved) because someone passed by.
   */
  private create(id: number, rest = false): RAPIER.RigidBody {
    const { rapier: R, world } = this.pw;
    const p = this.bikes.get(id)!.pose;
    const desc = R.RigidBodyDesc.dynamic()
      .setTranslation(p.x, p.y + BOX_HALF_Y + 0.005, p.z)
      .setRotation(yawQuat(p.heading))
      .enabledRotations(false, true, false)
      .setLinearDamping(fallOf(p) !== 0 ? LIE_LINEAR_DAMPING : LINEAR_DAMPING)
      .setAngularDamping(ANGULAR_DAMPING)
      .setCanSleep(true);
    if (rest) {
      desc.lockTranslations().lockRotations();
      this.resting.add(id);
    } else this.resting.delete(id);
    const b = world.createRigidBody(desc);
    world.createCollider(this.collider(id), b);
    this.bodies.set(id, b);
    this.byHandle.set(b.handle, id);
    return b;
  }

  private read(id: number, b: RAPIER.RigidBody): void {
    const t = b.translation(), it = this.bikes.get(id)!;
    this.store(id, { x: t.x, y: t.y - BOX_HALF_Y, z: t.z, heading: yawOf(b.rotation()), fall: fallOf(it.pose) });
  }

  /** (A new bike stands at home, free: not displaced, so nothing to flush.) */
  private put(id: number, home: BikePose, type: number, color: number): void {
    this.bikes.set(id, { pose: { ...home }, home, type: BIKE_TYPES[type]!, color, rider: null, loaded: true, seq: ++this.puts });
    this.grid.set(id, home.x, home.z);
    this.sorted = null;
  }

  /** Bike `id`'s stored pose becomes p (a new object). */
  private store(id: number, p: BikePose): void {
    this.bikes.get(id)!.pose = p;
    this.grid.set(id, p.x, p.z);
    this.dirty.add(id);
  }

  /** Brings the displaced set up to date for the bikes that may have changed. */
  private flush(): void {
    for (const id of this.dirty) {
      const b = this.bikes.get(id);
      if (b && (b.rider !== null || this.followed.has(id) || this.isMoved(id))) this.disp.add(id);
      else this.disp.delete(id);
      this.changed.add(id);
    }
    this.dirty.clear();
  }

  /** Bike `id`, its chunk not loaded and nothing displacing it (ridden, followed, moved), is dropped with its body. */
  private forgetIfHome(id: number): boolean {
    const b = this.bikes.get(id);
    if (!b || b.loaded || b.rider !== null || this.followed.has(id) || this.isMoved(id)) return false;
    const body = this.bodies.get(id);
    if (body) this.removeBody(id, body);
    this.bikes.delete(id);
    this.grid.delete(id);
    this.dirty.add(id);
    this.sorted = null;
    return true;
  }
}

/** Hoop collider half extents: kind 0 stand (inverted U, long side along the bikes), 1 wall loop / bollard. */
const RACK_HALF: Record<0 | 1, [number, number, number]> = { 0: [0.03, 0.4, 0.45], 1: [0.15, 0.45, 0.15] };

/** First static surface (city, terrain) below (x, fromY, z) within 3 m, or null. */
export function surfaceBelow(pw: PhysicsWorld, x: number, z: number, fromY: number): number | null {
  const { rapier: R, world: w } = pw;
  const hit = w.castRay(new R.Ray({ x, y: fromY, z }, { x: 0, y: -1, z: 0 }), 3, true, undefined, undefined, undefined, undefined, staticWorldFilter());
  return hit ? fromY - hit.timeOfImpact : null;
}

/** Bike rack hoops as fixed street furniture (one collider per hoop), per loaded chunk (addChunk, removeChunk). */
export class BikeRacks {
  private readonly body: RAPIER.RigidBody;
  /** Hoop colliders per chunk key. */
  private readonly chunks = new Map<string, RAPIER.Collider[]>();

  constructor(private readonly pw: PhysicsWorld) {
    this.body = pw.world.createRigidBody(pw.rapier.RigidBodyDesc.fixed());
  }

  /** The racks of chunk `key`'s tile (y: the ground under each). Throws if the chunk has them already. */
  addChunk(key: string, racks: TileObjects['racks']): void {
    if (this.chunks.has(key)) throw new Error(`bike racks: chunk ${key} is already loaded`);
    this.chunks.set(key, racks.map((r) => this.hoop(r, r.y)));
  }

  /** Removes chunk `key`'s racks (no-op if it has none). */
  removeChunk(key: string): void {
    for (const c of this.chunks.get(key) ?? []) this.pw.world.removeCollider(c, false);
    this.chunks.delete(key);
  }

  private hoop(r: { x: number; z: number; heading: number; kind: number }, y: number): RAPIER.Collider {
    const [hx, hy, hz] = RACK_HALF[r.kind === 1 ? 1 : 0];
    return this.pw.world.createCollider(
      this.pw.rapier.ColliderDesc.cuboid(hx, hy, hz).setTranslation(r.x, y + hy, r.z).setRotation(yawQuat(r.heading)).setCollisionGroups(PROP_GROUPS),
      this.body,
    );
  }
}

/** Where the rider steps off: 1 m to the left, 1 m to the right, 1.6 m behind (first free one), or null. */
export function dismountSpot(bike: BikePose, isFree: (x: number, z: number) => boolean): { x: number; z: number } | null {
  const fx = Math.sin(bike.heading), fz = Math.cos(bike.heading);
  // right of the heading is (−cos h, sin h), so left is (cos h, −sin h)
  const lx = fz, lz = -fx;
  const round = (v: number) => Math.round(v * 1e6) / 1e6 + 0; // + 0: no −0 in results
  for (const [ox, oz] of [[lx, lz], [-lx, -lz], [-fx * 1.6, -fz * 1.6]] as const) {
    const x = round(bike.x + ox), z = round(bike.z + oz);
    if (isFree(x, z)) return { x, z };
  }
  return null;
}
