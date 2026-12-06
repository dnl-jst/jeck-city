import { describe, expect, test } from 'vitest';
import type { CollisionAsset } from '../assets/collision';
import { heightAt, type TerrainGrid } from '../assets/terrain';
import type { TileObjects } from '../world/objtile';
import { RiddenBike } from './bike';
import { BikeRacks, dismountSpot, ParkedBikes, surfaceBelow } from './parkedbikes';
import { Vehicle } from './vehicle';
import { type PhysicsWorld } from './world';
import { countColliderScans, testWorld } from './world.test-util';

const KMH = 1 / 3.6;

function flat(): CollisionAsset {
  return {
    vertices: new Float32Array([-300, 0, -300, -300, 0, 300, 300, 0, 300, 300, 0, -300]),
    indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
    boundary: new Float32Array([-250, -250, 250, -250, 250, 250, -250, 250]),
  };
}

function grid(x0: number, z0: number, cols: number, rows: number, f: (x: number, z: number) => number): TerrainGrid {
  const heights = new Float32Array(cols * rows);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) heights[r * cols + c] = f(x0 + c, z0 + r);
  return { x0, z0, cols, rows, datum: 0, heights };
}

/** A bike as the pipeline plans one (x, z, no height yet). */
type PlannedBike = { x: number; z: number; heading: number; type: number; color: number; down?: boolean };
const bike = (x: number, z: number, heading = 0, type = 0): PlannedBike => ({ x, z, heading, type, color: 0 });

/**
 * A pool of `list` as ids 0 … n − 1 (one chunk's tile), each standing where the pipeline puts it: on the first static
 * surface below 1.5 m above the terrain (`terrain`, else y = 0), else on the terrain.
 */
function parked(pw: PhysicsWorld, list: readonly PlannedBike[], terrain?: TerrainGrid): ParkedBikes {
  const ground = (x: number, z: number) => (terrain ? heightAt(terrain, x, z) : 0);
  const bikes = new ParkedBikes(pw, list.length);
  bikes.groundAt = ground;
  bikes.addChunk(0, list.map((b) => {
    const g = ground(b.x, b.z);
    return { x: b.x, y: surfaceBelow(pw, b.x, b.z, g + 1.5) ?? g, z: b.z, heading: b.heading, type: b.type, color: b.color, down: b.down === true };
  }));
  return bikes;
}

/** Rack hoops of one chunk ('0_0') standing on the surface below them, as parked puts bikes (else at y = 0). */
function racksOn(pw: PhysicsWorld, list: { x: number; z: number; heading: number; kind: 0 | 1 }[]): BikeRacks {
  const racks = new BikeRacks(pw);
  racks.addChunk('0_0', list.map((r) => ({ ...r, y: surfaceBelow(pw, r.x, r.z, 1.5) ?? 0 })));
  return racks;
}

function steps(pw: PhysicsWorld, n: number, each?: () => void): void {
  for (let i = 0; i < n; i++) {
    each?.();
    pw.step();
  }
}

/** Angle (rad) between the body's up axis and world up. */
function tilt(q: { x: number; y: number; z: number; w: number }): number {
  return Math.acos(Math.max(-1, Math.min(1, 1 - 2 * (q.x * q.x + q.z * q.z))));
}

describe('parked bikes', () => {
  test('car pushes a parked bike and it stays upright', async () => {
    const pw = await testWorld(flat());
    const bikes = parked(pw, [bike(0, 0, Math.PI / 2)]);
    bikes.updatePhysics(0, 0);
    const car = new Vehicle(pw, { x: 0, z: -8, heading: 0 });
    car.setOccupied(true);
    let maxTilt = 0;
    steps(pw, 150, () => {
      car.applyInput({ throttle: car.speed() / KMH < 25 ? 1 : 0, steer: 0, brake: false });
      bikes.sync();
      const b = bikes.body(0)!;
      maxTilt = Math.max(maxTilt, tilt(b.rotation()));
    });
    bikes.sync();
    expect(Math.hypot(bikes.pose(0)!.x, bikes.pose(0)!.z)).toBeGreaterThan(1);
    expect(maxTilt).toBeLessThan(1 * Math.PI / 180);
  });

  test('ridden bike shoves a parked bike without crashing', async () => {
    const pw = await testWorld(flat());
    const bikes = parked(pw, [bike(0, 4, Math.PI / 2)]);
    bikes.updatePhysics(0, 0);
    const me = new RiddenBike(pw, 'dutch', { x: 0, y: 0, z: 0, heading: 0 }, 15 * KMH);
    let crashes = 0;
    steps(pw, 120, () => {
      if (me.applyInput({ pedal: me.state().speed / KMH < 15 ? 1 : 0, steer: 0, sprint: false, hop: false }).crashed) crashes++;
    });
    bikes.sync();
    expect(crashes).toBe(0);
    expect(bikes.pose(0)!.z).toBeGreaterThan(4.5);
  });

  test('mount keeps pose on a slope', async () => {
    const t = grid(-50, -50, 101, 101, (_x, z) => 0.08 * z);
    const pw = await testWorld({ vertices: new Float32Array(0), indices: new Uint32Array(0), boundary: new Float32Array(0) }, t);
    const bikes = parked(pw, [bike(0, 10, 0, 3)], t);
    bikes.updatePhysics(0, 10);
    steps(pw, 30, () => bikes.sync());
    bikes.sync();
    const ridden = bikes.mount(0, 7);
    expect(bikes.riderOf(0)).toBe(7);
    const ground = heightAt(t, 0, 10);
    expect(Math.abs(ridden.state().y - ground)).toBeLessThan(0.05);
    steps(pw, 10, () => ridden.applyInput({ pedal: 0, steer: 0, sprint: false, hop: false }));
    expect(ridden.state().y).toBeGreaterThan(ground - 0.05);
  });

  test('dismount rolls out', async () => {
    const pw = await testWorld(flat());
    const bikes = parked(pw, [bike(0, 0, 0, 0)]);
    const ridden = bikes.mount(0, 7);
    ridden.restore({ ...ridden.state(), speed: 20 * KMH });
    bikes.dismount(0, ridden);
    expect(bikes.riderOf(0)).toBeNull();
    steps(pw, 600, () => bikes.sync());
    bikes.sync();
    expect(bikes.pose(0)!.z).toBeGreaterThan(2);
    expect(bikes.body(0)!.linvel().z).toBeLessThan(0.05);
  });

  test('physics only near the player', async () => {
    const pw = await testWorld(flat());
    const bikes = parked(pw, [bike(0, 0), bike(70, 0), bike(200, 0)]);
    bikes.updatePhysics(0, 0);
    expect(bikes.activeIds()).toEqual([0]);
    const scans = countColliderScans(pw);
    bikes.updatePhysics(200, 0);
    expect(scans.n).toBe(0); // (bike 0's body dropped by removeBody: no scan of every collider wrapper)
    expect(bikes.activeIds()).toEqual([2]);
    expect(bikes.pose(0)!.x).toBeCloseTo(0, 2);
  });

  test('rack neighbours 0.5 m apart stay put when their bodies appear', async () => {
    const pw = await testWorld(flat());
    const bikes = parked(pw, [bike(0, 0, 0, 0), bike(0.5, 0, 0, 1), bike(1, 0, 0, 2)]);
    bikes.updatePhysics(0, 0);
    steps(pw, 60, () => bikes.sync());
    bikes.sync();
    expect(bikes.ids().map((i) => Math.round(bikes.pose(i)!.x * 100) / 100)).toEqual([0, 0.5, 1]);
  });

  test('nearest mountable is within reach and not ridden', async () => {
    const pw = await testWorld(flat());
    const bikes = parked(pw, [bike(0, 0), bike(3, 0)]);
    expect(bikes.nearestMountable({ x: 0.6, z: 0.4 })).toBe(0);
    expect(bikes.nearestMountable({ x: 10, z: 0 })).toBeNull();
    bikes.mount(0, 7);
    expect(bikes.nearestMountable({ x: 1.2, z: 0 })).toBe(1);
    expect(bikes.nearestRidden({ x: 1.2, z: 0 })).toBe(0);
    expect(bikes.nearestRidden({ x: 3.5, z: 0 })).toBeNull();
  });

  test('several bikes ridden at once, one rider each', async () => {
    const pw = await testWorld(flat());
    const bikes = parked(pw, [bike(0, 0), bike(3, 0), bike(6, 0)]);
    const a = bikes.mount(0, 4);
    bikes.mount(2, 9);
    expect(bikes.riddenIds()).toEqual([0, 2]);
    expect([0, 1, 2].map((i) => bikes.riderOf(i))).toEqual([4, null, 9]);
    bikes.dismount(0, a);
    expect(bikes.riddenIds()).toEqual([2]);
  });

  test('a followed bike is kinematic on the streamed pose, released it rests; reset puts a moved bike home', async () => {
    const pw = await testWorld(flat());
    const bikes = parked(pw, [bike(0, 0, 0, 0)]);
    bikes.updatePhysics(0, 0);
    expect(bikes.isMoved(0)).toBe(false);
    for (let k = 1; k <= 10; k++) {
      bikes.follow(0, { x: 0.1 * k, y: 0, z: 0, heading: 0.05 * k });
      pw.step();
    }
    expect(bikes.following().has(0)).toBe(true);
    expect(bikes.body(0)!.isKinematic()).toBe(true);
    expect(bikes.body(0)!.translation().x).toBeCloseTo(1, 3);
    expect(bikes.awake()).toEqual([]); // followed bikes are not the sim's own moving bikes
    bikes.release(0, { x: 2, y: 0, z: 0, heading: 0.5 });
    expect(bikes.body(0)!.isDynamic()).toBe(true);
    expect(bikes.pose(0)).toEqual({ x: 2, y: 0, z: 0, heading: 0.5 });
    expect(bikes.isMoved(0)).toBe(true);
    bikes.reset(0);
    expect(bikes.isMoved(0)).toBe(false);
    expect(bikes.body(0)!.translation().x).toBeCloseTo(0, 5);
  });
});

describe('falling over', () => {
  /** A car from z = −8 heading +z at up to `kmh`, for `n` steps; bikes synced after every step. */
  async function carInto(b: PlannedBike, kmh: number, n = 150) {
    const pw = await testWorld(flat());
    const bikes = parked(pw, [b]);
    bikes.updatePhysics(0, 0);
    const car = new Vehicle(pw, { x: 0, z: -8, heading: 0 });
    car.setOccupied(true);
    const fellAt: number[] = [];
    steps(pw, n, () => {
      car.applyInput({ throttle: car.speed() / KMH < kmh ? 1 : 0, steer: 0, brake: false });
      bikes.sync();
      fellAt.push(...bikes.takeFallen());
    });
    bikes.sync();
    return { pw, bikes, car, fellAt };
  }

  test('a car hitting a parked bike knocks it over to the side it pushes it to, the body stays upright', async () => {
    // heading π/2: forward +x, its left −z; the car comes from −z and pushes it to its right
    const { bikes, fellAt } = await carInto(bike(0, 0, Math.PI / 2), 25);
    expect(fellAt).toEqual([0]);
    expect(bikes.pose(0)!.fall).toBe(-1);
    expect(bikes.fallSide(0)).toBe(-1);
    expect(bikes.isMoved(0)).toBe(true);
    expect(tilt(bikes.body(0)!.rotation())).toBeLessThan(Math.PI / 180);
  });

  test('pushed to its left it falls to the left', async () => {
    const { bikes } = await carInto(bike(0, 0, -Math.PI / 2), 25);
    expect(bikes.fallSide(0)).toBe(1);
  });

  test('a lying bike no longer collides with the car: it drives on over it', async () => {
    const { bikes, car } = await carInto(bike(0, 0, Math.PI / 2), 25, 240);
    expect(bikes.fallSide(0)).not.toBe(0);
    expect(car.pose().z).toBeGreaterThan(5);
    expect(bikes.pose(0)!.z).toBeLessThan(car.pose().z - 3); // flung a little, not bulldozed along
  });

  test('a car creeping into a bike shoves it a little, then it tips over (not bulldozed down the street)', async () => {
    const { bikes, car } = await carInto(bike(0, 0, Math.PI / 2), 2, 1200);
    expect(bikes.fallSide(0)).toBe(-1);
    expect(bikes.pose(0)!.z).toBeGreaterThan(0.1);
    expect(bikes.pose(0)!.z).toBeLessThan(1);
    expect(car.pose().z).toBeGreaterThan(2);
  });

  test('a ridden bike knocks a parked one over and rides on without crashing', async () => {
    const pw = await testWorld(flat());
    const bikes = parked(pw, [bike(0, 4, Math.PI / 2)]);
    bikes.updatePhysics(0, 0);
    const me = new RiddenBike(pw, 'dutch', { x: 0, y: 0, z: 0, heading: 0 }, 15 * KMH);
    let crashes = 0;
    steps(pw, 120, () => {
      if (me.applyInput({ pedal: me.state().speed / KMH < 15 ? 1 : 0, steer: 0, sprint: false, hop: false }).crashed) crashes++;
      bikes.sync();
    });
    expect(bikes.fallSide(0)).not.toBe(0);
    expect(crashes).toBe(0);
    expect(me.state().z).toBeGreaterThan(6); // through it, not stopped
  });

  test('without decideFalls (client prediction) a hit only shoves; follow and place bring the fall', async () => {
    const pw = await testWorld(flat());
    const bikes = parked(pw, [bike(0, 0, Math.PI / 2)]);
    bikes.decideFalls = false;
    bikes.updatePhysics(0, 0);
    const car = new Vehicle(pw, { x: 0, z: -8, heading: 0 });
    car.setOccupied(true);
    steps(pw, 150, () => {
      car.applyInput({ throttle: car.speed() / KMH < 25 ? 1 : 0, steer: 0, brake: false });
      bikes.sync();
    });
    expect(bikes.fallSide(0)).toBe(0);
    bikes.follow(0, { x: 1, y: 0, z: 3, heading: 1, fall: 1 });
    expect(bikes.fallSide(0)).toBe(1);
    bikes.release(0, { x: 1, y: 0, z: 3, heading: 1, fall: -1 });
    expect(bikes.fallSide(0)).toBe(-1);
    bikes.place(0, { x: 1, y: 0, z: 3, heading: 1, fall: 0 });
    expect(bikes.fallSide(0)).toBe(0);
  });

  test('getting on picks it up, the idle reset stands it up at home; a scooter lying in the manifest stays lying', async () => {
    const pw = await testWorld(flat());
    const bikes = parked(pw, [bike(0, 0, 0), { ...bike(5, 0, 0, 5), down: true }]);
    bikes.updatePhysics(0, 0);
    expect(bikes.fallSide(1)).toBe(1);
    expect(bikes.isMoved(1)).toBe(false);
    bikes.place(0, { x: 0, y: 0, z: 0, heading: 0, fall: -1 });
    expect(bikes.isMoved(0)).toBe(true);
    const r = bikes.mount(0, 3);
    expect(bikes.fallSide(0)).toBe(0);
    bikes.dismount(0, r);
    expect(bikes.pose(0)!.fall).toBe(0);
    bikes.place(0, { x: 0, y: 0, z: 0, heading: 0, fall: 1 });
    bikes.reset(0);
    expect(bikes.fallSide(0)).toBe(0);
    expect(bikes.isMoved(0)).toBe(false);
  });
});

describe('standing on a sidewalk', () => {
  test('parked bikes and rack hoops stand on the surface, not on the terrain below it', async () => {
    const pw = await testWorld(flat());
    const R = pw.rapier;
    const b = pw.world.createRigidBody(R.RigidBodyDesc.fixed());
    pw.world.createCollider(R.ColliderDesc.cuboid(20, 0.06, 20).setTranslation(0, 0.06, 0), b); // 0.12 m sidewalk
    pw.step();
    // (the pipeline stands bikes and racks there with surfaceBelow; the tiles carry that height)
    expect(surfaceBelow(pw, 0, 0, 1.5)).toBeCloseTo(0.12, 3);
    expect(surfaceBelow(pw, 50, 0, 1.5)).toBeCloseTo(0, 3);
    const bikes = parked(pw, [bike(0, 0), bike(50, 0)]);
    expect(bikes.pose(0)!.y).toBeCloseTo(0.12, 3);
    expect(bikes.pose(1)!.y).toBeCloseTo(0, 3);
  });
});

describe('dismount spot', () => {
  const pose = { x: 0, y: 0, z: 0, heading: 0 };
  test('prefers left, then right, then behind', () => {
    // heading 0: left of the rider is +x, right is −x, behind is −z
    expect(dismountSpot(pose, () => true)).toEqual({ x: 1, z: 0 });
    expect(dismountSpot(pose, (x) => x < 0.5)).toEqual({ x: -1, z: 0 });
    expect(dismountSpot(pose, (_x, z) => z < -1)).toEqual({ x: 0, z: -1.6 });
    expect(dismountSpot(pose, () => false)).toBeNull();
  });

  test('dismount spot avoids walls', async () => {
    const pw = await testWorld(flat());
    racksOn(pw, [{ x: 1, z: 0, heading: 0, kind: 1 }]); // a bollard on the left
    pw.step(); // scene queries see colliders after a step
    const bikes = parked(pw, [bike(0, 0)]);
    const spot = dismountSpot(pose, (x, z) => bikes.standFree(x, z, 0));
    expect(spot).toEqual({ x: -1, z: 0 });
  });
});

/** Flat ground plus a closed trimesh box (a house) from x0..x1, z0..z1, 6 m high: inside it nothing touches. */
function withHouse(x0: number, x1: number, z0: number, z1: number): CollisionAsset {
  const g = flat();
  const v = [...g.vertices];
  const base = v.length / 3;
  for (const y of [0, 6]) for (const [x, z] of [[x0, z0], [x1, z0], [x1, z1], [x0, z1]]) v.push(x!, y, z!);
  const q = (a: number, b: number, c: number, d: number) => [base + a, base + b, base + c, base + a, base + c, base + d];
  const idx = [...g.indices, ...q(0, 1, 5, 4), ...q(1, 2, 6, 5), ...q(2, 3, 7, 6), ...q(3, 0, 4, 7), ...q(4, 5, 6, 7)];
  return { vertices: new Float32Array(v), indices: new Uint32Array(idx), boundary: g.boundary };
}

describe('stepping off next to a house', () => {
  test('a spot inside a building is not free, so the rider steps off on the street side', async () => {
    const pw = await testWorld(withHouse(0.4, 10, -10, 10)); // facade 0.4 m left (+x) of the bike
    const bikes = parked(pw, []);
    const pose = { x: 0, y: 0, z: 0, heading: 0 };
    expect(bikes.canStepOff(pose, 5, 0)).toBe(false); // deep inside
    expect(dismountSpot(pose, (x, z) => bikes.canStepOff(pose, x, z))).toEqual({ x: -1, z: 0 });
  });
});

describe('bike racks', () => {
  test('racks block a ridden bike', async () => {
    const pw = await testWorld(flat());
    racksOn(pw, [{ x: 0, z: 4, heading: Math.PI / 2, kind: 0 }]);
    const me = new RiddenBike(pw, 'dutch', { x: 0, y: 0, z: 0, heading: 0 }, 10 * KMH);
    steps(pw, 120, () => me.applyInput({ pedal: 1, steer: 0, sprint: false, hop: false }));
    expect(me.state().z).toBeLessThan(4);
  });
});

describe('tiled: bikes and racks come and go with their chunk', () => {
  const tile = (): TileObjects['bikes'] => [
    { x: 0, y: 0, z: 0, heading: 0, type: 0, color: 1, down: false },
    { x: 3, y: 0, z: 0, heading: 0.5, type: 6, color: 2, down: true },
  ];

  test('by id from the chunk’s first id, with the tile’s poses; removed and added again they are the same', async () => {
    const pw = await testWorld(flat());
    const bikes = new ParkedBikes(pw, 20);
    bikes.addChunk(10, tile());
    expect(bikes.ids()).toEqual([10, 11]);
    expect(bikes.pose(11)).toEqual({ x: 3, y: 0, z: 0, heading: 0.5, fall: 1 });
    expect([bikes.typeOf(11), bikes.colorOf(11), bikes.fallSide(11), bikes.isMoved(11)]).toEqual(['escooter', 2, 1, false]);
    expect([bikes.pose(0), bikes.riderOf(0), bikes.fallSide(0), bikes.isMoved(0), bikes.homePose(0)]).toEqual([undefined, null, 0, false, undefined]);
    bikes.updatePhysics(0, 0);
    expect(bikes.activeIds()).toEqual([10, 11]);
    bikes.removeChunk(10, 2);
    expect(bikes.ids()).toEqual([]);
    expect(bikes.activeIds()).toEqual([]);
    bikes.addChunk(10, tile());
    expect(bikes.ids().map((i) => bikes.pose(i))).toEqual([{ x: 0, y: 0, z: 0, heading: 0, fall: 0 }, { x: 3, y: 0, z: 0, heading: 0.5, fall: 1 }]);
  });

  test('changes are kept for takeChanged only once it has been called (a pool nobody takes from, the client, collects none)', async () => {
    const pw = await testWorld(flat());
    const bikes = new ParkedBikes(pw, 20);
    bikes.addChunk(10, tile());
    const kept = () => (bikes as unknown as { changed: Set<number> }).changed.size;
    bikes.setRider(10, 7);
    bikes.setRider(11, 8);
    bikes.setRider(11, null);
    expect(bikes.displaced()).toEqual([10]);
    expect(kept()).toBe(0);
    // the first call: every displaced bike (a mirror starting empty has nothing else to look at)
    expect(bikes.takeChanged()).toEqual([10]);
    bikes.setRider(10, null);
    bikes.setRider(11, 9);
    expect(bikes.takeChanged()).toEqual([10, 11]);
    expect(bikes.takeChanged()).toEqual([]);
  });

  test('a streamed stand-in released over ground not loaded keeps no body there until the ground comes', async () => {
    const pw = await testWorld(flat());
    const bikes = new ParkedBikes(pw, 20);
    bikes.addChunk(10, tile());
    bikes.hasGround = (x) => x < 50;
    const away = { x: 60, y: 0, z: 0, heading: 1, fall: 0 };
    bikes.follow(10, { ...away, x: 40 });
    bikes.follow(10, away);
    bikes.release(10, away);
    expect(bikes.following().has(10)).toBe(false);
    expect(bikes.body(10)).toBeUndefined();
    expect(bikes.pose(10)).toEqual(away);
    bikes.updatePhysics(60, 0);
    expect(bikes.body(10)).toBeUndefined();
    bikes.hasGround = () => true;
    bikes.updatePhysics(60, 0);
    expect(bikes.body(10)!.translation().x).toBeCloseTo(60, 3);
  });

  test('a ridden or moved bike keeps its state without its chunk; a moved one back home in an unloaded chunk is forgotten', async () => {
    const pw = await testWorld(flat());
    const bikes = new ParkedBikes(pw, 20);
    bikes.addChunk(10, tile());
    const ridden = bikes.mount(10, 4);
    bikes.place(11, { x: 9, y: 0, z: 2, heading: 1, fall: 0 });
    bikes.removeChunk(10, 2);
    expect(bikes.ids()).toEqual([10, 11]);
    expect(bikes.riderOf(10)).toBe(4);
    expect(bikes.pose(11)).toEqual({ x: 9, y: 0, z: 2, heading: 1, fall: 0 });
    // the rider gets off where it was parked, in the unloaded chunk: its ground goes, and so does the bike (it is home)
    bikes.dismount(10, ridden);
    bikes.leaveGround(() => true);
    expect(bikes.activeIds()).toEqual([]);
    expect(bikes.ids()).toEqual([11]);
    bikes.reset(11);
    expect(bikes.has(11)).toBe(false);
    bikes.hasGround = () => false;
    bikes.updatePhysics(0, 0);
    expect(bikes.activeIds()).toEqual([]);
  });

  test('racks per chunk: hoops at the tile’s height, gone with the chunk', async () => {
    const pw = await testWorld(flat());
    const racks = new BikeRacks(pw);
    let n0 = 0;
    pw.world.forEachCollider(() => n0++);
    racks.addChunk('0_0', [{ x: 1, y: 0.12, z: 1, heading: 0, kind: 0 }, { x: 2, y: 0.12, z: 1, heading: 0, kind: 1 }]);
    let n = 0;
    pw.world.forEachCollider(() => n++);
    expect(n).toBe(n0 + 2);
    expect(() => racks.addChunk('0_0', [])).toThrow(/0_0/);
    racks.removeChunk('0_0');
    n = 0;
    pw.world.forEachCollider(() => n++);
    expect(n).toBe(n0);
  });

  test('a hoop that throws while a chunk is added: removeChunk still takes the chunk’s body and hoops', async () => {
    const pw = await testWorld(flat());
    const racks = new BikeRacks(pw);
    const count = () => {
      let b = 0, c = 0;
      pw.world.forEachRigidBody(() => b++);
      pw.world.forEachCollider(() => c++);
      return { b, c };
    };
    const before = count();
    const create = pw.world.createCollider.bind(pw.world);
    let calls = 0;
    pw.world.createCollider = ((desc, parent) => {
      if (++calls === 2) throw new Error('hoop failed');
      return create(desc, parent);
    }) as typeof pw.world.createCollider;
    expect(() => racks.addChunk('0_0', [{ x: 1, y: 0.12, z: 1, heading: 0, kind: 0 }, { x: 2, y: 0.12, z: 1, heading: 0, kind: 1 }])).toThrow(/hoop failed/);
    pw.world.createCollider = create;
    racks.removeChunk('0_0');
    expect(count()).toEqual(before);
  });
});
