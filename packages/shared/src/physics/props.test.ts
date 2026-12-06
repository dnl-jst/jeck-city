import { describe, expect, test } from 'vitest';
import type { CollisionAsset } from '../assets/collision';
import { heightAt, type TerrainGrid } from '../assets/terrain';
import { Character } from './character';
import { StreetProps, treeScale } from './props';
import { TUNING } from './tuning';
import { Vehicle } from './vehicle';
import { staticWorldFilter, type PhysicsWorld } from './world';
import { countColliderScans, testWorld } from './world.test-util';

/** Flat ground ±300 m at y = 0, boundary square ±250. */
function flat(): CollisionAsset {
  return {
    vertices: new Float32Array([-300, 0, -300, -300, 0, 300, 300, 0, 300, 300, 0, -300]),
    indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
    boundary: new Float32Array([-250, -250, 250, -250, 250, 250, -250, 250]),
  };
}

/** Drives along +z from the origin, holding about `kmh` (throttle on below, off above), for `seconds`. */
function drive(pw: PhysicsWorld, car: Vehicle, kmh: number, seconds: number): void {
  for (let i = 0; i < Math.round(seconds * 60); i++) {
    car.applyInput({ throttle: car.speed() * 3.6 < kmh ? 1 : 0, steer: 0, brake: false });
    pw.step();
  }
}

/** Angle (rad) between the lamp's up axis and world up. */
function tilt(q: { qx: number; qy: number; qz: number; qw: number }): number {
  // y component of the rotated up vector
  const upY = 1 - 2 * (q.qx * q.qx + q.qz * q.qz);
  return Math.acos(Math.max(-1, Math.min(1, upY)));
}

/** Lamps (ids 0 … n − 1) and trees of one chunk's tile ('0_0'), standing on `terrain` (else at y = 0) as the pipeline puts them. */
function propsOn(pw: PhysicsWorld, lamps: [number, number][], trees: [number, number][], terrain?: TerrainGrid): StreetProps {
  const y = (x: number, z: number) => (terrain ? heightAt(terrain, x, z) : 0);
  const props = new StreetProps(pw, lamps.length);
  props.addChunk('0_0', 0, lamps.map(([x, z]) => ({ x, y: y(x, z), z })), trees.map(([x, z]) => ({ x, y: y(x, z), z })));
  return props;
}

async function scene(lamps: [number, number][], trees: [number, number][]) {
  const pw = await testWorld(flat());
  const props = propsOn(pw, lamps, trees);
  const car = new Vehicle(pw, { x: 0, z: 0, heading: 0 });
  car.setOccupied(true);
  return { pw, props, car };
}

describe('street props', () => {
  test('a fast car knocks a lamp over, away from the car, and drives on', async () => {
    const { pw, props, car } = await scene([[0, 40]], []);
    drive(pw, car, 50, 9);
    expect(props.takeFallen()).toEqual([0]);
    expect(props.isStanding(0)).toBe(false);
    const p = props.lampPose(0)!;
    expect(tilt(p)).toBeGreaterThan(1.2); // lying (almost) flat
    expect(p.z).toBeGreaterThan(40); // pushed along the direction of travel
    expect(car.pose().z).toBeGreaterThan(45); // the car did not stop at the post
    expect(props.takeFallen()).toEqual([]);
    // the car rolls over the lying post instead of shoving it down the road
    expect(car.pose().z).toBeGreaterThan(p.z + 10);
  });

  test('a slow car stops at a lamp, which stays standing', async () => {
    const { pw, props, car } = await scene([[0, 15]], []);
    drive(pw, car, 10, 12);
    expect(props.takeFallen()).toEqual([]);
    expect(props.isStanding(0)).toBe(true);
    expect(car.pose().z).toBeLessThan(15 - TUNING.vehicle.length / 2 + 0.1);
    expect(tilt(props.lampPose(0)!)).toBe(0);
  });

  test('a tree stops even a fast car', async () => {
    const { pw, car } = await scene([], [[0, 40]]);
    drive(pw, car, 50, 6);
    const r = TUNING.props.trunkRadius * treeScale(0, 40);
    expect(car.pose().z).toBeLessThan(40 - r - TUNING.vehicle.length / 2 + 0.1);
  });

  test('a walking character cannot pass through a tree or a lamp (it slides around them)', async () => {
    const pw = await testWorld(flat());
    propsOn(pw, [[3, 5]], [[-3, 5]]);
    pw.step(); // broad phase
    for (const [x, r] of [[3, TUNING.props.lampRadius], [-3, TUNING.props.trunkRadius * treeScale(-3, 5)]] as const) {
      const c = new Character(pw, { x, y: 0.02, z: 0 });
      let closest = Infinity;
      for (let i = 0; i < 4 * 60; i++) {
        c.applyInput({ forward: 1, right: 0, run: true, yaw: 0 });
        pw.step();
        const p = c.position();
        closest = Math.min(closest, Math.hypot(p.x - x, p.z - 5));
      }
      expect(closest).toBeGreaterThan(r + TUNING.character.radius - 0.03);
      c.dispose();
    }
  });

  test('scene queries see props only when asked', async () => {
    const pw = await testWorld(flat());
    propsOn(pw, [[0, 5]], []);
    pw.step(); // broad phase
    const { rapier: R, world } = pw;
    const ray = () => new R.Ray({ x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: 1 });
    expect(world.castRay(ray(), 10, true, undefined, undefined, undefined, undefined, staticWorldFilter())).toBeNull();
    expect(world.castRay(ray(), 10, true, undefined, undefined, undefined, undefined, staticWorldFilter(false, undefined, true))?.timeOfImpact).toBeCloseTo(5 - TUNING.props.lampRadius, 1);
  });

  test('props stand on the terrain', async () => {
    const n = 101;
    const heights = new Float32Array(n * n);
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) heights[r * n + c] = 3 + 0.1 * c + 0.05 * r;
    const terrain: TerrainGrid = { x0: -50, z0: -50, cols: n, rows: n, datum: 40, heights };
    const pw = await testWorld(flat(), terrain);
    const props = propsOn(pw, [[10.5, 20.25]], [[-5, 7]], terrain);
    expect(props.lampPose(0)!.y).toBeCloseTo(heightAt(terrain, 10.5, 20.25), 5);
    pw.step();
    const { rapier: R, world } = pw;
    // a horizontal ray just above the terrain at the tree hits the trunk (it starts on the ground, not at y = 0)
    const y = heightAt(terrain, -5, 7) + 0.5;
    const hit = world.castRay(new R.Ray({ x: -5, y, z: 0 }, { x: 0, y: 0, z: 1 }), 10, true, undefined, undefined, undefined, undefined, staticWorldFilter(false, undefined, true));
    expect(hit?.timeOfImpact).toBeCloseTo(7 - TUNING.props.trunkRadius * treeScale(-5, 7), 1);
  });
});

describe('lamp reset and follow', () => {
  async function knocked() {
    const { pw, props, car } = await scene([[0, 40]], []);
    drive(pw, car, 50, 9);
    expect(props.isStanding(0)).toBe(false);
    return { pw, props, car };
  }

  test('standUp restores a knocked lamp', async () => {
    const { pw, props, car } = await knocked();
    const disposed = countColliderScans(pw);
    car.dispose();
    expect(disposed.n).toBe(0); // (Vehicle.dispose: removeBody)
    for (let t = 0; t < 5 * 60 && !props.isResting(0); t++) pw.step();
    expect(props.isResting(0)).toBe(true);
    const scans = countColliderScans(pw);
    props.standUp(0);
    expect(scans.n).toBe(0); // (removeBody: no scan of every collider wrapper)
    expect(props.isStanding(0)).toBe(true);
    expect(props.isResting(0)).toBe(false);
    const p = props.lampPose(0)!;
    expect([p.x, p.y, p.z]).toEqual([0, 0, 40]);
    expect(tilt(p)).toBeCloseTo(0, 5);
    pw.step();
    // solid again for scene queries with props, and a fast car breaks it once more
    const { rapier: R, world } = pw;
    const ray = new R.Ray({ x: 0, y: 1, z: 30 }, { x: 0, y: 0, z: 1 });
    expect(world.castRay(ray, 20, true, undefined, undefined, undefined, undefined, staticWorldFilter(false, undefined, true))?.timeOfImpact).toBeCloseTo(10 - TUNING.props.lampRadius, 1);
    const car2 = new Vehicle(pw, { x: 0, z: 0, heading: 0 });
    car2.setOccupied(true);
    drive(pw, car2, 50, 9);
    expect(props.takeFallen()).toContain(0);
  });

  test('knocked lamp comes to rest within 5 s', async () => {
    const { pw, props, car } = await knocked();
    car.dispose();
    let t = 0;
    while (!props.isResting(0) && t < 5 * 60) { pw.step(); t++; }
    // 9 s of driving already passed; the post must settle within 5 s more
    expect(props.isResting(0)).toBe(true);
  });

  test('damping starts only after the first second of the topple', async () => {
    const { pw, props, car } = await scene([[0, 40]], []);
    for (let i = 0; i < 540 && props.isStanding(0); i++) {
      car.applyInput({ throttle: car.speed() * 3.6 < 50 ? 1 : 0, steer: 0, brake: false });
      pw.step();
    }
    expect(props.isStanding(0)).toBe(false);
    const b = props['bodies'].get(0)!;
    for (let t = 0; t < 55; t++) {
      pw.step();
      expect(b.angularDamping()).toBe(0);
      expect(b.linearDamping()).toBe(0);
    }
    for (let t = 0; t < 10; t++) pw.step();
    expect(b.angularDamping()).toBeGreaterThan(0);
  });

  test('follow makes a lamp kinematic at the pose', async () => {
    const { pw, props } = await scene([[0, 40]], []);
    const pose = { x: 3, y: 0.2, z: 41, qx: 0, qy: 0, qz: Math.SQRT1_2, qw: Math.SQRT1_2 };
    props.follow(0, pose);
    expect(props.isStanding(0)).toBe(false);
    expect(props.isResting(0)).toBe(false);
    expect(props.lampPose(0)!.y).toBeCloseTo(0.2, 5);
    expect(props.lampPose(0)!.z).toBeCloseTo(41, 5);
    props.follow(0, { ...pose, x: 4 });
    pw.step();
    expect(props.lampPose(0)!.x).toBeCloseTo(4, 5);
    expect(props.takeFallen()).toEqual([]);
    // a fast car no longer treats it as a standing post
    const car = new Vehicle(pw, { x: 0, z: 0, heading: 0 });
    car.setOccupied(true);
    drive(pw, car, 50, 3);
    expect(props.takeFallen()).toEqual([]);
  });
});

describe('tiled: lamps and trees come and go with their chunk', () => {
  const colliders = (pw: PhysicsWorld): number => {
    let n = 0;
    pw.world.forEachCollider(() => n++);
    return n;
  };

  test('trunks and standing posts go with the chunk; a knocked lamp keeps its pose without a body and lies again when the chunk is back', async () => {
    const pw = await testWorld(flat());
    const props = new StreetProps(pw, 50);
    const n0 = colliders(pw);
    props.addChunk('0_0', 20, [{ x: 0, y: 0, z: 40 }, { x: 5, y: 0, z: 80 }], [{ x: -5, y: 0, z: 7 }]);
    expect(() => props.addChunk('0_0', 20, [], [])).toThrow(/0_0/);
    expect(colliders(pw)).toBe(n0 + 3);
    expect(props.count).toBe(50);
    expect(props.lampPose(21)).toEqual({ x: 5, y: 0, z: 80, qx: 0, qy: 0, qz: 0, qw: 1 });
    // an id not here stands where its tile has it: no exception
    expect([props.isStanding(0), props.isResting(0), props.lampPose(0)]).toEqual([true, false, undefined]);
    const car = new Vehicle(pw, { x: 0, z: 0, heading: 0 });
    car.setOccupied(true);
    drive(pw, car, 50, 9);
    expect(props.takeFallen()).toEqual([20]);
    car.dispose();
    for (let t = 0; t < 5 * 60 && !props.isResting(20); t++) pw.step();
    const lying = props.lampPose(20)!;
    expect(props.downIds()).toEqual([20]);
    const scans = countColliderScans(pw);
    props.removeChunk('0_0');
    expect(scans.n).toBe(0); // (the lying lamp's body and the chunk's: removeBody)
    expect(colliders(pw)).toBe(n0);
    // knocked over, its chunk gone: it lies where it was, resting, without a body
    expect([props.isStanding(20), props.isResting(20), props.lampPose(20)]).toEqual([false, true, lying]);
    expect(props.downIds()).toEqual([20]);
    expect([props.isStanding(21), props.lampPose(21)]).toEqual([true, undefined]);
    props.addChunk('0_0', 20, [{ x: 0, y: 0, z: 40 }, { x: 5, y: 0, z: 80 }], [{ x: -5, y: 0, z: 7 }]);
    expect(colliders(pw)).toBe(n0 + 3); // two trunks/posts and the lying lamp's body
    const again = props.lampPose(20)!;
    expect([again.x, again.y, again.z]).toEqual([lying.x, lying.y, lying.z].map((v) => expect.closeTo(v, 5)));
    expect(props.isResting(20)).toBe(true);
    pw.step();
    expect(props.isResting(20)).toBe(true);
    // an idle reset while its chunk is not loaded: forgotten (its tile has it standing)
    props.removeChunk('0_0');
    props.standUp(20);
    expect([props.isStanding(20), props.lampPose(20), props.downIds()]).toEqual([true, undefined, []]);
    expect(colliders(pw)).toBe(n0);
  });
});
