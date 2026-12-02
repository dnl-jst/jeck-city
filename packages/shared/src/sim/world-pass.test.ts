import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { encodeSnapshot } from '../net/codec';
import { Interest } from '../net/interest';
import { fixtureWorld } from './fixture.test-util';
import { busyPlan, playScenario } from './scenario.test-util';
import { buildSnapshot } from './snapshot';
import { WorldSim, type SimEvent } from './world-sim';

/**
 * Pins what the simulation does on busyPlan's scenario, as recorded from the implementation that still went over every
 * object (commit d8a31ff): per step the events, the displaced objects as a scan over every id finds them (cars occupied
 * or moved, bikes ridden or moved, lamps down), their stored poses, which car and bike has a body with which Rapier
 * handle (the order bodies are created in), and every third step each player's encoded snapshot. Any change in the
 * passes (proximity, resets, getIn, spawn test, owners, settle) that changes a result changes the digest.
 */
// (re-recorded in Task 2 fix round 1: parked cars and bikes made at rest stay locked until something moving comes to
// them, so they no longer drift from their spots; more of the scenario's E presses find their vehicle there. d8a31ff:
// { digest: '29cb5c838e6e3af2', enters: 20, mounts: 9, lamps: 1, resets: 20 }. The side-by-side tests below still
// compare the passes with the scanning implementation every step.)
const GOLDEN = { digest: '87de46169ee603be', enters: 25, mounts: 12, lamps: 1, resets: 24 };

describe('results pinned against the scanning implementation', () => {
  test('busy scenario: events, displaced sets, poses, body handles and snapshot bytes', async () => {
    const w = fixtureWorld(busyPlan());
    const sim = await WorldSim.create(w, { active: 'all' });
    const h = createHash('sha256');
    const interest = new Map([[1, new Interest()], [2, new Interest()]]);
    const pending: SimEvent[] = [];
    let enters = 0, mounts = 0, lamps = 0, resets = 0 /* cars back home */, prevMoved = new Set<number>();
    playScenario(sim, w.ids, (ev) => {
      pending.push(...ev);
      enters += ev.filter((e) => e.t === 'enter').length;
      mounts += ev.filter((e) => e.t === 'mount').length;
      lamps += ev.filter((e) => e.t === 'lamp').length;
      const cars = sim.cars.ids().filter((i) => sim.cars.occupied(i) || sim.cars.isMoved(i));
      const bikes = sim.bikes.ids().filter((i) => sim.bikes.riderOf(i) !== null || sim.bikes.isMoved(i));
      const moved = new Set(cars);
      for (const i of prevMoved) if (!moved.has(i)) resets++;
      prevMoved = moved;
      const bodies = sim.cars.ids().filter((i) => sim.cars.vehicle(i)).map((i) => `${i}:${sim.cars.vehicle(i)!.chassis.handle}`);
      const bikeBodies = sim.bikes.activeIds().map((i) => `${i}:${sim.bikes.body(i)!.handle}`);
      h.update(JSON.stringify({
        t: sim.tick, ev, cars, bikes, lamps: sim.lampsDown(), poses: cars.map((i) => sim.cars.pose(i)), bposes: bikes.map((i) => sim.bikes.pose(i)), bodies, bikeBodies,
      }));
      if (sim.tick % 3 === 0) {
        for (const p of [1, 2]) h.update(encodeSnapshot(buildSnapshot(sim, p, interest.get(p)!, 0, pending, (x) => x)));
        pending.length = 0;
      }
    });
    const got = { digest: h.digest('hex').slice(0, 16), enters, mounts, lamps, resets };
    if (GOLDEN.digest === 'record') console.log('GOLDEN', JSON.stringify(got));
    // the scenario does exercise what it pins
    expect(enters).toBeGreaterThan(0);
    expect(mounts).toBeGreaterThan(0);
    expect(resets).toBeGreaterThan(0);
    expect(lamps).toBeGreaterThan(0);
    expect(got).toEqual(GOLDEN);
  }, 120_000);
});

/** The owner pass as it was (d8a31ff): every body, every step, the map rebuilt from the last one. */
function legacyOwners(sim: WorldSim): () => Map<number, number> {
  const pw = sim.pw, terrain = pw.terrain!;
  let last = new Map<number, number>();
  return () => {
    // the fields by chunk, from the world's colliders
    const byChunk = new Map<string, number>();
    pw.world.forEachCollider((c) => {
      const a = terrain.isField(c.handle) ? terrain.area!(c.handle) : undefined;
      if (a) byChunk.set(`${a.x0 / 200}_${a.z0 / 200}`, c.handle);
    });
    const next = new Map<number, number>();
    if (byChunk.size > 0) {
      pw.world.forEachRigidBody((b) => {
        if (!b.isDynamic()) return;
        const o = last.get(b.handle), la = o === undefined || !terrain.isField(o) ? undefined : terrain.area!(o);
        if (la && b.isSleeping()) return void next.set(b.handle, o!);
        const p = b.translation();
        if (la) {
          const dx = Math.max(la.x0 - p.x, 0, p.x - la.x1), dz = Math.max(la.z0 - p.z, 0, p.z - la.z1);
          if (Math.max(dx, dz) <= 3) return void next.set(b.handle, o!);
        }
        const c = byChunk.get(`${Math.floor(p.x / 200)}_${Math.floor(p.z / 200)}`);
        if (c !== undefined) next.set(b.handle, c);
      });
    }
    last = next;
    return next;
  };
}

describe('kept-up structures equal the passes they replace', () => {
  test('busy scenario: displaced sets, grid queries and owners, every step', async () => {
    const w = fixtureWorld(busyPlan());
    const sim = await WorldSim.create(w, { active: 'all' });
    const legacy = legacyOwners(sim), f = sim.pw.contactFilter!, before = f.beforeStep;
    let owners = 0, bad: string[] = [];
    f.beforeStep = () => {
      const want = legacy();
      before();
      sim.pw.world.forEachRigidBody((b) => {
        owners++;
        const got = sim.tiled.fields.ownerOf(b.handle);
        if (got !== want.get(b.handle)) bad.push(`tick ${sim.tick} body ${b.handle}: ${got} ≠ ${want.get(b.handle)}`);
      });
    };
    const near = (ids: readonly number[], pose: (i: number) => { x: number; z: number }, x: number, z: number, r: number) =>
      ids.filter((i) => Math.hypot(pose(i).x - x, pose(i).z - z) <= r);
    let checks = 0;
    playScenario(sim, w.ids, () => {
      const { cars, bikes } = sim;
      expect(sim.displaced().cars).toEqual(cars.ids().filter((i) => cars.occupied(i) || cars.following().has(i) || cars.isMoved(i)));
      expect(sim.displaced().bikes).toEqual(bikes.ids().filter((i) => bikes.riderOf(i) !== null || bikes.following().has(i) || bikes.isMoved(i)));
      expect(bikes.riddenIds()).toEqual(bikes.ids().filter((i) => bikes.riderOf(i) !== null));
      for (const p of sim.playerPoints()) {
        expect(cars.near(p.x, p.z, 150)).toEqual(near(cars.ids(), (i) => cars.pose(i)!, p.x, p.z, 150));
        expect(cars.candidates(p, 3).map((c) => c.id)).toEqual(near(cars.ids(), (i) => cars.pose(i)!, p.x, p.z, 3));
      }
      checks++;
    }, 1200);
    expect(bad.slice(0, 5)).toEqual([]);
    expect(owners).toBeGreaterThan(1000);
    expect(checks).toBeGreaterThan(1000);
  }, 120_000);
});

describe('owner pass, bodies changed from outside a step', () => {
  test('retyped, teleported asleep, woken, removed, and a field removed: the same owners as the full walk', async () => {
    const sim = await WorldSim.create(fixtureWorld(busyPlan()), { active: 'all' });
    const pw = sim.pw, R = pw.rapier, legacy = legacyOwners(sim), f = pw.contactFilter!, before = f.beforeStep;
    const bad: string[] = [];
    f.beforeStep = () => {
      const want = legacy();
      before();
      pw.world.forEachRigidBody((b) => {
        const got = sim.tiled.fields.ownerOf(b.handle);
        if (got !== want.get(b.handle)) bad.push(`body ${b.handle}: ${got} ≠ ${want.get(b.handle)}`);
      });
    };
    const box = (x: number, z: number) => {
      const b = pw.world.createRigidBody(R.RigidBodyDesc.dynamic().setTranslation(x, 0.5, z));
      pw.world.createCollider(R.ColliderDesc.cuboid(0.5, 0.5, 0.5), b);
      return b;
    };
    const a = box(-1, 50), c = box(2, -50), d = box(1.5, 10);
    const steps = (n: number) => { for (let i = 0; i < n; i++) pw.step(); };
    steps(300);
    // a: kinematic, carried over the chunk line, dynamic again and asleep (as follow, then release)
    a.setBodyType(R.RigidBodyType.KinematicPositionBased, true);
    for (let i = 1; i <= 30; i++) { a.setNextKinematicTranslation({ x: -1 + i * 0.5, y: 0.5, z: 50 }); pw.step(); }
    a.setBodyType(R.RigidBodyType.Dynamic, false);
    a.sleep();
    steps(5);
    // c: teleported while asleep, then woken in place
    c.setTranslation({ x: -6, y: 0.5, z: -50 }, false);
    steps(3);
    c.wakeUp();
    steps(60);
    // d removed, a new one; then chunk 0_0's field goes and comes back
    pw.world.removeRigidBody(d);
    box(4, 4);
    steps(30);
    const tile = (sim.tiled as unknown as { fields: { remove(ix: number, iz: number): void } }).fields;
    tile.remove(0, 0);
    steps(30);
    expect(bad.slice(0, 5)).toEqual([]);
  }, 60_000);
});
