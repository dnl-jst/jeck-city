import { describe, expect, test } from 'vitest';
import { fallOf, WorldSim } from '@nn/shared';
import { countAccesses, countingSim } from '../../../packages/shared/src/sim/counting.test-util';
import { fixtureWorld } from '../../../packages/shared/src/sim/fixture.test-util';
import { busyPlan, playScenario } from '../../../packages/shared/src/sim/scenario.test-util';
import { setPose, syncObjects } from './slow-sync';
import { BikeSlowState, CarState, LampState, NippesState } from './state';

const ENGINE = { off: 0, starting: 1, running: 2 } as const;

/** The room's syncState for cars, bikes and lamps as it was (d8a31ff): a pass over every car and bike id. */
function legacySync(sim: WorldSim, state: NippesState): void {
  const cars = sim.cars;
  for (const key of [...state.cars.keys()]) if (!cars.has(Number(key))) state.cars.delete(key);
  for (const i of cars.ids()) {
    const key = String(i);
    const driver = cars.driverOf(i);
    if (!cars.occupied(i) && !cars.isMoved(i)) {
      if (state.cars.has(key)) state.cars.delete(key);
      continue;
    }
    const v = cars.vehicle(i);
    let e = state.cars.get(key);
    const fresh = !e;
    if (!e) state.cars.set(key, (e = new CarState()));
    const ign = sim.ignition(i);
    const d = driver ?? -1, engine = ENGINE[ign.state], lights = ign.lightLevel() > 0, radio = cars.radioOf(i) ?? '';
    if (e.driver !== d) e.driver = d;
    if (e.engine !== engine) e.engine = engine;
    if (e.lights !== lights) e.lights = lights;
    if (e.radio !== radio) e.radio = radio;
    if (fresh || !v || v.chassis.isSleeping()) setPose(e, v ? v.pose() : cars.pose(i)!);
  }
  const bikes = sim.bikes, rolling = new Set(bikes.awake());
  for (const key of [...state.bikes.keys()]) if (!bikes.has(Number(key))) state.bikes.delete(key);
  for (const i of bikes.ids()) {
    const key = String(i);
    const rider = bikes.riderOf(i);
    if (rider === null && !bikes.isMoved(i)) {
      if (state.bikes.has(key)) state.bikes.delete(key);
      continue;
    }
    let e = state.bikes.get(key);
    const fresh = !e;
    if (!e) state.bikes.set(key, (e = new BikeSlowState()));
    const r = rider ?? -1;
    if (e.rider !== r) e.rider = r;
    if (fresh || (rider === null && !rolling.has(i))) {
      const p = bikes.pose(i)!;
      for (const k of ['x', 'y', 'z', 'heading'] as const) if (e[k] !== p[k]) e[k] = p[k];
      const fall = fallOf(p);
      if (e.fall !== fall) e.fall = fall;
    }
  }
  const lying = new Set<string>();
  for (const i of sim.lampsDown()) {
    if (sim.lampState(i) !== 'lying') continue;
    const key = String(i);
    lying.add(key);
    let e = state.lamps.get(key);
    if (!e) state.lamps.set(key, (e = new LampState()));
    setPose(e, sim.props.lampPose(i)!);
  }
  for (const key of [...state.lamps.keys()]) if (!lying.has(key)) state.lamps.delete(key);
}

/** A state map as its entries in order (key and fields): order matters on the wire. */
const dump = (s: NippesState) => JSON.stringify(['cars', 'bikes', 'lamps'].map((m) => [...(s as unknown as Record<string, Map<string, { toJSON(): unknown }>>)[m]!].map(([k, v]) => [k, v.toJSON()])));

describe('syncObjects', () => {
  test('gives the state the old pass over every id gave, in the same order, every sync of the busy scenario', async () => {
    const w = fixtureWorld(busyPlan());
    const sim = await WorldSim.create(w, { active: 'all' });
    const old = new NippesState(), now = new NippesState();
    let syncs = 0, seen = 0;
    playScenario(sim, w.ids, () => {
      if (sim.tick % 3 !== 0) return;
      legacySync(sim, old);
      syncObjects(sim, now);
      expect(dump(now)).toBe(dump(old));
      syncs++;
      seen = Math.max(seen, old.cars.size + old.bikes.size + old.lamps.size);
    });
    expect(syncs).toBeGreaterThan(1000);
    expect(seen).toBeGreaterThanOrEqual(5); // the state did hold entries (cars, bikes and a lamp)
  }, 120_000);

  test('on 50 000 cars and 50 000 bikes, all loaded: one sync touches fewer than 500 pool entries', async () => {
    const { sim } = await countingSim();
    sim.addPlayer(1, { x: 0, z: 0 });
    const state = new NippesState();
    for (let t = 0; t < 130; t++) {
      sim.step(new Map());
      if (t % 3 === 0) syncObjects(sim, state);
    }
    const count = countAccesses(sim);
    sim.step(new Map());
    count.reset();
    syncObjects(sim, state);
    const n = count.n();
    count.reset();
    legacySync(sim, new NippesState());
    console.log('pool entries per sync: syncObjects', n, 'the pass over every id', count.n());
    expect(n).toBeLessThan(500);
  }, 120_000);
});
