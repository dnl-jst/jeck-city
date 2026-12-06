import { chunkKey, type WorldManifestV3 } from '../assets/manifest';
import type { BikeState, RiddenBike } from '../physics/bike';
import { BIKE_SPECS } from '../physics/biketypes';
import { CAR_SEATS } from '../physics/carseats';
import { CAR_SPECS } from '../physics/cartypes';
import { Character, type CharacterState } from '../physics/character';
import { BikeRacks, dismountSpot, ParkedBikes, type BikePose } from '../physics/parkedbikes';
import { StreetProps } from '../physics/props';
import { Trains } from '../physics/trains';
import { benchPlace } from '../transit';
import { surfaceY } from '../physics/surface';
import { TUNING } from '../physics/tuning';
import type { VehicleState } from '../physics/vehicle';
import { createPhysicsWorld, timeSlicer, type PhysicsWorld } from '../physics/world';
import type { TileSource } from '../world/source';
import { TRIANGLE_REACH } from '../world/prepare';
import { TiledWorld } from '../world/tiled-world';
import { NEUTRAL_INPUT, type PlayerInput } from '../net/codec';
import { ENTER_MAX_DIST, MAX_REPLAY_STEPS, TICK_HZ, type StationId } from '../net/constants';
import { approachPoint, boardingPath, boardSeconds, DRIVER_SEAT, pickSeat, toCarPoint } from './boarding';
import { CarPool, type PlayerId } from './cars';
import { carHitsPeople, separatePeople } from './collisions';
import { Ignition, type IgnitionEvent, type IgnitionState } from './ignition';
import { pickVehicle } from './pick';
import { Proxies } from './proxies';
import { restoreDynamicBodies, saveDynamicBodies, type OwnState } from './replay';
import { ResetTimers } from './resets';
import { canGetOut, exitFree, exitSpot, headingOf, nearestEnterableCar, type CarPose, type HeightFn } from './rules';
import { findSpawn } from './spawn';

type Vec3 = { x: number; y: number; z: number };
type XZ = { x: number; z: number };

/** A world as sim tiles: the version 3 manifest and where its tiles come from. */
export type TiledWorldSource = { manifest: WorldManifestV3; source: TileSource };

export type SimEvent =
  | { t: 'enter'; id: PlayerId; car: number; seat: number }
  /** E on foot next to a car someone else drives (and no free car in reach). */
  | { t: 'enterDenied'; id: PlayerId }
  /** E on foot next to a bike someone else rides (and nothing free in reach). */
  | { t: 'mountDenied'; id: PlayerId }
  | { t: 'exit'; id: PlayerId; car: number; seat: number }
  /** 'air': a helicopter that is not standing on the ground. */
  | { t: 'exitDenied'; id: PlayerId; reason: 'speed' | 'blocked' | 'air' }
  | { t: 'mount'; id: PlayerId; bike: number }
  /**
   * Off the bike: stepped (or jumped) off, or `crash`ed into something or hit by a car (the rider falls and lies for
   * TUNING.bike.getUpSeconds without control). heading: the bike's heading at that moment.
   */
  | { t: 'dismount'; id: PlayerId; bike: number; heading: number; crash: boolean }
  /** E on the bike with no free spot to step off to. */
  | { t: 'dismountDenied'; id: PlayerId }
  /** A rider rang the bell (H) at (x, z). */
  | { t: 'bell'; id: PlayerId; x: number; z: number }
  | { t: 'ignition'; car: number; e: IgnitionEvent }
  | { t: 'knock'; id: PlayerId; by: number }
  | { t: 'impact'; x: number; z: number; strength: number }
  | { t: 'lamp'; i: number };

/**
 * One player's state after a step. pos/vel: feet and velocity while walking (or down), chassis centre and velocity
 * while driving, the ground under the wheels and the velocity along the heading while riding. yaw: the player's last
 * input yaw. engine: ignition of the car they drive ('off' otherwise). falling: fell off a bike and has no control yet
 * (fallTicks: ticks left). pedalling: riding with the pedal input forward.
 */
export type PlayerSnapshot = {
  /** 'sit': riding along in a car as a passenger (`pass`; pos = the car's). carId is only the car driven. */
  mode: 'walk' | 'drive' | 'down' | 'ride' | 'sit';
  pos: Vec3;
  vel: Vec3;
  /** The camera's yaw (the input's), and the way the body faces (turns towards where it walks; what others see). */
  yaw: number;
  facing: number;
  carId: number | null;
  /** The car and seat (≥ 1) ridden along in, or null. */
  pass: { car: number; seat: number } | null;
  char: CharacterState;
  car: VehicleState | null;
  engine: IgnitionState;
  bikeId: number | null;
  bike: BikeState | null;
  falling: boolean;
  fallTicks: number;
  pedalling: boolean;
};

type Player = {
  /** car: the car driven. pass: the car and seat ridden along in as a passenger. Never both. */
  char: Character; car: number | null; pass: { car: number; seat: number } | null; yaw: number; use: boolean; jump: boolean;
  /** The bike ridden (id in ParkedBikes) and its controller, or null. */
  bike: number | null; ridden: RiddenBike | null;
  /** Where the figure faces (heading; follows the walking direction): E picks the car or bike in front. */
  facing: number;
  /** Ticks left lying after a bike crash (no control). */
  fallTicks: number;
  /** Riding with the pedal input forward (the remote rig turns the crank). */
  pedalling: boolean;
  /** Tick of the last bell rung (BELL_EVERY ticks apart at most: a held bell bit must not flood the snapshots). */
  bellTick: number;
};

/** Ticks between two car proximity updates (0.5 s, as in single player). */
const PROXIMITY_EVERY = 30;
/** Ticks between two idle-reset checks (1 s). */
const RESET_CHECK_EVERY = 60;
/** Feet above the surface when placed (spawn, getting out). */
const DROP = 0.02;
/** A spawn spot closer than this (m) to another player's feet is taken. */
const SPAWN_PERSON_GAP = 1;
const KMH = 1 / 3.6;
const DT = TUNING.world.dt;
/** Ticks without control after a bike crash (falling, lying, getting up). */
const FALL_TICKS = Math.round(TUNING.bike.getUpSeconds * TICK_HZ);
/** The facing turns towards the walking direction at this rate (1/s; as the rendered figure) above FACE_MIN_SPEED (m/s). */
const FACE_RATE = 12;
const FACE_MIN_SPEED = 0.2;
/** A rider's bell rings at most once per this many ticks (0.25 s). */
const BELL_EVERY = 15;
/** The spawn test's car footprint (plus a capsule radius) lies within this distance (m) of the car's centre. */
const SPAWN_CAR_REACH = Math.max(...Object.values(CAR_SPECS).map((c) => Math.hypot(c.length / 2 + TUNING.character.radius + 0.1, c.width / 2 + TUNING.character.radius + 0.1)));

/** m/s: the fastest the own figure or vehicle moves (the helicopter; cars, bikes and running are slower). */
export const FASTEST_SPEED = Math.max(
  TUNING.heli.maxSpeed, TUNING.vehicle.maxForwardKmh / 3.6, TUNING.character.runSpeed, ...Object.values(BIKE_SPECS).map((b) => b.sprintKmh / 3.6),
);
/** m: how far the largest vehicle reaches from its centre (half its diagonal; the helicopter's tail boom). */
export const VEHICLE_REACH = Math.max(...Object.values(CAR_SPECS).map((c) => Math.max(
  Math.hypot(c.length / 2, c.width / 2), c.fly ? Math.abs(c.fly.tail.z) + c.fly.tail.halfZ : 0,
)));
/**
 * m: a correction (replay) re-applies its inputs where the chunks within this distance of the own figure are loaded
 * (the need ring may still be loading); the client holds its prediction where they are not (see the client's
 * TileStreamer). It covers what the longest replay can touch: MAX_REPLAY_STEPS ticks at FASTEST_SPEED, the vehicle's
 * reach, and the spot beside it where one gets out (ENTER_MAX_DIST), plus TRIANGLE_REACH: a collision triangle of a
 * chunk not loaded reaches that far out of its chunk, so the chunks within the sum hold every triangle the path meets.
 */
export const GROUND_MARGIN = Math.ceil((FASTEST_SPEED * MAX_REPLAY_STEPS) / TICK_HZ + VEHICLE_REACH + ENTER_MAX_DIST + TRIANGLE_REACH);

/**
 * The shared simulation: physics world, street props, the car pool and the players, advanced one fixed tick
 * (TUNING.world.dt) per step(). DOM- and Three.js-free and deterministic (time is the tick counter), so the server,
 * the client's prediction and offline play all run the same code.
 */
export class WorldSim {
  tick = 0;
  private readonly list = new Map<PlayerId, Player>();
  /** Ignitions of the cars that have one (created when first asked for; dropped once off and the car gone). */
  private readonly ignitions = new Map<number, Ignition>();
  /** Cars whose last applied driver input brakes (brake lights). */
  private readonly brakes = new Set<number>();
  /** Cars whose driver holds the horn. */
  private readonly horns = new Set<number>();
  private readonly resets = new ResetTimers();
  private readonly proxies: Proxies;
  /** The underground trains (null in a world without transit). */
  readonly trains: Trains | null;
  /**
   * The tick the trains run on. The server (and offline play): its own tick. The client's prediction: the server's
   * tick its next input will be applied in (setTransitTick), so the train a player stands in is where the server has it.
   */
  private transitAt: number | null = null;
  /**
   * Players held (paced updateAround): their need ring misses a chunk that failed to load. They are not stepped
   * (inputs ignored, figure and vehicle frozen) until it is there; they stay in the game and in the snapshots.
   */
  private readonly held = new Set<PlayerId>();
  /** The cars and bikes the last correction (replay) needed but this sim does not hold (see missing). */
  private lacking: { cars: number[]; bikes: number[] } = { cars: [], bikes: [] };

  private constructor(
    readonly pw: PhysicsWorld, readonly cars: CarPool, readonly props: StreetProps, readonly bikes: ParkedBikes, readonly racks: BikeRacks,
    /** The manifest's spawn (where addPlayer puts players without a spot). */
    readonly spawn: WorldManifestV3['spawn'],
    /** The terrain height of the loaded tiles (throws outside them). */
    private readonly ground: HeightFn,
    transit: WorldManifestV3['transit'],
    private readonly foci: 'players' | readonly XZ[],
    /** The chunks of the world as sim tiles; and whether it holds every chunk ('all') or those around the players. */
    readonly tiled: TiledWorld,
    private readonly active: 'all' | 'players',
  ) {
    this.proxies = new Proxies(pw, cars, bikes);
    this.trains = transit ? new Trains(pw, transit) : null;
  }

  /** The tick the trains are at now (after the last step). */
  get transitTick(): number {
    return this.transitAt ?? this.tick;
  }

  /** The real time of the trains' tick 0 (ms since the epoch; the timetable runs on the clock), or null without trains. */
  get transitEpoch(): number | null {
    return this.trains?.model.epochMs ?? null;
  }

  /** The trains' clock: tick 0 was at `ms` (the client takes the server's; offline a chosen time of day). */
  setTransitEpoch(ms: number): void {
    if (!this.trains || this.trains.model.epochMs === ms) return;
    this.trains.model.epochMs = ms;
    this.trains.place(this.transitTick, this.playerPoints());
  }

  /** Client prediction: the trains run on the server's tick from here on (the next step moves them to tick + 1). */
  setTransitTick(tick: number): void {
    if (this.transitAt === tick) return;
    this.transitAt = tick;
    this.trains?.place(tick, this.playerPoints());
  }

  /**
   * Builds the world from sim tiles (the version 3 manifest and a tile source): active 'all' loads every chunk now and
   * never drops one (the server); 'players' loads chunks around the players as ensureAround is awaited (the client),
   * at creation those needed around the manifest spawn and the streamCity points. foci: where cars and parked bikes get
   * physics bodies ('players' = around every player, default). sliceMs: with 'all', let others run between the tiles
   * after this many ms ('players' builds its first chunks in one go). retry: with 'players', a failed first ensure is
   * made again once retry(err) resolves (it rejects to give up; without it the failure rejects create). startEmpty:
   * with 'players', load nothing at creation (the server: chunks come with the players, see updateAround's paced). Nothing
   * computes a height at load: the tiles carry the final poses.
   */
  static async create(
    a: TiledWorldSource,
    opts: { active: 'all' | 'players'; foci?: 'players' | XZ[]; sliceMs?: number; streamCity?: readonly XZ[]; retry?: (err: unknown) => Promise<void>; startEmpty?: boolean },
  ): Promise<WorldSim> {
    const active = opts.active;
    const pw = await createPhysicsWorld();
    const tw = TiledWorld.create(pw, a.manifest, a.source);
    const { dir, fields } = tw;
    const props = new StreetProps(pw, dir.total('lamp'));
    const cars = new CarPool(pw, dir.total('car'));
    const racks = new BikeRacks(pw);
    const bikes = new ParkedBikes(pw, dir.total('bike'));
    // bodies only where the terrain of a loaded chunk reaches
    cars.hasGround = bikes.hasGround = (x, z) => fields.covers(x, z);
    bikes.groundAt = (x, z) => (fields.covers(x, z) ? fields.heightAt(x, z) : null);
    tw.onChunk = (key, added, tile) => {
      const car = dir.firstId('car', key), bike = dir.firstId('bike', key), lamp = dir.firstId('lamp', key);
      if (added) {
        const o = tile!.objects;
        props.addChunk(key, lamp, o.lamps, o.trees);
        racks.addChunk(key, o.racks);
        cars.addChunk(car, o.parked);
        bikes.addChunk(bike, o.bikes);
        return;
      }
      const e = dir.entry(key)!, gone = (x: number, z: number) => chunkKey(x, z) === key;
      cars.removeChunk(car, e.cars);
      cars.leaveGround(gone);
      bikes.removeChunk(bike, e.bikes);
      bikes.leaveGround(gone);
      props.removeChunk(key);
      racks.removeChunk(key);
    };
    const sim = new WorldSim(pw, cars, props, bikes, racks, a.manifest.spawn, (x, z) => fields.heightAt(x, z), a.manifest.transit, opts.foci ?? 'players', tw, active);
    if (active === 'all') await tw.loadAll(timeSlicer(opts.sliceMs));
    else if (!opts.startEmpty) {
      for (;;) {
        try {
          await tw.ensure([a.manifest.spawn, ...(opts.streamCity ?? [])], 0);
          break;
        } catch (err) {
          if (!opts.retry) throw err;
          await opts.retry(err);
        }
      }
    }
    cars.updateProximity(sim.focusPoints());
    bikes.updateProximity(sim.focusPoints());
    // colliders created after the last world step are invisible to scene queries (spawn and exit tests) until the
    // next one; nothing is awake yet, so this step changes no state
    pw.world.step();
    return sim;
  }

  /**
   * A tiled world with active 'players': loads every chunk within the need distance of the players, the fixed foci
   * and `points` (a player about to be added, a teleport target), and drops those far from all of them. Resolves once
   * they are loaded; rejects, naming the chunk, if a tile fails to load. No-op for 'all'.
   * The new colliders take part in the next step at once, but scene queries (surface rays, the spawn test) see them only
   * after it: no world step happens here (even one of zero length changes what follows), so an
   * addPlayer right after stands the player on the terrain of the new chunks, not on a kerb or deck there.
   * budgetMs: time for building the want chunks fetched so far (nearest first), so that a chunk is built ahead, a little
   * per call, before it is needed (the client, every frame); 0 builds only the need chunks.
   */
  async ensureAround(points: readonly XZ[] = [], budgetMs = 0): Promise<void> {
    if (this.active === 'all') return;
    const foci = this.foci === 'players' ? [] : this.foci;
    await this.tiled.ensure([...this.playerPoints(), ...foci, ...points], budgetMs);
  }

  /**
   * As ensureAround, without waiting (TiledWorld.update): drops, adds what has arrived, starts the missing fetches. The
   * client calls it every frame; a slow tile holds nothing up.
   */
  updateAround(points: readonly XZ[] = [], budgetMs = 0, paced = false): void {
    if (this.active === 'all') return;
    const foci = this.foci === 'players' ? [] : this.foci, players = this.playerPoints();
    // paced (the server, every tick): the players' need rings complete now, the rest within budgetMs (TiledWorld's Pace)
    this.tiled.update([...players, ...foci, ...points], budgetMs, paced ? { urgent: players } : undefined);
    if (paced) this.holdUnready();
  }

  /** Whether player `id` is held: its surroundings are not complete (a tile failed), so it is not stepped (see held). */
  isHeld(id: PlayerId): boolean {
    return this.held.has(id);
  }

  /**
   * Holds the players with one of TiledWorld.unready()'s chunks within GROUND_MARGIN of them (what their next steps can
   * reach: a player merely within the need distance of a broken chunk plays on, and one who backs off is released),
   * releases the others.
   */
  private holdUnready(): void {
    const missing = this.tiled.unready(), now = new Set<PlayerId>();
    if (missing.length > 0) {
      const gone = new Set(missing);
      for (const [id, pl] of this.list) {
        const p = this.whereIs(pl);
        if (this.tiled.dir.near(p.x, p.z, GROUND_MARGIN).some((e) => gone.has(e.key))) now.add(id);
      }
    }
    for (const id of [...this.held]) if (!now.has(id)) this.freeze(id, false);
    for (const id of now) if (!this.held.has(id)) this.freeze(id, true);
  }

  /**
   * Holds (on) or releases player `id`. A car they drive is locked where it is meanwhile (no gravity into missing
   * ground): a wall for everyone else, who bumps into it as into a parked car that does not budge. A bike they ride needs
   * nothing: it is kinematic and moves only by its rider's input, which a held player does not get.
   */
  private freeze(id: PlayerId, on: boolean): void {
    if (on) this.held.add(id);
    else this.held.delete(id);
    const pl = this.list.get(id), v = pl && pl.car !== null ? this.cars.vehicle(pl.car) : null;
    if (!v) return;
    v.chassis.lockTranslations(on, true);
    v.chassis.lockRotations(on, true);
    if (on) {
      v.chassis.setLinvel({ x: 0, y: 0, z: 0 }, true);
      v.chassis.setAngvel({ x: 0, y: 0, z: 0 }, true);
    }
  }

  /**
   * Resolves once the need chunks around `points` are loaded, as later paced updateAround calls build them (the server:
   * a join or teleport target, kept among the update's points meanwhile); rejects naming a chunk that failed, or with
   * the reason of `signal` once it is aborted (the wait given up). At once with active 'all'.
   */
  readyAround(points: readonly XZ[], signal?: AbortSignal): Promise<void> {
    if (this.active === 'all') return Promise.resolve();
    return this.tiled.whenReady(points, signal);
  }

  /**
   * Adds player `id` at `at` (on the surface there) or, without it, at a free spot near the manifest spawn. The chunks
   * around that point must be loaded (await ensureAround first); throws if they are not.
   */
  addPlayer(id: PlayerId, at?: XZ): void {
    if (this.list.has(id)) throw new Error(`player ${id} exists`);
    const spawn = this.spawn, where = at ?? spawn;
    if (!this.tiled.ready([where])) {
      throw new Error(`addPlayer ${id}: the ground around (${where.x.toFixed(1)}, ${where.z.toFixed(1)}) is not loaded (await ensureAround first)`);
    }
    // cars and bikes near the new player must exist before the spawn test and the first step
    this.cars.updateProximity([...this.focusPoints(), where]);
    this.bikes.updateProximity([...this.focusPoints(), where]);
    let p: Vec3;
    if (at) {
      const ground = this.ground(at.x, at.z);
      p = { x: at.x, y: surfaceY(this.pw, at.x, at.z, ground + 3) ?? ground, z: at.z };
    } else {
      p = findSpawn(this.pw, { spawn }, this.ground, (x, z) => this.spawnTaken(x, z));
    }
    const char = new Character(this.pw, { x: p.x, y: p.y + DROP, z: p.z });
    this.list.set(id, {
      char, car: null, pass: null, yaw: spawn.heading, use: false, jump: false, bike: null, ridden: null, facing: spawn.heading, fallTicks: 0,
      pedalling: false, bellTick: -Infinity,
    });
  }

  /**
   * Where addPlayer(id) without a spot would put a figure now: the first free spot near the manifest spawn (up to
   * SPAWN_MAX_DIST from it, see findSpawn). The ground around the manifest spawn must be loaded; the ring around the spot
   * may need more (the server waits for it before it adds the player).
   */
  spawnSpot(): XZ {
    const p = findSpawn(this.pw, { spawn: this.spawn }, this.ground, (x, z) => this.spawnTaken(x, z));
    return { x: p.x, z: p.z };
  }

  /**
   * Whether addPlayer(id, {x, z}) can put a figure there: the chunks around it are loaded and terrain lies under it
   * (outside the directory, in a chunk beyond the terrain (0 × 0) or on a clipped tile's missing part there is none).
   */
  canPlace(x: number, z: number): boolean {
    return this.tiled.ready([{ x, z }]) && this.tiled.fields.covers(x, z);
  }

  /** Removes player `id`; a car they drove stays where it is with the engine off. */
  removePlayer(id: PlayerId): void {
    const pl = this.list.get(id);
    if (!pl) return;
    if (this.held.has(id)) this.freeze(id, false); // (its car is not left locked)
    if (pl.car !== null) this.leaveCar(pl.car);
    if (pl.pass) this.cars.stand(pl.pass.car, pl.pass.seat);
    if (pl.bike !== null) this.bikes.dismount(pl.bike, pl.ridden!); // the bike rolls out where it is
    pl.char.dispose();
    this.list.delete(id);
  }

  players(): Iterable<PlayerId> {
    return this.list.keys();
  }

  hasPlayer(id: PlayerId): boolean {
    return this.list.has(id);
  }

  /** Ignition of car i (engine sound and lights follow it). */
  ignition(i: number): Ignition {
    let ign = this.ignitions.get(i);
    if (!ign) this.ignitions.set(i, (ign = new Ignition()));
    return ign;
  }

  /** Whether car i's brake lights are on: its driver holds the brake or throttles against the direction of travel. */
  braking(i: number): boolean {
    return this.brakes.has(i);
  }

  /** Whether car i's driver holds the horn. */
  horning(i: number): boolean {
    return this.horns.has(i);
  }

  /** Sets the radio of the car player `id` drives; ignored on foot. */
  setRadio(id: PlayerId, station: StationId | null): void {
    const car = this.list.get(id)?.car;
    if (car !== null && car !== undefined) this.cars.setRadio(car, station);
  }

  /**
   * One tick. Inputs apply in map order (= arrival order: of two players pressing E at the same car, the first gets
   * it); players without an input get a neutral one (keeping their yaw). Then the rules, then the physics step.
   */
  step(inputs: ReadonlyMap<PlayerId, PlayerInput>): SimEvent[] {
    const ev: SimEvent[] = [];
    const order: [PlayerId, Player, PlayerInput][] = [];
    for (const [id, input] of inputs) {
      const pl = this.list.get(id);
      if (pl) order.push([id, pl, input]);
    }
    for (const [id, pl] of [...this.list].sort((x, y) => x[0] - y[0])) {
      if (!inputs.has(id)) order.push([id, pl, NEUTRAL_INPUT(pl.yaw)]);
    }

    // people first: a knockdown or push lands before this tick's walking input is applied
    carHitsPeople(this, ev);
    separatePeople(this);
    if (this.tick % RESET_CHECK_EVERY === 0) this.resets.update(this);

    for (const [id, pl, input] of order) if (!this.held.has(id)) this.useEdge(id, pl, input, ev);
    for (const i of [...this.ignitions.keys()].sort((a, b) => a - b)) {
      const ign = this.ignitions.get(i)!;
      for (const e of ign.update()) ev.push({ t: 'ignition', car: i, e });
      // (an ignition that is off holds nothing: the car gets a fresh one when asked for again)
      if (ign.state === 'off' && !this.cars.occupied(i)) this.ignitions.delete(i);
    }
    for (const [id, pl, input] of order) {
      if (!this.held.has(id)) this.applyInput(id, pl, input, ev);
      // held on foot (standing or knocked down): stays where it is, carried on by what carries it (a train's ground is
      // the train)
      else if (pl.car === null && pl.bike === null && !pl.pass) pl.char.rest();
    }

    if (this.tick % PROXIMITY_EVERY === 0) {
      const foci = this.focusPoints();
      this.cars.updateProximity(foci);
      this.bikes.updateProximity(foci);
    }
    this.trains?.advance(this.transitTick + 1, this.playerPoints());
    this.pw.step();
    if (this.transitAt !== null) this.transitAt++;
    this.cars.sync();
    this.bikes.sync();
    for (const [id, pl] of this.list) if (pl.car === null && pl.bike === null && !pl.pass && !this.held.has(id)) this.turnFacing(pl);
    for (const i of this.props.takeFallen()) ev.push({ t: 'lamp', i });
    this.tick++;
    return ev;
  }

  /**
   * Client prediction: the other players as stand-ins. walkers: feet of the other people on foot (kinematic capsules).
   * cars: poses of the cars the server streams (someone else drives them, or they roll); they are followed
   * kinematically. A car no longer in `cars` rests (dynamic, asleep) at rest(i) or its last pose. Cars local players
   * drive are never touched.
   */
  setProxies(walkers: ReadonlyMap<PlayerId, Vec3>, cars: ReadonlyMap<number, CarPose>, rest?: (i: number) => CarPose | null): void {
    this.proxies.setWalkers(walkers);
    this.proxies.setCars(cars, (i) => this.drivenLocally(i), rest);
  }

  /**
   * Client prediction: poses of the bikes the server streams (ridden by someone else, or rolling) are followed
   * kinematically; a bike no longer streamed rests at rest(i) or its last pose. Bikes local players ride are never touched.
   */
  setBikeProxies(bikes: ReadonlyMap<number, BikePose>, rest?: (i: number) => BikePose | null): void {
    this.proxies.setBikes(bikes, (i) => this.riddenLocally(i), rest);
  }

  /**
   * Client prediction: who else rides which bike (the server's slow state). Those bikes count as taken when getting
   * on. Bikes local players ride are never touched.
   */
  setRemoteRiders(riders: ReadonlyMap<number, PlayerId>): void {
    for (const i of this.bikes.ids()) {
      if (this.riddenLocally(i)) continue;
      const who = riders.get(i) ?? null;
      if (this.bikes.riderOf(i) !== who) this.bikes.setRider(i, who);
    }
  }

  /**
   * Client prediction: who else rides along in which car (car → player per seat, seat 0 unused), from the server's
   * slow state. Those seats count as taken when getting in. Seats local players sit on are never touched.
   */
  setRemotePassengers(riders: ReadonlyMap<number, readonly (PlayerId | null)[]>): void {
    for (const i of this.cars.ids()) {
      const seats = this.cars.ridersOf(i), from = riders.get(i);
      for (let s = 1; s < seats.length; s++) {
        const here = seats[s];
        if (here !== null && here !== undefined && this.list.get(here)?.pass?.car === i) continue;
        const who = from?.[s] ?? null;
        if (here === who) continue;
        if (who === null) this.cars.stand(i, s);
        else this.cars.sit(i, s, who);
      }
    }
  }

  /**
   * Client prediction: who else (not a player of this sim) sits in which car, from the server's slow state. Those cars
   * count as taken when getting in. Cars local players drive are never touched.
   */
  setRemoteDrivers(drivers: ReadonlyMap<number, PlayerId>): void {
    for (const i of this.cars.ids()) {
      if (this.drivenLocally(i)) continue;
      const d = drivers.get(i) ?? null;
      if (this.cars.driverOf(i) !== d) this.cars.setDriver(i, d);
    }
  }

  /**
   * Client reconciliation: puts player `id` into `from` (the server's state after the acknowledged input), then
   * re-applies `inputs` (the unacknowledged ones) step by step with pw.step(): only this player's input and getting
   * in/out, no rules for anyone else, no events, no tick advance. Every other dynamic body (pose, velocities, sleep)
   * and every lamp is put back afterwards, so only the own entity ends up on the new state. onStep(k) runs after
   * input k. Tiles: a state that needs a car or bike this sim does not hold is not applied (see missing); one in ground
   * that is not loaded is set without the steps (see groundReady). Neither throws.
   */
  replay(id: PlayerId, from: OwnState, inputs: readonly PlayerInput[], onStep?: (k: number) => void, transitTick?: number): void {
    const pl = this.list.get(id);
    if (!pl) throw new Error(`no player ${id}`);
    // a car or bike this sim never held (a client that did not load its chunk): the correction waits (see missing)
    const cars = [from.mode === 'drive' && from.car ? from.carId : null, from.mode === 'sit' ? from.pass?.car ?? null : null];
    const bikes = [from.mode === 'ride' && from.bike ? from.bikeId ?? null : null];
    this.lacking = {
      cars: cars.filter((c): c is number => c !== null && !this.cars.has(c)),
      bikes: bikes.filter((b): b is number => b !== null && !this.bikes.has(b)),
    };
    if (this.lacking.cars.length > 0 || this.lacking.bikes.length > 0) return;
    // the trains as they were when the server made `from`; they run along with the replayed steps
    if (transitTick !== undefined) {
      this.transitAt = transitTick;
      this.trains?.place(transitTick, this.playerPoints());
    }
    this.setOwn(id, pl, from);
    // tiles not loaded there: the state is set, the steps wait (getting out would ask the ground there; see groundReady)
    if (!this.groundReady(GROUND_MARGIN)) {
      this.cars.sync();
      this.bikes.sync();
      return;
    }
    // the own car; a ridden bike is kinematic and never among the saved bodies
    const ownBody = (): number => (pl.car !== null ? this.cars.vehicle(pl.car)!.chassis.handle : -1);
    const saved = saveDynamicBodies(this.pw.world, new Set([ownBody()]));
    this.props.takeFallen(); // replay runs between steps: nothing pending here
    const ev: SimEvent[] = [];
    inputs.forEach((input, k) => {
      this.useEdge(id, pl, input, ev);
      if (pl.car !== null) this.ignition(pl.car).update();
      this.applyInput(id, pl, input, ev);
      if (transitTick !== undefined) {
        this.trains?.advance(transitTick + k + 1);
        this.transitAt = transitTick + k + 1;
      }
      this.pw.step();
      onStep?.(k);
    });
    // (a parked bike mounted during the replay has lost its body: restoreDynamicBodies skips removed bodies)
    restoreDynamicBodies(this.pw.world, saved, new Set([ownBody()]));
    // lamps the replayed path knocked over: the original prediction did not (or did it in an earlier step)
    for (const i of this.props.takeFallen()) this.props.standUp(i);
    this.cars.sync();
    this.bikes.sync();
  }

  /**
   * The cars and bikes the last replay needed but this sim does not hold (a 'players' client that never loaded their
   * chunks). While any are listed, that correction was not applied and its prediction is skipped; the caller adopts them
   * (CarPool.adopt, ParkedBikes.adopt, from their tile entries) and the next replay applies.
   */
  missing(): { cars: number[]; bikes: number[] } {
    return { cars: [...this.lacking.cars], bikes: [...this.lacking.bikes] };
  }

  /**
   * Whether the chunks around every player (within the need distance, or `within` m) are loaded (always with active
   * 'all'). False within GROUND_MARGIN after a correction into unloaded ground: replay then set
   * the state without its steps; await ensureAround.
   */
  groundReady(within?: number): boolean {
    if (this.active === 'all') return true;
    const pts: XZ[] = [];
    for (const pl of this.list.values()) {
      const v = pl.car !== null ? this.cars.vehicle(pl.car) : null;
      pts.push(v ? v.pose() : this.whereIs(pl));
    }
    return this.tiled.ready(pts, within);
  }

  player(id: PlayerId): PlayerSnapshot {
    const pl = this.list.get(id);
    if (!pl) throw new Error(`no player ${id}`);
    const char = pl.char.saveState();
    if (pl.pass) {
      // riding along: where the car is (its physics car, or its resting pose)
      const v = this.cars.vehicle(pl.pass.car)?.saveState(), at = v ?? this.cars.pose(pl.pass.car)!;
      return {
        mode: 'sit', pos: { x: at.x, y: at.y, z: at.z }, vel: v ? { x: v.vx, y: v.vy, z: v.vz } : { x: 0, y: 0, z: 0 }, yaw: pl.yaw, facing: pl.facing,
        carId: null, pass: { ...pl.pass }, char, car: null, engine: 'off', bikeId: null, bike: null, falling: false, fallTicks: 0, pedalling: false,
      };
    }
    if (pl.car !== null) {
      const v = this.cars.vehicle(pl.car)!;
      const car = v.saveState();
      return {
        mode: 'drive', pos: { x: car.x, y: car.y, z: car.z }, vel: { x: car.vx, y: car.vy, z: car.vz }, yaw: pl.yaw, facing: pl.facing,
        carId: pl.car, pass: null, char, car, engine: this.ignition(pl.car).state, bikeId: null, bike: null, falling: false, fallTicks: 0, pedalling: false,
      };
    }
    if (pl.bike !== null) {
      const b = pl.ridden!.state();
      return {
        mode: 'ride', pos: { x: b.x, y: b.y, z: b.z }, vel: { x: Math.sin(b.heading) * b.speed, y: b.vy, z: Math.cos(b.heading) * b.speed },
        yaw: pl.yaw, facing: pl.facing, carId: null, pass: null, char, car: null, engine: 'off', bikeId: pl.bike, bike: b, falling: false, fallTicks: 0, pedalling: pl.pedalling,
      };
    }
    return {
      mode: pl.char.isDown() ? 'down' : 'walk', pos: pl.char.position(), vel: pl.char.velocity(), yaw: pl.yaw, facing: pl.facing,
      carId: null, pass: null, char, car: null, engine: 'off', bikeId: null, bike: null, falling: pl.fallTicks > 0, fallTicks: pl.fallTicks, pedalling: false,
    };
  }

  /** The bike player `id` rides (its controller: type, lean), or null. */
  riddenBike(id: PlayerId): RiddenBike | null {
    return this.list.get(id)?.ridden ?? null;
  }

  /** Players on foot (not in a car) in id order, with their characters: what collisions.ts works on. */
  onFoot(): { id: PlayerId; char: Character }[] {
    const out: { id: PlayerId; char: Character }[] = [];
    for (const [id, pl] of this.list) if (pl.car === null && pl.bike === null && !pl.pass) out.push({ id, char: pl.char });
    return out.sort((a, b) => a.id - b.id);
  }

  /** Players on a bike in id order, with their bikes: what collisions.ts checks cars against. */
  riders(): { id: PlayerId; bike: RiddenBike }[] {
    const out: { id: PlayerId; bike: RiddenBike }[] = [];
    for (const [id, pl] of this.list) if (pl.ridden) out.push({ id, bike: pl.ridden });
    return out.sort((a, b) => a.id - b.id);
  }

  /** A car hit rider `id` hard: they fall off as in a crash (the bike stops and stays), with the `dismount` event. */
  knockOffBike(id: PlayerId, ev: SimEvent[], thrown: { x: number; y: number; z: number }): void {
    const pl = this.list.get(id);
    if (pl?.ridden) this.crash(id, pl, ev, thrown);
  }

  /** Where every player is (the car they drive, the bike they ride, else their feet). */
  playerPoints(): XZ[] {
    const out: XZ[] = [];
    for (const pl of this.list.values()) out.push(this.whereIs(pl));
    return out;
  }

  private whereIs(pl: Player): XZ {
    if (pl.car !== null) return this.cars.pose(pl.car)!;
    if (pl.pass) return this.cars.pose(pl.pass.car)!;
    if (pl.ridden) return pl.ridden.state();
    return pl.char.position();
  }

  /** 'standing' (post upright), 'lying' (knocked over and asleep: nothing more to stream) or 'tipping' (knocked over, still moving or streamed). */
  lampState(i: number): 'standing' | 'tipping' | 'lying' {
    if (this.props.isStanding(i)) return 'standing';
    return this.props.isResting(i) ? 'lying' : 'tipping';
  }

  /** Ids of the lamps that are not standing, ascending (kept sorted; changes in place: see StreetProps.downIds). */
  lampsDown(): readonly number[] {
    return this.props.downIds();
  }

  /**
   * The displaced objects, ascending: cars occupied, followed or moved; bikes ridden, followed, moved or fallen; lamps
   * not standing. Kept as they change (no pass over the world); the arrays change in place.
   */
  displaced(): { cars: readonly number[]; bikes: readonly number[]; lamps: readonly number[] } {
    return { cars: this.cars.displaced(), bikes: this.bikes.displaced(), lamps: this.props.downIds() };
  }

  /** Test hook: advances the tick counter (which the idle resets run on) by n without stepping any physics. */
  advanceIdleTicks(n: number): void {
    this.tick += n;
  }

  /** Where cars need physics: every player (the car they drive, else their feet) or the fixed foci. */
  private focusPoints(): { x: number; z: number; y?: number }[] {
    if (this.foci !== 'players') return [...this.foci];
    // with their height: parked cars and bikes get bodies by 3-D distance to a player (the figure, the car driven or
    // ridden along in, the bike ridden, the pilot's helicopter)
    const out: { x: number; y: number; z: number }[] = [];
    for (const pl of this.list.values()) {
      const p = this.whereIs(pl) as XZ & { y?: number };
      out.push({ x: p.x, y: p.y ?? pl.char.position().y, z: p.z });
    }
    return out;
  }

  /**
   * Spawn spot taken by something scene queries may not see yet (players and cars created since the last step):
   * another player's feet within SPAWN_PERSON_GAP, or the footprint of a car (plus a capsule radius).
   */
  private spawnTaken(x: number, z: number): boolean {
    for (const pl of this.list.values()) {
      const p = pl.car !== null || pl.pass ? null : this.whereIs(pl);
      if (p && Math.hypot(p.x - x, p.z - z) < SPAWN_PERSON_GAP) return true;
    }
    const r = TUNING.character.radius + 0.1;
    // (a car whose footprint the spot touches has its centre within SPAWN_CAR_REACH)
    for (const i of this.cars.near(x, z, SPAWN_CAR_REACH)) {
      const c = this.cars.pose(i)!, V = CAR_SPECS[this.cars.typeOf(i)!];
      const dx = x - c.x, dz = z - c.z;
      if (Math.abs(dx) > V.length || Math.abs(dz) > V.length) continue;
      const h = headingOf(c), s = Math.sin(h), co = Math.cos(h);
      const along = dx * s + dz * co, across = dx * co - dz * s;
      if (Math.abs(along) < V.length / 2 + r && Math.abs(across) < V.width / 2 + r) return true;
    }
    return false;
  }

  /** E acts on its rising edge (held for several ticks = one action); not while lying after a bike crash. */
  private useEdge(id: PlayerId, pl: Player, input: PlayerInput, ev: SimEvent[]): void {
    if (input.use && !pl.use && pl.fallTicks === 0) {
      if (pl.car !== null || pl.pass) this.getOut(id, pl, ev);
      else if (pl.bike !== null) this.getOffBike(id, pl, ev);
      else if (!this.useBench(pl)) this.getIn(id, pl, ev);
    }
    pl.use = input.use;
  }

  /** Walking, riding or driving input for one step (after the ignitions advanced). */
  private applyInput(id: PlayerId, pl: Player, input: PlayerInput, ev: SimEvent[]): void {
    pl.yaw = input.yaw;
    // a jump (or a hop on the bike) takes off on the rising edge of the jump input, like one press of Space
    const jump = input.jump && !pl.jump;
    pl.jump = input.jump;
    if (pl.fallTicks > 0) {
      // fell off a bike: lying and getting up, no control
      pl.fallTicks--;
      pl.char.applyInput({ forward: 0, right: 0, run: false, yaw: input.yaw, jump: false });
    } else if (pl.bike !== null) {
      const r = pl.ridden!.applyInput({ pedal: input.forward, steer: input.right, sprint: input.run, hop: jump });
      pl.pedalling = input.forward > 0;
      if (input.bell && this.tick - pl.bellTick >= BELL_EVERY) {
        pl.bellTick = this.tick;
        const s = pl.ridden!.state();
        ev.push({ t: 'bell', id, x: s.x, z: s.z });
      }
      if (r.crashed) {
        // thrown on over the handlebar with the speed the bike hit the obstacle with
        const h = pl.ridden!.state().heading, v = r.crashSpeed;
        this.crash(id, pl, ev, { x: Math.sin(h) * v, y: TUNING.bike.crashUp, z: Math.cos(h) * v }, true);
      }
    } else if (pl.pass) {
      // riding along: nothing to control
    } else if (pl.car === null) {
      // sitting on a bench in a train, and not walking off it: at rest there
      if (this.trains && input.forward === 0 && input.right === 0 && !jump && !pl.char.isDown() && this.seated(pl)) pl.char.rest();
      else pl.char.applyInput({ forward: input.forward, right: input.right, run: input.run, yaw: input.yaw, jump });
    } else {
      const v = this.cars.vehicle(pl.car)!;
      const running = this.ignition(pl.car).state === 'running';
      const throttle = running ? input.forward : 0;
      if (v.spec.fly) {
        // the helicopter: Space climbs, Shift sinks (once the rotor runs)
        v.applyInput({ throttle, steer: input.right, brake: false, lift: running ? (input.brake ? 1 : 0) - (input.run ? 1 : 0) : 0 });
        this.brakes.delete(pl.car);
      } else {
        v.applyInput({ throttle, steer: input.right, brake: input.brake });
        if (input.brake || (input.forward < 0 && v.speed() > 1)) this.brakes.add(pl.car);
        else this.brakes.delete(pl.car);
      }
      if (input.horn === true) this.horns.add(pl.car);
      else this.horns.delete(pl.car);
    }
  }

  /** Whether a player of this sim drives car i. */
  private drivenLocally(i: number): boolean {
    const d = this.cars.driverOf(i);
    return d !== null && d !== undefined && this.list.get(d)?.car === i;
  }

  /** Whether a player of this sim rides bike i. */
  private riddenLocally(i: number): boolean {
    const r = this.bikes.riderOf(i);
    return r !== null && r !== undefined && this.list.get(r)?.bike === i;
  }

  /**
   * Puts player `id` into `s`: on or off the right bike, in or out of the right car (quietly: no events, no
   * door/ignition restart), then the state.
   */
  private setOwn(id: PlayerId, pl: Player, s: OwnState): void {
    const target = s.mode === 'drive' && s.car && s.carId !== null ? s.carId : null;
    const bikeTarget = s.mode === 'ride' && s.bike && s.bikeId !== null && s.bikeId !== undefined ? s.bikeId : null;
    if (pl.bike !== null && pl.bike !== bikeTarget) {
      this.bikes.dismount(pl.bike, pl.ridden!);
      pl.bike = null;
      pl.ridden = null;
      pl.char.setEnabled(true);
    }
    if (pl.car !== null && pl.car !== target) {
      this.leaveCar(pl.car);
      pl.car = null;
      pl.char.setEnabled(true);
    }
    const riding = s.mode === 'sit' && s.pass ? { ...s.pass } : null;
    if (pl.pass && (pl.pass.car !== riding?.car || pl.pass.seat !== riding.seat)) {
      this.cars.stand(pl.pass.car, pl.pass.seat);
      pl.pass = null;
      pl.char.setEnabled(true);
    }
    if (riding && !pl.pass) {
      this.cars.sit(riding.car, riding.seat, id);
      pl.pass = riding;
      pl.char.setEnabled(false);
    }
    pl.fallTicks = s.fallTicks ?? 0;
    pl.pedalling = false;
    if (bikeTarget !== null) {
      if (pl.bike === null) {
        pl.ridden = this.bikes.mount(bikeTarget, id);
        pl.bike = bikeTarget;
        pl.char.setEnabled(false);
      }
      pl.ridden!.restoreState(s.bike!);
    } else if (target !== null) {
      if (pl.car === null) {
        this.cars.enter(target, id);
        pl.car = target;
        pl.char.setEnabled(false);
      }
      this.cars.vehicle(target)!.restoreState(s.car!);
      const ign = this.ignition(target);
      if (s.ignition) ign.restore(s.ignition);
      else if (s.engine) ign.set(s.engine);
    } else {
      pl.char.restoreState(s.char);
    }
    pl.use = s.use ?? false;
    pl.jump = s.jump ?? false;
  }

  /**
   * E in a train: onto the nearest bench (the feet on its cushion; the clients draw whoever is there sitting), or off
   * it into the aisle. No state of its own: only where the person is. False if no bench is in reach.
   */
  private useBench(pl: Player): boolean {
    if (!this.trains || pl.char.isDown()) return false;
    const p = pl.char.position(), place = benchPlace(this.trains.states, p.x, p.y, p.z);
    if (!place) return false;
    if (place.on) pl.char.teleport({ x: place.aisle.x, y: place.aisle.y + DROP, z: place.aisle.z });
    else {
      pl.char.teleport({ x: place.seat.x, y: place.seat.y + DROP, z: place.seat.z });
      pl.facing = place.seat.yaw;
    }
    return true;
  }

  /** Whether the person is on a bench of a train (see useBench). */
  private seated(pl: Player): boolean {
    const p = pl.char.position();
    return benchPlace(this.trains!.states, p.x, p.y, p.z)?.on === true;
  }

  private getIn(id: PlayerId, pl: Player, ev: SimEvent[]): void {
    if (pl.char.isDown()) return; // knocked down: no getting into a car
    const pos = pl.char.position();
    const candidates = this.cars.candidates(pos, ENTER_MAX_DIST);
    const car = nearestEnterableCar(pos, candidates, ENTER_MAX_DIST);
    // a car and a bike in reach: the one the figure faces
    const bike = this.bikes.nearestMountable(pos);
    if (pickVehicle(pos, pl.facing, car === null ? null : this.cars.pose(car)!, bike === null ? null : this.bikes.pose(bike)!) === 'bike') {
      this.mountBike(id, pl, bike!, ev);
      return;
    }
    if (car === null) {
      // only a taken car or bike in reach: tell the player (their prediction may have put them in or on it)
      let taken: XZ | null = null, takenD = ENTER_MAX_DIST;
      for (const c of candidates) {
        const d = Math.hypot(c.x - pos.x, c.z - pos.z);
        if (c.full && d <= takenD) [taken, takenD] = [c, d];
      }
      const ridden = this.bikes.nearestRidden(pos);
      const which = pickVehicle(pos, pl.facing, taken, ridden === null ? null : this.bikes.pose(ridden)!);
      if (which === 'car') ev.push({ t: 'enterDenied', id });
      else if (which === 'bike') ev.push({ t: 'mountDenied', id });
      return;
    }
    // the seat behind the door they stand at; if it is taken, the free seat with the shortest walk round the car
    const at = this.cars.pose(car)!, type = this.cars.typeOf(car)!;
    const from = toCarPoint({ x: at.x, z: at.z, heading: headingOf(at) }, pos.x, pos.z);
    const seat = pickSeat(CAR_SPECS[type], CAR_SEATS[type], this.cars.taken(car), from);
    const moving = this.cars.vehicle(car);
    if (seat === null || (moving && !canGetOut(moving.speed()))) {
      ev.push({ t: 'enterDenied', id }); // full, or rolling too fast to get in
      return;
    }
    pl.jump = false;
    pl.char.setEnabled(false);
    if (seat === DRIVER_SEAT) {
      this.cars.enter(car, id);
      pl.car = car;
      // the engine waits until the figure has walked to the door and sits (the clients show that; here the player is in already)
      this.ignition(car).start(boardSeconds(boardingPath(CAR_SPECS[type], CAR_SEATS[type], seat, from)) * TICK_HZ);
    } else {
      this.cars.sit(car, seat, id);
      pl.pass = { car, seat };
    }
    ev.push({ t: 'enter', id, car, seat });
  }

  private getOut(id: PlayerId, pl: Player, ev: SimEvent[]): void {
    const i = pl.car ?? pl.pass!.car, seat = pl.pass?.seat ?? DRIVER_SEAT;
    const v = this.cars.vehicle(i);
    if (v?.spec.fly && v.wheelsInContact() < 2) {
      ev.push({ t: 'exitDenied', id, reason: 'air' });
      return;
    }
    if (v && !canGetOut(v.speed())) {
      ev.push({ t: 'exitDenied', id, reason: 'speed' });
      return;
    }
    // out on the own seat's side, behind its door
    const pose = v?.pose() ?? this.cars.pose(i)!, type = this.cars.typeOf(i)!, at = CAR_SEATS[type].seats[seat]!;
    const spot = exitSpot({ x: pose.x, z: pose.z, heading: headingOf(pose) },
      (x, z) => !v || exitFree(this.pw, this.ground, v.chassis, pose, x, z), CAR_SPECS[type].length,
      approachPoint(CAR_SEATS[type], seat).u, Math.sign(at.x)); // (where they end up after shutting the door behind them)
    if (!spot) {
      ev.push({ t: 'exitDenied', id, reason: 'blocked' });
      return;
    }
    if (pl.pass) {
      this.cars.stand(i, seat);
      pl.pass = null;
    } else {
      this.leaveCar(i);
      pl.car = null;
    }
    pl.char.setEnabled(true);
    const y = surfaceY(this.pw, spot.x, spot.z, pose.y + 1) ?? this.ground(spot.x, spot.z);
    pl.char.teleport({ x: spot.x, y: y + DROP, z: spot.z });
    pl.facing = headingOf(pose);
    ev.push({ t: 'exit', id, car: i, seat });
  }

  private mountBike(id: PlayerId, pl: Player, bike: number, ev: SimEvent[]): void {
    pl.ridden = this.bikes.mount(bike, id);
    pl.bike = bike;
    pl.jump = false;
    pl.char.setEnabled(false);
    ev.push({ t: 'mount', id, bike });
  }

  /** E on the bike: step off to the side (slow) or jump off and let the bike roll on (fast). */
  private getOffBike(id: PlayerId, pl: Player, ev: SimEvent[]): void {
    const r = pl.ridden!, s = r.state();
    const spot = dismountSpot(s, (x, z) => this.bikes.canStepOff(s, x, z));
    if (!spot) {
      ev.push({ t: 'dismountDenied', id });
      return;
    }
    if (Math.abs(s.speed) < TUNING.bike.dismountJumpKmh * KMH) r.restore({ ...s, speed: 0 });
    this.leaveBike(id, pl, spot, s, false, ev);
  }

  /**
   * Crashed into something or hit by a car: the rider falls next to the bike, which stays where it is, and is
   * `thrown` (m/s; slides out while lying, as a knocked-down walker).
   */
  private crash(id: PlayerId, pl: Player, ev: SimEvent[], thrown: { x: number; y: number; z: number }, over = false): void {
    const r = pl.ridden!, s = r.state();
    r.restore({ ...s, speed: 0 });
    // nowhere free to the side or behind (squeezed against a wall): fall where the bike is, never through the wall
    const spot = dismountSpot(s, (x, z) => this.bikes.canStepOff(s, x, z)) ?? { x: s.x, z: s.z };
    this.leaveBike(id, pl, spot, s, true, ev);
    pl.fallTicks = FALL_TICKS;
    // thrown from the saddle (the hips at about riderHips above the bike's ground), not from beside the bike
    pl.char.teleport({ x: s.x, y: s.y + TUNING.bike.riderHips - TUNING.character.radius, z: s.z });
    // head-on into something low enough (a car, a post): over the handlebar onto or over it
    const sp = Math.hypot(thrown.x, thrown.z);
    if (over && sp > 0) {
      const dx = thrown.x / sp, dz = thrown.z / sp, t = pl.char.throwOver(dx, dz, sp, thrown.y);
      pl.char.knock({ x: dx * t.speed, y: t.up, z: dz * t.speed }, FALL_TICKS);
    } else pl.char.knock(thrown, FALL_TICKS);
  }

  private leaveBike(id: PlayerId, pl: Player, spot: XZ, s: BikeState, crash: boolean, ev: SimEvent[]): void {
    const bike = pl.bike!;
    this.bikes.dismount(bike, pl.ridden!);
    pl.bike = null;
    pl.ridden = null;
    pl.pedalling = false;
    pl.char.setEnabled(true);
    const y = surfaceY(this.pw, spot.x, spot.z, s.y + 1) ?? this.ground(spot.x, spot.z);
    pl.char.teleport({ x: spot.x, y: y + DROP, z: spot.z });
    pl.facing = s.heading;
    ev.push({ t: 'dismount', id, bike, heading: s.heading, crash });
  }

  /** The facing follows the walking direction (as the rendered figure turns). */
  private turnFacing(pl: Player): void {
    if (pl.char.isDown()) return; // thrown or lying: turns again once up and walking
    const v = pl.char.velocity();
    if (Math.hypot(v.x, v.z) <= FACE_MIN_SPEED) return;
    const d = Math.atan2(v.x, v.z) - pl.facing;
    pl.facing += Math.atan2(Math.sin(d), Math.cos(d)) * Math.min(1, DT * FACE_RATE);
  }

  private leaveCar(i: number): void {
    this.cars.exit(i);
    this.ignitions.get(i)?.stop();
    this.brakes.delete(i);
    this.horns.delete(i);
  }
}
