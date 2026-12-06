import { describe, expect, test } from 'vitest';
import { memorySource, RESET_AFTER_S, TICK_HZ, WorldSim, type SimTile, type TileSource } from '@nn/shared';
import { fixtureWorld } from '../../../packages/shared/src/sim/fixture.test-util';
import { longStrip } from '../../../packages/shared/src/sim/strip.test-util';
import { syncObjects } from './slow-sync';
import { NippesState } from './state';

/** As the room: the paced update with `pending` waiting, then the step. */
const tick = (sim: WorldSim, pending: { x: number; z: number }[] = []) => {
  sim.updateAround(pending, 3, true);
  sim.step(new Map());
};

async function place(sim: WorldSim, id: number, at: { x: number; z: number }): Promise<void> {
  let ready = false;
  void sim.readyAround([at]).then(() => (ready = true));
  for (let i = 0; i < 600 && !ready; i++) {
    tick(sim, [at]);
    await new Promise((r) => setImmediate(r));
  }
  sim.addPlayer(id, at);
}

describe('displaced objects whose chunk nobody has loaded', () => {
  test('a car, a bike and a lying lamp go home after RESET_AFTER_S without their chunk being read; their room-state entries go', async () => {
    const plan = longStrip();
    plan.bikes.push({ x: 1420, z: -20, heading: 0, type: 0, color: 0x3366cc });
    const w = fixtureWorld(plan);
    const ok = memorySource(w.tiles), reads: string[] = [];
    const source: TileSource = { load: (k) => (reads.push(k), ok.load(k)), loadNow: (k) => { reads.push(k); return w.tiles.find((t: SimTile) => `${t.ix}_${t.iz}` === k)!; } };
    const sim = await WorldSim.create({ manifest: w.manifest, source }, { active: 'players', startEmpty: true });
    const car = w.ids.car(2), bike = w.ids.bike(1), lamp = w.ids.lamp(1);
    await place(sim, 1, { x: 1380, z: 10 });
    // displaced: the car and the bike moved 3 m, the lamp knocked over (as the client places them from the slow state)
    const c = sim.cars.pose(car)!, b = sim.bikes.pose(bike)!, l = sim.props.lampPose(lamp)!;
    sim.cars.place(car, { ...c, x: c.x - 3 });
    sim.bikes.place(bike, { ...b, x: b.x - 3 });
    sim.props.follow(lamp, { ...l, qx: Math.SQRT1_2, qy: 0, qz: 0, qw: Math.SQRT1_2 });
    for (let i = 0; i < 10; i++) tick(sim);
    const state = new NippesState();
    syncObjects(sim, state);
    // (the lamp is still tipping, held by follow: the state lists lying lamps)
    expect([state.cars.has(String(car)), state.bikes.has(String(bike)), sim.lampState(lamp)]).toEqual([true, true, 'tipping']);
    // everyone goes to the spawn: chunk 7_0 is dropped, the three keep their state without it
    sim.removePlayer(1);
    await place(sim, 1, { x: 0, z: 0 });
    for (let i = 0; i < 120; i++) tick(sim);
    expect(sim.tiled.loaded('7_0')).toBe(false);
    syncObjects(sim, state);
    expect([state.cars.has(String(car)), state.bikes.has(String(bike)), state.lamps.has(String(lamp))]).toEqual([true, true, true]);
    expect(sim.lampState(lamp)).toBe('lying');
    const before = reads.length;
    sim.advanceIdleTicks(RESET_AFTER_S * TICK_HZ);
    for (let i = 0; i < 2 * TICK_HZ; i++) tick(sim);
    // home, and forgotten (their tile has them there); nothing read for it
    expect([sim.cars.has(car), sim.bikes.has(bike), sim.props.lampPose(lamp), sim.lampState(lamp)]).toEqual([false, false, undefined, 'standing']);
    expect(sim.displaced()).toEqual({ cars: [], bikes: [], lamps: [] });
    expect(reads.length).toBe(before);
    syncObjects(sim, state);
    expect([state.cars.size, state.bikes.size, state.lamps.size]).toEqual([0, 0, 0]);
    // a player coming back finds them at home
    sim.removePlayer(1);
    await place(sim, 1, { x: 1380, z: 10 });
    expect(sim.cars.pose(car)).toEqual(sim.cars.homePose(car));
    expect(sim.bikes.pose(bike)).toEqual(sim.bikes.homePose(bike));
    expect(sim.lampState(lamp)).toBe('standing');
  }, 60_000);
});
