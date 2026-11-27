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
const GOLDEN = { digest: '29cb5c838e6e3af2', enters: 20, mounts: 9, lamps: 1, resets: 20 };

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
