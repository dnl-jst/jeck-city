import { carTypeOf, type CarType } from '../physics/cartypes';
import { CAR_SEATS } from '../physics/carseats';
import { Vehicle, VEHICLE_REST_Y } from '../physics/vehicle';
import { restAt, unrest, watchBodies, type PhysicsWorld } from '../physics/world';
import type { StationId } from '../net/constants';
import { SortedIds, SpatialGrid } from '../world/grid';
import type { TileObjects } from '../world/simtile';
import { headingOf, type CarPose } from './rules';

/** A parked car gets a physics body within this distance (m) of any focus. */
export const CAR_PHYSICS_NEAR = 150;
/** ... and loses it again (keeping its pose) beyond this distance from every focus. */
export const CAR_PHYSICS_FAR = 200;

/** A car counts as moved once it is this far (m) or this much rotated (rad) from its manifest spot. */
const MOVED_DIST = 0.05;
const MOVED_ANGLE = (2 * Math.PI) / 180;
/** Cell size (m) of the pools' spatial grids: a 150 m query looks at 11 × 11 cells, a 3 m one at 1–4. */
export const POOL_CELL = 32;

/** Slot number of a player (0..MAX_PLAYERS − 1). */
export type PlayerId = number;

/**
 * One car: its last known pose (replaced by a new object whenever it moves), its home (its tile's pose), model,
 * colour, driver, passengers (index = seat; seat 0 is the driver's and stays null) and radio (null while off or
 * without a driver). loaded: its chunk is loaded.
 */
type Car = {
  pose: CarPose; readonly home: CarPose; readonly type: CarType; readonly color: number;
  driver: PlayerId | null; readonly riders: (PlayerId | null)[]; radio: StationId | null; loaded: boolean;
  /** Its number among the cars put into the pool so far (see putSince). */
  readonly seq: number;
};

/**
 * The cars without rendering, by id. Cars come and go with their chunk (addChunk, removeChunk; id = the chunk's
 * first id + index in its tile), except displaced ones (occupied, followed, or moved from home): those keep their state
 * while their chunk is not loaded. Only cars near a focus (a player) with ground under them have a physics Vehicle;
 * the others are just a stored pose.
 */
export class CarPool {
  /** Cars in the world (ids 0 … count − 1); not all of them need be here (see ids). */
  readonly count: number;
  /** Whether a car at (x, z) may get a body: the ground there is loaded (WorldSim sets it from the terrain fields). */
  hasGround: (x: number, z: number) => boolean = () => true;
  private readonly cars = new Map<number, Car>();
  /** ids() cache, null when cars changed. */
  private sorted: number[] | null = null;
  private readonly vehicles = new Map<number, Vehicle>();
  /** Cars placed kinematically on a streamed pose (client prediction, see follow). */
  private readonly followed = new Set<number>();
  /** Cars whose body was made at rest and that nothing moving has touched since: locked (see spawn). */
  private readonly resting = new Set<number>();
  /** The cars here by stored pose (pose(i)). */
  private readonly grid = new SpatialGrid<number>(POOL_CELL);
  /** Chassis handle → car, for the bodies' watcher. */
  private readonly byHandle = new Map<number, number>();
  /** Displaced cars (occupied, followed or moved), as of the last flush. */
  private readonly disp = new SortedIds();
  /** Cars whose displaced state may have changed since the last flush (their pose, body, occupants or followed). */
  private readonly dirty = new Set<number>();
  /** Cars flushed since the last takeChanged. */
  private changed = new Set<number>();
  /** Cars whose body was awake (or followed) at the last sync: one that fell asleep in a step moved in it. */
  private lastAwake = new Set<number>();
  /** Cars put into the pool so far. */
  private puts = 0;

  /** An empty pool for a world of `count` cars (ids 0 … count − 1), filled per chunk by addChunk. */
  constructor(private readonly pw: PhysicsWorld, count = 0) {
    this.count = count;
    // a chassis moved, woken or retyped from outside (a test, a replay's restore): its moved state is asked again
    watchBodies(pw.world, {
      touched: (h) => {
        const i = this.byHandle.get(h);
        if (i === undefined) return;
        this.dirty.add(i);
        // moved, pushed or woken from outside a step (a hit the caller computed, a test): no longer at rest
        if (this.resting.has(i)) this.wake(i);
      },
    });

  }

  /**
   * Ids of the displaced cars (occupied, followed, or moved from home: isMoved), ascending; kept as they change, not
   * found by a pass. The array changes in place: copy it to go over it while changing cars.
   */
  displaced(): readonly number[] {
    this.flush();
    return this.disp.list;
  }

  /**
   * Ids, ascending, of the cars whose displaced state, occupants or pose may have changed since the last call (also
   * cars that left the pool): what a mirror of the displaced cars (the room's slow state) must look at again besides
   * the ones it holds. One consumer per pool.
   */
  takeChanged(): number[] {
    this.flush();
    const out = [...this.changed].sort((a, b) => a - b);
    this.changed = new Set();
    return out;
  }

  /** Ids of the cars here whose stored pose is within r of (x, z), ascending. */
  near(x: number, z: number, r: number): number[] {
    return this.grid.near(x, z, r);
  }

  /** How many cars have been put into the pool so far (a mark for putSince). */
  putCount(): number {
    return this.puts;
  }

  /** Whether car i (here) was put into the pool after putCount() returned `mark` (its chunk loaded, or adopted, since). */
  putSince(i: number, mark: number): boolean {
    const c = this.cars.get(i);
    return !!c && c.seq > mark;
  }

  /** The cars of a chunk's tile (final poses), as ids firstId …; a car still here (displaced) keeps its state. */
  addChunk(firstId: number, parked: TileObjects['parked']): void {
    parked.forEach((c, k) => {
      const had = this.cars.get(firstId + k);
      if (had) had.loaded = true; // (displaced: its state is unchanged)
      else this.put(firstId + k, { x: c.x, y: c.y, z: c.z, qx: c.qx, qy: c.qy, qz: c.qz, qw: c.qw }, c.type, c.color);
    });
  }

  /**
   * Registers car `id` from its tile entry without its chunk being loaded (a client whose pool never held a car the
   * server has moved near it): a displaced car, as if its chunk had been loaded and unloaded, so place, follow and enter
   * work; its chunk loading later finds it here. No-op if the car is here. Back home unoccupied, it is forgotten again.
   */
  adopt(id: number, c: TileObjects['parked'][number]): void {
    if (this.cars.has(id)) return;
    this.put(id, { x: c.x, y: c.y, z: c.z, qx: c.qx, qy: c.qy, qz: c.qz, qw: c.qw }, c.type, c.color);
    this.cars.get(id)!.loaded = false;
  }

  /** The chunk of cars firstId … firstId + n − 1 unloads: cars at home go (with their body); displaced ones stay. */
  removeChunk(firstId: number, n: number): void {
    for (let id = firstId; id < firstId + n; id++) {
      const c = this.cars.get(id);
      if (!c) continue;
      c.loaded = false;
      this.forgetIfHome(id);
    }
  }

  /**
   * The ground at the points where `gone` holds is unloaded: cars with a body standing there keep their pose and lose
   * the body (not while occupied or followed: those are near a player or kinematic).
   */
  leaveGround(gone: (x: number, z: number) => boolean): void {
    for (const [id, v] of this.vehicles) {
      if (this.occupied(id) || this.followed.has(id)) continue;
      const p = v.pose();
      if (!gone(p.x, p.z)) continue;
      this.store(id, p);
      this.dropVehicle(id);
      this.forgetIfHome(id);
    }
  }

  /** Ids of the cars here (loaded chunks and displaced ones), ascending. */
  ids(): readonly number[] {
    return (this.sorted ??= [...this.cars.keys()].sort((a, b) => a - b));
  }

  /** Whether car i is here (its chunk is loaded, or it is displaced). */
  has(i: number): boolean {
    return this.cars.has(i);
  }

  /** Last known pose of car i (a new object whenever it moved); undefined if it is not here. */
  pose(i: number): CarPose | undefined {
    return this.cars.get(i)?.pose;
  }

  /** Model (and chassis size) of car i. */
  typeOf(i: number): CarType | undefined {
    return this.cars.get(i)?.type;
  }

  colorOf(i: number): number | undefined {
    return this.cars.get(i)?.color;
  }

  /** Who drives car i (null: nobody, or not here). */
  driverOf(i: number): PlayerId | null {
    return this.cars.get(i)?.driver ?? null;
  }

  /** Client prediction: someone else drives car i (or nobody). Ignored for a car not here. */
  setDriver(i: number, d: PlayerId | null): void {
    const c = this.cars.get(i);
    if (!c) return;
    c.driver = d;
    this.dirty.add(i);
  }

  /** Who sits on each seat of car i besides the driver (index = seat; seat 0 stays null); empty if it is not here. */
  ridersOf(i: number): readonly (PlayerId | null)[] {
    return this.cars.get(i)?.riders ?? [];
  }

  /** Radio station playing in car i; null while off, without a driver, or not here. */
  radioOf(i: number): StationId | null {
    return this.cars.get(i)?.radio ?? null;
  }

  setRadio(i: number, station: StationId | null): void {
    const c = this.cars.get(i);
    if (c) c.radio = station;
  }

  /** Whether anybody sits in car i (driving or riding along). */
  occupied(i: number): boolean {
    const c = this.cars.get(i);
    return !!c && (c.driver !== null || c.riders.some((r) => r !== null));
  }

  /** Which seats of car i are taken (index = seat). */
  taken(i: number): boolean[] {
    const c = this.cars.get(i);
    return c ? c.riders.map((r, s) => (s === 0 ? c.driver !== null : r !== null)) : [];
  }

  /** Player `id` sits down on passenger seat `seat` (≥ 1) of car i: the car is left as it is. */
  sit(i: number, seat: number, id: PlayerId): void {
    const c = this.cars.get(i);
    if (!c) return;
    c.riders[seat] = id;
    this.dirty.add(i);
  }

  /** The passenger on `seat` of car i gets out. */
  stand(i: number, seat: number): void {
    const c = this.cars.get(i);
    if (!c) return;
    c.riders[seat] = null;
    this.dirty.add(i);
  }

  /** The physics car of car i, or null while it has none. */
  vehicle(i: number): Vehicle | null {
    return this.vehicles.get(i) ?? null;
  }

  /**
   * Creates physics cars within CAR_PHYSICS_NEAR of any focus (where there is ground) and disposes driverless ones
   * beyond CAR_PHYSICS_FAR of all foci (keeping their pose). Goes, in id order, over the cars within CAR_PHYSICS_NEAR of
   * a focus (the grid) and those with a body: the only ones a pass over every car would change, in the same order.
   */
  updateProximity(foci: readonly { x: number; z: number }[]): void {
    const look = new Set(this.vehicles.keys());
    for (const f of foci) for (const i of this.grid.near(f.x, f.z, CAR_PHYSICS_NEAR)) look.add(i);
    for (const i of [...look].sort((a, b) => a - b)) {
      const s = this.cars.get(i)!.pose;
      let d = Infinity;
      for (const f of foci) d = Math.min(d, Math.hypot(s.x - f.x, s.z - f.z));
      const v = this.vehicles.get(i);
      if (!v && d <= CAR_PHYSICS_NEAR && this.hasGround(s.x, s.z)) this.addVehicle(i, this.spawn(i, true));
      else if (v && d > CAR_PHYSICS_FAR && !this.occupied(i) && !this.followed.has(i)) {
        this.store(i, v.pose());
        this.dropVehicle(i);
        this.forgetIfHome(i);
      }
    }
  }

  /** A sleeping Vehicle at the car's stored pose (its original spot or where it was pushed to). */
  /**
   * rest: a car standing there untouched (a body made for someone coming near, or after a reset) is locked until
   * something moving comes to it (restAt), it is moved from outside a step, someone gets in or it is followed: woken by a neighbour's new body or settling on a
   * slope it would otherwise creep a few cm and count as moved (isMoved) because someone passed by.
   */
  private spawn(i: number, rest = false): Vehicle {
    const c = this.cars.get(i)!, s = c.pose;
    const v = new Vehicle(this.pw, { x: s.x, z: s.z, heading: headingOf(s), y: s.y - VEHICLE_REST_Y }, c.type);
    // tilted on a slope (or left tilted after a push): keep the stored rotation
    if (Math.abs(s.qx) + Math.abs(s.qz) > 1e-4) v.chassis.setRotation({ x: s.qx, y: s.qy, z: s.qz, w: s.qw }, false);
    if (rest) {
      v.chassis.lockTranslations(true, false);
      v.chassis.lockRotations(true, false);
      this.resting.add(i);
      const h = v.chassis.handle;
      restAt(this.pw, h, () => { if (this.resting.has(i) && this.vehicles.get(i)?.chassis.handle === h) this.wake(i); }, s);
    }
    return v;
  }

  /** Car i, at rest so far (see spawn): unlocked, an ordinary car from now on. */
  private wake(i: number): void {
    this.resting.delete(i);
    const v = this.vehicles.get(i);
    if (!v) return;
    unrest(this.pw, v.chassis.handle);
    v.chassis.lockTranslations(false, true);
    v.chassis.lockRotations(false, true);
  }

  /** Copies the poses of awake (pushed, driven or followed) physics cars into their state. */
  sync(): void {
    const awake = new Set<number>();
    for (const [i, v] of this.vehicles) {
      if (!v.chassis.isSleeping() || this.followed.has(i)) {
        this.store(i, v.pose());
        awake.add(i);
      } else if (this.lastAwake.has(i)) this.dirty.add(i); // fell asleep in this step: its body moved in it
    }
    this.lastAwake = awake;
  }

  /**
   * Car i as a kinematic body on `pose` (client prediction: a car someone else drives or the server streams). It moves
   * there in the next step, pushes the own car out of its way and is never pushed itself. Created if it has no body.
   * Ignored for a car not here.
   */
  follow(i: number, pose: CarPose): void {
    const c = this.cars.get(i);
    if (!c) return;
    let v = this.vehicles.get(i);
    if (!v) {
      this.store(i, { ...pose });
      this.addVehicle(i, (v = this.spawn(i)));
    }
    if (this.resting.has(i)) this.wake(i);
    const b = v.chassis;
    const t = { x: pose.x, y: pose.y, z: pose.z }, q = { x: pose.qx, y: pose.qy, z: pose.qz, w: pose.qw };
    if (!this.followed.has(i)) {
      this.followed.add(i);
      this.dirty.add(i);
      b.setBodyType(this.pw.rapier.RigidBodyType.KinematicPositionBased, true);
      b.setTranslation(t, true);
      b.setRotation(q, true);
    }
    b.setNextKinematicTranslation(t);
    b.setNextKinematicRotation(q);
  }

  /**
   * A followed car the server no longer streams: dynamic again, at rest on `pose` (where the server says it stands).
   * Over ground not loaded it keeps no body (nothing would hold it up), as a car resting in a chunk not loaded; it
   * gets one near a player once the ground is there (updateProximity).
   */
  release(i: number, pose: CarPose): void {
    if (!this.followed.delete(i)) return;
    this.dirty.add(i);
    if (!this.hasGround(pose.x, pose.z)) {
      this.dropVehicle(i);
      this.store(i, { ...pose });
      this.forgetIfHome(i);
      return;
    }
    const b = this.vehicles.get(i)!.chassis;
    b.setBodyType(this.pw.rapier.RigidBodyType.Dynamic, false);
    b.setTranslation({ x: pose.x, y: pose.y, z: pose.z }, false);
    b.setRotation({ x: pose.qx, y: pose.qy, z: pose.qz, w: pose.qw }, false);
    b.setLinvel({ x: 0, y: 0, z: 0 }, false);
    b.setAngvel({ x: 0, y: 0, z: 0 }, false);
    b.sleep();
    this.store(i, { ...pose });
  }

  /**
   * Driverless car i at rest on `pose` (client: where the server's slow state has it): a followed car is released
   * there; a physics car is set there with no velocity, asleep. No-op while someone drives it, or if it is not here.
   */
  place(i: number, pose: CarPose): void {
    const c = this.cars.get(i);
    if (!c || c.driver !== null) return;
    if (this.followed.has(i)) return this.release(i, pose);
    const v = this.vehicles.get(i);
    if (v) {
      const b = v.chassis;
      b.setTranslation({ x: pose.x, y: pose.y, z: pose.z }, false);
      b.setRotation({ x: pose.qx, y: pose.qy, z: pose.qz, w: pose.qw }, false);
      b.setLinvel({ x: 0, y: 0, z: 0 }, false);
      b.setAngvel({ x: 0, y: 0, z: 0 }, false);
      b.sleep();
    }
    this.store(i, { ...pose });
    this.forgetIfHome(i);
  }

  /** The home pose of car i (manifest or tile); undefined if it is not here. */
  homePose(i: number): CarPose | undefined {
    const c = this.cars.get(i);
    return c && { ...c.home };
  }

  /** Cars currently followed (see follow). */
  following(): ReadonlySet<number> {
    return this.followed;
  }

  /** The cars within r of `at` (stored poses), ascending, for nearestEnterableCar (full: no seat left). */
  candidates(at: { x: number; z: number }, r: number): { id: number; x: number; z: number; full: boolean }[] {
    return this.grid.near(at.x, at.z, r).map((id) => {
      const s = this.cars.get(id)!.pose;
      return { id, x: s.x, z: s.z, full: this.taken(id).every((t) => t) };
    });
  }

  /** Player `id` takes car i: returns its (occupied, awake) Vehicle. */
  enter(i: number, id: PlayerId): Vehicle {
    const c = this.cars.get(i);
    if (!c) throw new Error(`car pool: no car ${i} here`);
    let v = this.vehicles.get(i);
    if (!v) this.addVehicle(i, (v = this.spawn(i)));
    if (this.resting.has(i)) this.wake(i);
    if (this.followed.has(i)) {
      // a streamed stand-in becomes the own (dynamic) car where it stands
      this.followed.delete(i);
      v.chassis.setBodyType(this.pw.rapier.RigidBodyType.Dynamic, true);
    }
    c.driver = id;
    this.dirty.add(i);
    v.setOccupied(true);
    return v;
  }

  /** The driver leaves car i where it is: parking brake on, radio off. */
  exit(i: number): void {
    const c = this.cars.get(i);
    if (!c || c.driver === null) return;
    const v = this.vehicles.get(i)!;
    v.setOccupied(false);
    this.store(i, v.pose());
    c.driver = null;
    c.radio = null;
  }

  /** Whether car i stands more than 5 cm or 2° away from its home (false if it is not here). */
  isMoved(i: number): boolean {
    const c = this.cars.get(i);
    if (!c) return false;
    const v = this.vehicles.get(i);
    const p = v ? v.pose() : c.pose;
    const h = c.home;
    if (Math.hypot(p.x - h.x, p.y - h.y, p.z - h.z) > MOVED_DIST) return true;
    const dot = Math.min(1, Math.abs(p.qx * h.qx + p.qy * h.qy + p.qz * h.qz + p.qw * h.qw));
    return 2 * Math.acos(dot) > MOVED_ANGLE;
  }

  /**
   * Puts driverless car i back on its home spot (asleep, as when it was first created). No-op while driven or followed.
   * Its chunk not loaded: it is forgotten (its tile has it at home).
   */
  reset(i: number): void {
    const c = this.cars.get(i);
    if (!c || this.occupied(i) || this.followed.has(i)) return;
    this.store(i, { ...c.home });
    const v = this.vehicles.get(i);
    if (v) this.dropVehicle(i);
    if (this.forgetIfHome(i)) return;
    if (v) this.addVehicle(i, this.spawn(i, true));
  }

  /** Indices of the physics cars whose chassis is awake. */
  awake(): number[] {
    const out: number[] = [];
    // (a car at rest is locked: awake or not, it does not move)
    for (const [i, v] of this.vehicles) if (!this.resting.has(i) && !v.chassis.isSleeping()) out.push(i);
    return out.sort((a, b) => a - b);
  }

  /** Ids of the physics cars somebody sits in (only cars with a body can be streamed). */
  occupiedWithBody(): number[] {
    const out: number[] = [];
    for (const i of this.vehicles.keys()) if (this.occupied(i)) out.push(i);
    return out;
  }

  /** Number of physics cars (debug/tests). */
  physicsCount(): number {
    return this.vehicles.size;
  }

  /** (A new car stands at home, free: not displaced, so nothing to flush.) */
  private put(id: number, home: CarPose, type: number | undefined, color: number): void {
    const t = carTypeOf(type);
    this.cars.set(id, { pose: { ...home }, home, type: t, color, driver: null, riders: CAR_SEATS[t].seats.map(() => null), radio: null, loaded: true, seq: ++this.puts });
    this.grid.set(id, home.x, home.z);
    this.sorted = null;
  }

  /** Car i's stored pose becomes p (a new object). */
  private store(i: number, p: CarPose): void {
    this.cars.get(i)!.pose = p;
    this.grid.set(i, p.x, p.z);
    this.dirty.add(i);
  }

  private addVehicle(i: number, v: Vehicle): void {
    this.vehicles.set(i, v);
    this.byHandle.set(v.chassis.handle, i);
    this.dirty.add(i);
  }

  /** Disposes car i's physics car. */
  private dropVehicle(i: number): void {
    const v = this.vehicles.get(i)!;
    this.byHandle.delete(v.chassis.handle);
    this.resting.delete(i);
    unrest(this.pw, v.chassis.handle);
    v.dispose();
    this.vehicles.delete(i);
    this.lastAwake.delete(i);
    this.dirty.add(i);
  }

  /** Brings the displaced set up to date for the cars that may have changed. */
  private flush(): void {
    for (const i of this.dirty) {
      if (this.cars.has(i) && (this.occupied(i) || this.followed.has(i) || this.isMoved(i))) this.disp.add(i);
      else this.disp.delete(i);
      this.changed.add(i);
    }
    this.dirty.clear();
  }

  /** Car i, its chunk not loaded and nothing displacing it (occupied, followed, moved), is dropped with its body. */
  private forgetIfHome(i: number): boolean {
    const c = this.cars.get(i);
    if (!c || c.loaded || this.occupied(i) || this.followed.has(i) || this.isMoved(i)) return false;
    if (this.vehicles.has(i)) this.dropVehicle(i);
    this.cars.delete(i);
    this.grid.delete(i);
    this.dirty.add(i);
    this.sorted = null;
    return true;
  }
}
