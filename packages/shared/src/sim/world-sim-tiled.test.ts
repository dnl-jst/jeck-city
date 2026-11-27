import { describe, expect, test } from 'vitest';
import { NEUTRAL_INPUT, type PlayerInput } from '../net/codec';
import { memorySource } from '../world/source';
import type { WorldAssets } from './assets';
import { fixtureAssets, fixtureWorld, type WorldIds } from './fixture.test-util';
import { snapshotRound } from './snapshot';
import { WorldSim, type TiledWorldSource } from './world-sim';

const N = NEUTRAL_INPUT(0);
const USE: PlayerInput = { ...N, use: true };

/**
 * A strip of flat ground x −200..1600, z −100..100 (chunks −1..7 × −1..0): car 0 at (190, 0) facing +x (10 m before
 * the chunk line x = 200), car 1 at (100, 20), a bike at (50, −20), lamp 0 at (60, 30) and a tree beside it in chunk
 * 0_0; car 2 and lamp 1 at x = 1400 (chunk 7_0).
 */
function strip(): WorldAssets {
  const a = fixtureAssets();
  const cols = 1801, rows = 201;
  a.terrain = { x0: -200, z0: -100, cols, rows, datum: 0, heights: new Float32Array(cols * rows) };
  a.manifest.boundary = [[-190, -90], [1590, -90], [1590, 90], [-190, 90]];
  a.collision = { ...a.collision, boundary: new Float32Array(a.manifest.boundary.flat()) };
  a.manifest.parked = [
    { x: 190, z: 0, heading: Math.PI / 2, color: 0xff0000 },
    { x: 100, z: 20, heading: 0, color: 0x00ff00 },
    { x: 1400, z: 0, heading: 0, color: 0x0000ff },
  ];
  a.manifest.bikes = [{ x: 50, z: -20, heading: 0, type: 0, color: 0x3366cc }];
  a.manifest.lamps = [[60, 30], [1400, 30]];
  a.manifest.trees = [[70, 30]];
  return a;
}

const FAR = { x: 1300, z: 0 };
/** Next to car 0's left side (heading +x: left is −z). */
const BY_CAR = { x: 190, z: -2.5 };

async function players(w: TiledWorldSource & { ids: WorldIds } = fixtureWorld(strip())): Promise<{ sim: WorldSim; id: WorldIds }> {
  return { sim: await WorldSim.create(w, { active: 'players' }), id: w.ids };
}

function run(sim: WorldSim, ticks: number, input: (t: number) => Map<number, PlayerInput> = () => new Map()): void {
  for (let t = 0; t < ticks; t++) sim.step(input(t));
}

/** Player `p` moves to `at`: out of the game, the chunks around `at` loaded (far ones dropped), back in there. */
async function moveTo(sim: WorldSim, p: number, at: { x: number; z: number }): Promise<void> {
  sim.removePlayer(p);
  await sim.ensureAround([at]);
  sim.addPlayer(p, at);
  run(sim, 2);
}

describe('WorldSim on tiles, active players', () => {
  test('addPlayer where no chunk is loaded throws; after ensureAround it stands on the ground there', async () => {
    const { sim } = await players();
    expect(sim.tiled!.loaded('0_0')).toBe(true); // around the spawn
    expect(sim.tiled!.loaded('6_0')).toBe(false);
    expect(() => sim.addPlayer(1, FAR)).toThrow(/not loaded.*ensureAround/);
    await sim.ensureAround([FAR]);
    expect(sim.tiled!.loaded('6_0')).toBe(true);
    sim.addPlayer(1, FAR);
    run(sim, 30);
    expect(sim.player(1).char.grounded).toBe(true);
    expect(sim.player(1).pos.y).toBeCloseTo(0, 1);
    // the spawn's chunks went (1100 m away, no player there)
    expect(sim.tiled!.loaded('0_0')).toBe(false);
  });

  test('a car driven out of its chunk keeps its pose while its chunk is gone and gets its body back when a player comes near', async () => {
    const { sim, id } = await players();
    const car = id.car(0), other = id.car(1), lamp = id.lamp(0), bike = id.bike(0);
    await sim.ensureAround([BY_CAR]);
    sim.addPlayer(1, BY_CAR);
    run(sim, 10);
    sim.step(new Map([[1, USE]]));
    expect(sim.player(1).carId).toBe(car);
    run(sim, 360);
    for (let t = 0; t < 900 && sim.cars.pose(car)!.x < 225; t++) sim.step(new Map([[1, { ...N, forward: 1, yaw: Math.PI / 2 }]]));
    run(sim, 300, () => new Map([[1, { ...N, brake: true }]]));
    sim.step(new Map([[1, USE]]));
    expect(sim.player(1).mode).toBe('walk');
    run(sim, 120);
    const left = { ...sim.cars.pose(car)! };
    expect(left.x).toBeGreaterThan(205); // in chunk 1_0 now
    expect(sim.cars.isMoved(car)).toBe(true);

    await moveTo(sim, 1, FAR);
    for (const k of ['0_0', '1_0']) expect(sim.tiled!.loaded(k)).toBe(false);
    // displaced: kept, without a body; the others of its chunk are gone, and asking for them throws nothing
    expect(sim.cars.has(car)).toBe(true);
    expect(sim.cars.vehicle(car)).toBeNull();
    expect(sim.cars.pose(car)).toEqual(left);
    expect([sim.cars.has(other), sim.cars.pose(other), sim.cars.driverOf(other), sim.cars.isMoved(other), sim.cars.occupied(other)]).toEqual([false, undefined, null, false, false]);
    expect([sim.lampState(lamp), sim.props.lampPose(lamp), sim.bikes.pose(bike), sim.bikes.riderOf(bike), sim.bikes.fallSide(bike)]).toEqual(['standing', undefined, undefined, null, 0]);
    expect(sim.ignition(other).state).toBe('off');
    expect(snapshotRound(sim, [], (p) => p).cars.map((c) => c.v.id)).toEqual([]);
    run(sim, 120); // (the idle reset check runs: nobody near, but not idle long enough)
    expect(sim.cars.pose(car)).toEqual(left);

    // back near it: the chunks load, the car gets its body where it was left, the rest is back at home
    await moveTo(sim, 1, { x: left.x, z: left.z - 6 });
    const v = sim.cars.vehicle(car);
    expect(v).not.toBeNull();
    expect(Math.hypot(v!.pose().x - left.x, v!.pose().z - left.z)).toBeLessThan(0.01);
    expect(sim.cars.pose(other)).toEqual(sim.cars.homePose(other));
    expect(sim.lampState(lamp)).toBe('standing');
  }, 60_000);

  test('a chunk removed and added again restores exactly its objects that were not displaced', async () => {
    const { sim, id } = await players();
    const ids = { cars: [id.car(0), id.car(1)], bikes: [id.bike(0)], lamps: [id.lamp(0)] };
    // (right after loading, before a step settles the new bodies)
    const state = () => {
      let colliders = 0;
      sim.pw.world.forEachCollider(() => colliders++);
      return {
        colliders,
        cars: ids.cars.map((i) => [sim.cars.pose(i), sim.cars.homePose(i), sim.cars.typeOf(i), sim.cars.colorOf(i), sim.cars.vehicle(i)?.pose()]),
        bikes: ids.bikes.map((i) => [sim.bikes.pose(i), sim.bikes.homePose(i), sim.bikes.typeOf(i), sim.bikes.colorOf(i), sim.bikes.fallSide(i)]),
        lamps: ids.lamps.map((i) => [sim.props.lampPose(i), sim.lampState(i)]),
      };
    };
    const here = { x: 100, z: -10 };
    await sim.ensureAround([here]);
    sim.addPlayer(1, here);
    const before = state();
    expect(before.cars[0]![4]).toBeDefined(); // with bodies near the player
    run(sim, 60);
    sim.removePlayer(1);
    await sim.ensureAround([FAR]);
    sim.addPlayer(1, FAR);
    run(sim, 2);
    expect(sim.tiled!.loaded('0_0')).toBe(false);
    sim.removePlayer(1);
    await sim.ensureAround([here]);
    sim.addPlayer(1, here);
    expect(state()).toEqual(before);
  }, 60_000);

  test('a tile that fails to load rejects naming its chunk; the world stays consistent and runs on', async () => {
    const w = fixtureWorld(strip());
    const ok = w.source;
    const { sim, id } = await players({ ...w, source: { load: (k) => (k === '7_0' ? Promise.reject(new Error('disk on fire')) : ok.load(k)) } });
    sim.addPlayer(1);
    await expect(sim.ensureAround([{ x: 1450, z: 0 }])).rejects.toThrow(/7_0.*disk on fire/);
    expect(sim.tiled!.loaded('7_0')).toBe(false);
    expect(sim.tiled!.loaded('6_0')).toBe(true);
    expect([sim.cars.has(id.car(2)), sim.props.lampPose(id.lamp(1))]).toEqual([false, undefined]);
    for (const i of sim.cars.ids()) expect(sim.tiled!.loaded(sim.tiled!.dir.locate('car', i).key)).toBe(true);
    run(sim, 30);
    expect(sim.player(1).char.grounded).toBe(true);
    // and the server form: creating it fails, naming the chunk
    await expect(WorldSim.create({ ...w, source: { load: (k) => (k === '7_0' ? Promise.reject(new Error('disk on fire')) : ok.load(k)) } }, { active: 'all' })).rejects.toThrow(/7_0/);
    // (a source without the failure loads it)
    const again = await WorldSim.create({ ...w, source: memorySource(w.tiles) }, { active: 'all' });
    expect(again.cars.has(id.car(2))).toBe(true);
  }, 60_000);
});
