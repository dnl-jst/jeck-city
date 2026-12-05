import type RAPIER from '@dimforge/rapier3d-compat';
import { SortedIds } from '../world/grid';
import type { TileObjects } from '../world/objtile';
import { TUNING } from './tuning';
import { LYING_PROP_GROUPS, onAfterStep, onBeforeStep, PROP_GROUPS, removeFixedBody, watchBodies, type PhysicsWorld } from './world';

const T = TUNING.props;
const KMH = 1 / 3.6;
/** A knocked lamp slower than this (m/s, rad/s) for this many ticks is put to sleep. */
const LAMP_CALM_LINVEL = 0.15;
const LAMP_CALM_ANGVEL = 0.3;
const LAMP_CALM_TICKS = 30;
/** Ticks after the knock before damping starts (1 s: the topple is unchanged). */
const LAMP_DAMP_AFTER = 60;

/** Deterministic [0,1) value of a world position and a channel number (prop variation, same on every machine). */
export function propHash(x: number, z: number, k: number): number {
  const s = Math.sin(x * 12.9898 + z * 78.233 + k * 37.719) * 43758.5453;
  return s - Math.floor(s);
}

/** Overall scale of the tree at (x, z); the renderer uses the same value. */
export function treeScale(x: number, z: number): number {
  return 0.75 + 0.55 * propHash(x, z, 1);
}

type Vec3 = { x: number; y: number; z: number };

export type PropPose = { x: number; y: number; z: number; qx: number; qy: number; qz: number; qw: number };

/**
 * One lamp: home = the foot of its post on the ground. Standing: `post` (its collider on its chunk's body). Not standing
 * (knocked over or followed): `body` while it has one, else it lies at `rest` (its chunk is not loaded). loaded: its
 * chunk is loaded. calm: consecutive calm ticks (see settle); age: ticks since knocked over.
 */
type Lamp = { readonly home: Vec3; post: RAPIER.Collider | null; body: RAPIER.RigidBody | null; rest: PropPose | null; loaded: boolean; calm: number; age: number };

/**
 * Trees and street lamps as physics bodies. Trees are fixed trunks. Lamps are fixed posts until a car (a dynamic
 * body of at least breakerMinMass) is about to touch one faster than lampBreakKmh: then the lamp turns dynamic,
 * gets a forward kick and spin so it topples away from the car, and the car loses the momentum it handed over.
 * Slower cars stop at the post. A knocked-down lamp no longer collides with car bodies (a bumper pushing the foot
 * would hold the post upright and shove it down the road); the wheel rays roll over it. Lamp bodies have their origin
 * at the foot of the post; trunks and posts stand where their tile says (the terrain under them), like the rendered props.
 *
 * Every trunk and every standing post is a collider on its chunk's fixed body: a city's ~14k props as bodies of their
 * own made each step and each body scan (replay's save/restore, rapier.js bookkeeping) walk ~14k bodies. A lamp gets
 * a body of its own only when it leaves the post (knocked over, or followed): its collider moves from the chunk's body
 * to a new body at the same pose. standUp removes that body and puts a post collider back on the chunk's body. One
 * body per chunk, not one for all: in rapier 0.21 adding or removing a collider on a fixed body wakes every body
 * resting on that body's other colliders, so a shared one would wake every lying lamp on each chunk load anywhere.
 *
 * Lamps by id: those of the loaded chunks (addChunk, removeChunk) plus the ones not standing, which keep their pose,
 * lying without a body, while their chunk is not loaded. Trees come and go with their chunk.
 */
export class StreetProps {
  /** Lamps in the world (ids 0 … count − 1). */
  readonly count: number;
  private readonly lamps = new Map<number, Lamp>();
  /** Lamps that left their post (knocked over or followed) → their own body (dynamic or kinematic). */
  private readonly bodies = new Map<number, RAPIER.RigidBody>();
  /** Lamps not standing, ascending. */
  private readonly down = new SortedIds();
  /** Own body handle → lamp. */
  private readonly lampOf = new Map<number, number>();
  /** Lamps whose body was awake at the last settle pass, and lamps whose body was touched from outside a step since. */
  private awakeLamps = new Set<number>();
  private touched = new Set<number>();
  /** Lamp bodies the last settle pass looked at (diagnostics, tests). */
  visited = 0;
  /** Collider handle → lamp index, for standing lamps only. */
  private readonly standing = new Map<number, number>();
  private readonly fallen: number[] = [];
  /** Per chunk key: its trunks, and its lamps' first id and number. */
  private readonly chunks = new Map<string, { body: RAPIER.RigidBody | null; firstId: number; lamps: number }>();
  /** Lamp id → its chunk's key (for its post's body). */
  private readonly lampChunk = new Map<number, string>();
  /** Lying lamps given a body again since the last step: Rapier wakes a body whose collider is new, so they go back to sleep after it. */
  private readonly drowsy = new Set<RAPIER.RigidBody>();
  private readonly unsubscribe: () => void;
  private readonly unsubscribeAfter: () => void;
  private readonly unwatch: () => void;

  /** No lamps or trees yet, for a world of `count` lamps (ids 0 … count − 1): they come per chunk (addChunk). */
  constructor(private readonly pw: PhysicsWorld, count = 0) {
    this.count = count;
    this.unsubscribe = onBeforeStep(pw, () => { this.checkHits(); this.settle(); });
    this.unsubscribeAfter = onAfterStep(pw, () => {
      for (const b of this.drowsy) if (b.isValid()) b.sleep();
      this.drowsy.clear();
    });
    this.unwatch = watchBodies(pw.world, { touched: (h) => { const i = this.lampOf.get(h); if (i !== undefined) this.touched.add(i); } });
  }

  /**
   * Chunk `key`'s lamps (ids firstId …) and trees from its tile (y: the ground at the foot). A lamp still here (not
   * standing) keeps its state, and gets a resting body again. Throws if the chunk is loaded.
   */
  addChunk(key: string, firstId: number, lamps: TileObjects['lamps'], trees: TileObjects['trees']): void {
    if (this.chunks.has(key)) throw new Error(`street props: chunk ${key} is already loaded`);
    // the chunk's fixed body first (none without trees and lamps), then its trunks in tile order, then the posts
    const body = trees.length + lamps.length > 0 ? this.pw.world.createRigidBody(this.pw.rapier.RigidBodyDesc.fixed()) : null;
    this.chunks.set(key, { body, firstId, lamps: lamps.length });
    for (const t of trees) this.trunk(t.x, t.y, t.z, body!);
    for (let k = 0; k < lamps.length; k++) this.lampChunk.set(firstId + k, key);
    lamps.forEach((l, k) => {
      const had = this.lamps.get(firstId + k);
      if (!had) return this.addLamp(firstId + k, { x: l.x, y: l.y, z: l.z });
      had.loaded = true;
      if (had.rest) {
        // lying where it was left: asleep there, as it was when its chunk went
        const desc = this.pw.rapier.RigidBodyDesc.dynamic().setSleeping(true).setLinearDamping(T.lampLinearDamping).setAngularDamping(T.lampAngularDamping);
        this.drowsy.add(this.ownBody(firstId + k, desc, had.rest));
        had.age = LAMP_DAMP_AFTER;
        had.rest = null;
      }
    });
  }

  /** Chunk `key` unloads: its trunks and standing lamps go; lamps not standing keep their pose, without a body. */
  removeChunk(key: string): void {
    const c = this.chunks.get(key);
    if (!c) return;
    for (let id = c.firstId; id < c.firstId + c.lamps; id++) {
      this.lampChunk.delete(id);
      const l = this.lamps.get(id);
      if (!l) continue;
      l.loaded = false;
      if (l.post) {
        this.standing.delete(l.post.handle); // (the collider goes with the chunk's body below)
        this.lamps.delete(id);
      } else if (l.body) {
        l.rest = this.lampPose(id)!;
        this.lampOf.delete(l.body.handle);
        this.pw.world.removeRigidBody(l.body);
        this.bodies.delete(id);
        l.body = null;
      }
    }
    if (c.body) removeFixedBody(this.pw, c.body); // (its trunks and posts with it)
    this.chunks.delete(key);
  }

  /**
   * Ids of the lamps not standing (knocked over, followed, or lying in a chunk not loaded), ascending; kept sorted as
   * lamps fall and stand up. Changes in place: copy it to go over it while standing lamps up.
   */
  downIds(): readonly number[] {
    return this.down.list;
  }

  /** Indices of lamps knocked over since the last call. */
  takeFallen(): number[] {
    return this.fallen.splice(0);
  }

  /** Whether lamp i is still standing (a lamp not here stands at its tile's spot). */
  isStanding(i: number): boolean {
    return !this.down.has(i);
  }

  /** Whether lamp i lies on the ground simulated (dynamic) and asleep, or lies in a chunk not loaded: nothing more to stream. */
  isResting(i: number): boolean {
    const l = this.lamps.get(i);
    if (!l || l.post) return false;
    return l.body ? l.body.isDynamic() && l.body.isSleeping() : true;
  }

  /** Puts lamp i back on its home spot: fixed, upright, solid for cars again (forgotten if its chunk is not loaded). */
  standUp(i: number): void {
    const l = this.lamps.get(i);
    if (!l || l.post) return; // standing, or not here
    if (l.body) {
      this.bodies.delete(i);
      this.lampOf.delete(l.body.handle);
      // (rapier.js rescans every collider wrapper on removeRigidBody, ~15k here: about a millisecond, fine for a rare
      // stand-up)
      this.pw.world.removeRigidBody(l.body);
      l.body = null;
    }
    l.rest = null;
    this.down.delete(i);
    if (l.loaded) this.placePost(i);
    else this.lamps.delete(i); // its tile has it standing
  }

  /** Lamp i as a kinematic body on `pose` (a lamp the server streams); lying groups, never breaks by itself. Ignored for a lamp not here. */
  follow(i: number, pose: PropPose): void {
    const R = this.pw.rapier;
    const l = this.lamps.get(i);
    if (!l) return;
    const t = { x: pose.x, y: pose.y, z: pose.z }, q = { x: pose.qx, y: pose.qy, z: pose.qz, w: pose.qw };
    let b = this.bodies.get(i);
    if (b?.bodyType() === R.RigidBodyType.KinematicPositionBased) {
      b.setNextKinematicTranslation(t);
      b.setNextKinematicRotation(q);
      return;
    }
    if (!b && !l.post) {
      b = this.ownBody(i, R.RigidBodyDesc.kinematicPositionBased(), pose);
      l.rest = null;
    }
    b ??= this.leavePost(i, R.RigidBodyDesc.kinematicPositionBased());
    b.setBodyType(R.RigidBodyType.KinematicPositionBased, true);
    b.setTranslation(t, true);
    b.setRotation(q, true);
    b.setNextKinematicTranslation(t);
    b.setNextKinematicRotation(q);
  }

  /** Pose of lamp i (origin at the foot of the post); undefined if it is not here. */
  lampPose(i: number): PropPose | undefined {
    const l = this.lamps.get(i);
    if (!l) return undefined;
    if (l.body) {
      const p = l.body.translation(), q = l.body.rotation();
      return { x: p.x, y: p.y, z: p.z, qx: q.x, qy: q.y, qz: q.z, qw: q.w };
    }
    if (l.rest) return { ...l.rest };
    return { x: l.home.x, y: l.home.y, z: l.home.z, qx: 0, qy: 0, qz: 0, qw: 1 };
  }

  dispose(): void {
    this.unsubscribe();
    this.unsubscribeAfter();
    this.unwatch();
  }

  /** A tree trunk at (x, y, z) (foot on the ground) on its chunk's body. */
  private trunk(x: number, y: number, z: number, body: RAPIER.RigidBody): RAPIER.Collider {
    const k = treeScale(x, z);
    return this.pw.world.createCollider(
      this.pw.rapier.ColliderDesc.cylinder((T.trunkHeight * k) / 2, T.trunkRadius * k).setTranslation(x, y + (T.trunkHeight * k) / 2, z)
        .setCollisionGroups(PROP_GROUPS),
      body,
    );
  }

  /** A new standing lamp i at `home`. */
  private addLamp(i: number, home: Vec3): void {
    this.lamps.set(i, { home, post: null, body: null, rest: null, loaded: true, calm: 0, age: 0 });
    this.placePost(i);
  }

  /**
   * A post collider for lamp i on its chunk's body, at its home spot; the lamp counts as standing. Adding it (and
   * removing it in leavePost) wakes, in rapier 0.21, every body resting on that chunk's other trunks and posts – a
   * local wake, unlike the per-world one the per-chunk bodies avoid.
   */
  private placePost(i: number): void {
    const l = this.lamps.get(i)!, h = l.home, body = this.chunks.get(this.lampChunk.get(i)!)!.body!;
    const c = this.pw.world.createCollider(this.lampCollider().setTranslation(h.x, h.y + T.lampHeight / 2, h.z).setCollisionGroups(PROP_GROUPS), body);
    l.post = c;
    this.standing.set(c.handle, i);
  }

  /**
   * Lamp i leaves its post: the post collider leaves its chunk's body, and a body of `desc`'s type with the lamp's
   * collider (lying groups) takes its place, upright on the home spot.
   */
  private leavePost(i: number, desc: RAPIER.RigidBodyDesc): RAPIER.RigidBody {
    const l = this.lamps.get(i)!, post = l.post!;
    this.standing.delete(post.handle);
    this.pw.world.removeCollider(post, false);
    l.post = null;
    const h = l.home;
    return this.ownBody(i, desc, { x: h.x, y: h.y, z: h.z, qx: 0, qy: 0, qz: 0, qw: 1 });
  }

  /** Lamp i (not standing) gets a body of `desc`'s type at `pose`, with the lamp's collider (lying groups). */
  private ownBody(i: number, desc: RAPIER.RigidBodyDesc, pose: PropPose): RAPIER.RigidBody {
    const { world } = this.pw;
    const b = world.createRigidBody(desc.setTranslation(pose.x, pose.y, pose.z).setRotation({ x: pose.qx, y: pose.qy, z: pose.qz, w: pose.qw }).setCcdEnabled(true));
    world.createCollider(this.lampCollider().setTranslation(0, T.lampHeight / 2, 0).setCollisionGroups(LYING_PROP_GROUPS), b);
    this.bodies.set(i, b);
    this.lampOf.set(b.handle, i);
    this.touched.add(i); // (new: not in the active set before its first step)
    this.lamps.get(i)!.body = b;
    this.down.add(i);
    return b;
  }

  private lampCollider(): RAPIER.ColliderDesc {
    return this.pw.rapier.ColliderDesc.cylinder(T.lampHeight / 2, T.lampRadius).setMass(T.lampMass);
  }

  /** Before every step: fast cars about to touch a standing lamp (within the distance they cover this step) break it. */
  private checkHits(): void {
    if (this.standing.size === 0) return;
    const { rapier: R, world } = this.pw;
    const V = TUNING.vehicle;
    const min = T.lampBreakKmh * KMH;
    const hits: [number, RAPIER.RigidBody][] = [];
    world.forEachActiveRigidBody((car) => {
      if (!car.isDynamic() || car.mass() < T.breakerMinMass) return;
      const v = car.linvel();
      const speed = Math.hypot(v.x, v.z);
      if (speed < min) return;
      const m = speed * TUNING.world.dt + 0.05;
      const box = new R.Cuboid(V.width / 2 + m, V.height / 2 + m, V.length / 2 + m);
      world.intersectionsWithShape(car.translation(), car.rotation(), box, (c) => {
        hits.push([this.standing.get(c.handle)!, car]);
        return true;
      }, undefined, undefined, undefined, car, (c) => this.standing.has(c.handle));
    });
    for (const [i, car] of hits) this.knockOver(i, car);
  }

  /**
   * Puts knocked lamps to sleep once they have been nearly still for LAMP_CALM_TICKS: a long post on a triangle mesh
   * keeps jittering just above Rapier's own sleep threshold forever, and a lamp that never sleeps is never "resting".
   * Looks at the lamp bodies that can be awake: those in Rapier's active set, those touched from outside a step since
   * (new, woken, retyped: not in the active set yet) and those awake at the last pass (one asleep now gets calm 0, as a
   * pass over every lamp body gives it). A body asleep at two passes in a row has calm 0 already and is left out.
   */
  private settle(): void {
    const look = this.touched;
    this.touched = new Set();
    for (const i of this.awakeLamps) look.add(i);
    if (this.bodies.size > 0) {
      this.pw.world.forEachActiveRigidBody((b) => {
        const i = this.lampOf.get(b.handle);
        if (i !== undefined) look.add(i);
      });
    }
    this.awakeLamps = new Set();
    this.visited = 0;
    for (const i of look) {
      const b = this.bodies.get(i);
      if (!b) continue;
      this.visited++;
      const lamp = this.lamps.get(i)!;
      if (!b.isDynamic() || b.isSleeping()) { lamp.calm = 0; continue; }
      this.awakeLamps.add(i);
      if (++lamp.age === LAMP_DAMP_AFTER) {
        // a post on flat ground has no friction about its axis: undamped it rolls (and is streamed) for minutes
        b.setLinearDamping(T.lampLinearDamping);
        b.setAngularDamping(T.lampAngularDamping);
      }
      const l = b.linvel(), a = b.angvel();
      lamp.calm = Math.hypot(l.x, l.y, l.z) < LAMP_CALM_LINVEL && Math.hypot(a.x, a.y, a.z) < LAMP_CALM_ANGVEL ? lamp.calm + 1 : 0;
      if (lamp.calm >= LAMP_CALM_TICKS) b.sleep();
    }
  }

  private knockOver(i: number, car: RAPIER.RigidBody): void {
    if (!this.isStanding(i)) return; // two cars at once
    const lamp = this.leavePost(i, this.pw.rapier.RigidBodyDesc.dynamic());
    const v = car.linvel();
    const speed = Math.hypot(v.x, v.z);
    const dx = v.x / speed, dz = v.z / speed;
    // the car hands over the lamp's momentum (inelastic: both end up at the car's new speed)
    const keep = car.mass() / (car.mass() + T.lampMass);
    car.setLinvel({ x: v.x * keep, y: v.y, z: v.z * keep }, true);
    // centre of mass (half way up) at kick·v; ω = (dz, 0, −dx)·w turns the top (+y) towards (dx, 0, dz), so the post
    // falls away from the car while its foot (centre − w·h/2) stays just ahead of the bumper
    lamp.setLinvel({ x: v.x * T.lampKick, y: 0.5, z: v.z * T.lampKick }, true);
    const w = speed * T.lampSpin;
    lamp.setAngvel({ x: dz * w, y: 0, z: -dx * w }, true);
    this.lamps.get(i)!.age = 0;
    this.fallen.push(i);
  }
}
