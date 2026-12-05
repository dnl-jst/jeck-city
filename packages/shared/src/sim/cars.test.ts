import { describe, expect, test } from 'vitest';
import { VEHICLE_REST_Y } from '../physics/vehicle';
import { createPhysicsWorld } from '../physics/world';
import type { TileObjects } from '../world/objtile';
import { CAR_PHYSICS_FAR, CAR_PHYSICS_NEAR, CarPool } from './cars';
import { TiledWorld } from '../world/tiled-world';
import { fixturePlan, fixtureWorld } from './fixture.test-util';
import { countColliderScans, testWorld } from '../physics/world.test-util';

/** The fixture with one more car far away, as tiles (a TiledWorld filling the pool); id: index in the plan → id. */
async function pool() {
  const a = fixturePlan();
  // car 0 at (5, 0), car 1 at (5, 20), car 2 at (−20, 0), car 3 at (0, 40); plus one far away
  a.parked.push({ x: 130, z: 130, heading: 0, color: 0 });
  const w = fixtureWorld(a);
  const pw = await createPhysicsWorld();
  const tw = TiledWorld.create(pw, w.manifest, w.source);
  const cars = new CarPool(pw, tw.dir.total('car'));
  tw.onChunk = (key, added, tile) => { if (added) cars.addChunk(tw.dir.firstId('car', key), tile!.objects.parked); };
  await tw.loadAll();
  pw.step();
  return { pw, cars, id: w.ids.car };
}

const step = (pw: { step(): void }, cars: CarPool, n: number) => {
  for (let i = 0; i < n; i++) { pw.step(); cars.sync(); }
};

describe('car pool (fixture tiles)', () => {
  test('proximity: physics cars within 150 m of any focus, released beyond 200 m of all', async () => {
    const { pw, cars, id } = await pool();
    expect([CAR_PHYSICS_NEAR, CAR_PHYSICS_FAR]).toEqual([150, 200]);
    expect(cars.physicsCount()).toBe(0);
    cars.updateProximity([{ x: -100, z: -100 }]);
    // (−100, −100) → car 2 at 128 m, car 0 at 145 m, car 1 at 159 m, car 3 at 172 m
    expect([0, 1, 2, 3, 4].map((i) => cars.vehicle(id(i)) !== null)).toEqual([true, false, true, false, false]);
    cars.updateProximity([{ x: -100, z: -100 }, { x: 130, z: 100 }]);
    expect([0, 1, 2, 3, 4].map((i) => cars.vehicle(id(i)) !== null)).toEqual([true, true, true, true, true]);
    // hysteresis: still within 200 m of the remaining focus
    cars.updateProximity([{ x: 130, z: 100 }]);
    expect(cars.vehicle(id(2))).not.toBeNull(); // 180 m
    cars.updateProximity([{ x: 200, z: 200 }]);
    expect(cars.physicsCount()).toBe(1);
    expect(cars.vehicle(id(4))).not.toBeNull();
    // no foci: everything without a driver goes (removeBody: no scan of every collider wrapper)
    const scans = countColliderScans(pw);
    cars.updateProximity([]);
    expect(cars.physicsCount()).toBe(0);
    expect(scans.n).toBe(0);
  });

  test('changes are kept for takeChanged only once it has been called (a pool nobody takes from, the client, collects none)', async () => {
    const { pw, cars, id } = await pool();
    const kept = () => (cars as unknown as { changed: Set<number> }).changed.size;
    cars.updateProximity([{ x: 0, z: 0 }]);
    cars.setDriver(id(0), 7);
    cars.setDriver(id(1), 8);
    cars.setDriver(id(1), null);
    step(pw, cars, 5);
    expect(cars.displaced()).toEqual([id(0)]);
    expect(kept()).toBe(0);
    // the first call: every displaced car (a mirror starting empty has nothing else to look at)
    expect(cars.takeChanged()).toEqual([id(0)]);
    cars.setDriver(id(0), null);
    cars.setDriver(id(2), 9);
    expect(cars.takeChanged()).toEqual([id(0), id(2)].sort((a, b) => a - b));
    expect(cars.takeChanged()).toEqual([]);
  });

  test('enter/exit: driver, radio cleared, driven car kept with no focus; pose remembered after release', async () => {
    const { pw, cars, id } = await pool();
    const v = cars.enter(id(0), 7);
    expect(cars.driverOf(id(0))).toBe(7);
    expect(cars.candidates(cars.pose(id(0))!, 1).find((c) => c.id === id(0))!.full).toBe(false); // only the driver's seat is taken
    expect(cars.occupied(id(0))).toBe(true);
    cars.setRadio(id(0), 'radiokoeln');
    cars.updateProximity([]);
    expect(cars.vehicle(id(0))).toBe(v); // never released under its driver
    for (let i = 0; i < 120; i++) {
      v.applyInput({ throttle: 1, steer: 0, brake: false });
      pw.step();
      cars.sync();
    }
    expect(cars.awake()).toEqual([id(0)]);
    expect(cars.pose(id(0))!.z).toBeGreaterThan(1);
    cars.exit(id(0));
    expect(cars.driverOf(id(0))).toBeNull();
    expect(cars.radioOf(id(0))).toBeNull();
    step(pw, cars, 300);
    const left = { ...cars.pose(id(0))! };
    cars.updateProximity([]);
    expect(cars.vehicle(id(0))).toBeNull();
    expect(cars.pose(id(0))).toEqual(left);
    // a new body appears where the car was left
    cars.updateProximity([{ x: 0, z: 0 }]);
    expect(cars.vehicle(id(0))!.pose().z).toBeCloseTo(left.z, 3);
  });

  test('isMoved / reset', async () => {
    const { pw, cars, id } = await pool();
    cars.updateProximity([{ x: 0, z: 0 }]);
    step(pw, cars, 30);
    expect(cars.isMoved(id(0))).toBe(false); // settling on its springs stays within 5 cm
    expect(cars.awake()).toEqual([]);
    const v = cars.vehicle(id(0))!;
    v.chassis.setTranslation({ x: 5.2, y: cars.pose(id(0))!.y, z: 0 }, true);
    expect(cars.isMoved(id(0))).toBe(true);
    v.chassis.setTranslation({ x: 5, y: cars.pose(id(0))!.y, z: 0 }, true);
    const h = 3 * Math.PI / 180;
    v.chassis.setRotation({ x: 0, y: Math.sin(h / 2), z: 0, w: Math.cos(h / 2) }, true);
    expect(cars.isMoved(id(0))).toBe(true);
    cars.enter(id(0), 1);
    cars.reset(id(0)); // driven: ignored
    expect(cars.vehicle(id(0))).toBe(v);
    cars.exit(id(0));
    cars.reset(id(0));
    expect(cars.isMoved(id(0))).toBe(false);
    expect(cars.vehicle(id(0))).not.toBe(v);
    expect(cars.vehicle(id(0))!.chassis.isSleeping()).toBe(true);
  });

  test('place: a car at rest on a given pose (body, no body, followed); homePose', async () => {
    const { pw, cars, id } = await pool();
    const home = cars.homePose(id(0))!;
    expect(home).toEqual(cars.pose(id(0)));
    const at = { ...home, x: 12, z: -7 };
    // no body: only the stored pose (a body later appears there)
    cars.place(id(0), at);
    expect(cars.pose(id(0))).toEqual(at);
    cars.updateProximity([{ x: 0, z: 0 }]);
    expect(cars.vehicle(id(0))!.pose().x).toBeCloseTo(12, 3);
    // body, moving: set there, still, asleep
    const v = cars.vehicle(id(0))!;
    v.chassis.setLinvel({ x: 3, y: 0, z: 0 }, true);
    cars.place(id(0), home);
    expect(v.pose().x).toBeCloseTo(home.x, 3);
    expect(v.chassis.isSleeping()).toBe(true);
    expect(v.chassis.linvel().x).toBe(0);
    expect(cars.pose(id(0))).toEqual(home);
    // followed: released (dynamic again) on the pose
    cars.follow(id(1), { ...cars.pose(id(1))!, x: 8 });
    pw.step();
    cars.place(id(1), at);
    expect(cars.following().has(id(1))).toBe(false);
    expect(cars.vehicle(id(1))!.pose().x).toBeCloseTo(12, 3);
    expect(cars.vehicle(id(1))!.chassis.isSleeping()).toBe(true);
    // driven: ignored
    cars.enter(id(2), 1);
    const p2 = cars.vehicle(id(2))!.pose();
    cars.place(id(2), at);
    expect(cars.vehicle(id(2))!.pose().x).toBeCloseTo(p2.x, 3);
  });
});

describe('tiled: cars come and go with their chunk', () => {
  /** Two tile cars (final poses on flat ground): (5, 0) and (5, 20), facing +z. */
  const tile = (): TileObjects['parked'] => [
    { x: 5, y: VEHICLE_REST_Y, z: 0, qx: 0, qy: 0, qz: 0, qw: 1, heading: 0, color: 0xff0000, type: 1 },
    { x: 5, y: VEHICLE_REST_Y, z: 20, qx: 0, qy: 0, qz: 0, qw: 1, heading: 0, color: 0x00ff00, type: 0 },
  ];
  async function tiled() {
    const a = fixturePlan();
    const pw = await testWorld(undefined, a.terrain);
    return { pw, cars: new CarPool(pw, 10) };
  }

  test('a chunk’s cars by id from its first id, with the tile’s poses; removed and added again they are the same', async () => {
    const { cars } = await tiled();
    expect(cars.count).toBe(10);
    expect(cars.ids()).toEqual([]);
    cars.addChunk(4, tile());
    expect(cars.ids()).toEqual([4, 5]);
    expect(cars.pose(4)).toEqual({ x: 5, y: VEHICLE_REST_Y, z: 0, qx: 0, qy: 0, qz: 0, qw: 1 });
    expect(cars.homePose(5)).toEqual({ x: 5, y: VEHICLE_REST_Y, z: 20, qx: 0, qy: 0, qz: 0, qw: 1 });
    expect([cars.typeOf(4), cars.colorOf(4), cars.typeOf(5)]).toEqual(['mittelklasse', 0xff0000, 'kleinwagen']);
    // an id whose chunk is not loaded: answered, no exception
    expect([cars.has(0), cars.pose(0), cars.homePose(0), cars.typeOf(0), cars.driverOf(0), cars.isMoved(0), cars.occupied(0)]).toEqual([false, undefined, undefined, undefined, null, false, false]);
    cars.updateProximity([{ x: 0, z: 0 }]);
    expect(cars.physicsCount()).toBe(2);
    const before = cars.ids().map((i) => ({ ...cars.pose(i)! }));
    cars.removeChunk(4, 2);
    expect(cars.ids()).toEqual([]);
    expect(cars.physicsCount()).toBe(0);
    cars.addChunk(4, tile());
    expect(cars.ids().map((i) => cars.pose(i))).toEqual(before);
  });

  test('a streamed stand-in released over ground not loaded keeps no body there (nothing below it) until the ground comes', async () => {
    const { cars } = await tiled();
    cars.addChunk(4, tile());
    const away = { x: 60, y: VEHICLE_REST_Y, z: 0, qx: 0, qy: 0, qz: 0, qw: 1 };
    cars.hasGround = (x) => x < 50;
    cars.follow(4, { ...away, x: 40 });
    cars.follow(4, away);
    cars.release(4, away);
    expect(cars.following().has(4)).toBe(false);
    expect(cars.vehicle(4)).toBeNull();
    expect(cars.pose(4)).toEqual(away);
    cars.updateProximity([{ x: 60, z: 0 }]);
    expect(cars.vehicle(4)).toBeNull();
    cars.hasGround = () => true;
    cars.updateProximity([{ x: 60, z: 0 }]);
    expect(cars.vehicle(4)!.pose().x).toBeCloseTo(60, 3);
    // over loaded ground the released car keeps its (resting) body, as before
    cars.follow(5, { ...cars.pose(5)!, x: 8 });
    cars.release(5, { ...cars.pose(5)!, x: 8 });
    expect(cars.vehicle(5)!.chassis.isSleeping()).toBe(true);
  });

  test('a car driven away keeps its state when its chunk goes, loses its body with the ground and gets it back near a player', async () => {
    const { pw, cars } = await tiled();
    cars.addChunk(4, tile());
    const v = cars.enter(4, 7);
    cars.setRadio(4, 'einslive');
    for (let i = 0; i < 120; i++) {
      v.applyInput({ throttle: 1, steer: 0, brake: false });
      pw.step();
      cars.sync();
    }
    cars.removeChunk(4, 2);
    expect(cars.ids()).toEqual([4]); // driven: displaced
    expect([cars.driverOf(4), cars.radioOf(4), cars.vehicle(4)]).toEqual([7, 'einslive', v]);
    cars.exit(4);
    for (let i = 0; i < 300; i++) { pw.step(); cars.sync(); }
    const left = { ...cars.pose(4)! };
    expect(cars.isMoved(4)).toBe(true);
    // its ground goes: no body, the pose stays; no body while the ground is missing
    cars.leaveGround(() => true);
    expect(cars.vehicle(4)).toBeNull();
    expect(cars.pose(4)).toEqual(left);
    cars.hasGround = () => false;
    cars.updateProximity([{ x: 0, z: 0 }]);
    expect(cars.vehicle(4)).toBeNull();
    cars.hasGround = () => true;
    cars.updateProximity([{ x: 0, z: 0 }]);
    expect(cars.vehicle(4)!.pose().z).toBeCloseTo(left.z, 3);
    // the chunk comes back: the moved car stays where it is, the other one is at home
    cars.addChunk(4, tile());
    expect(cars.pose(4)).toEqual(left);
    expect(cars.pose(5)).toEqual(cars.homePose(5));
  });

  test('a displaced car whose chunk is not loaded is forgotten once it is back home (idle reset)', async () => {
    const { cars } = await tiled();
    cars.addChunk(4, tile());
    cars.place(4, { ...cars.pose(4)!, x: 30 });
    cars.removeChunk(4, 2);
    expect(cars.ids()).toEqual([4]);
    cars.reset(4);
    expect(cars.has(4)).toBe(false);
    expect(cars.pose(4)).toBeUndefined();
  });
});
