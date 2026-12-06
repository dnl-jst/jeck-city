import { NEUTRAL_INPUT, type PlayerInput } from '../net/codec';
import { RESET_AFTER_S, TICK_HZ } from '../net/constants';
import { fixturePlan, type FixturePlan, type WorldIds } from './fixture.test-util';
import type { SimEvent, WorldSim } from './world-sim';

/**
 * The fixture grown for scenarios that touch many objects: terrain ±200 m (chunk lines x = 0, z = 0 in the middle of
 * the play), boundary ±190 m, 48 parked cars on a 6 × 8 grid around the spawn (both sides of the chunk lines), 24
 * bikes in two rows, 6 lamps along the driving lines.
 */
export function busyPlan(): FixturePlan {
  const a = fixturePlan();
  const cols = 401;
  a.terrain = { x0: -200, z0: -200, cols, rows: cols, datum: 0, heights: new Float32Array(cols * cols) };
  a.boundary = [[-190, -190], [190, -190], [190, 190], [-190, 190]];
  a.parked = [];
  for (let r = 0; r < 8; r++) for (let c = 0; c < 6; c++) {
    a.parked.push({ x: -25 + c * 10, z: -30 + r * 8, heading: (r % 2) * Math.PI + c * 0.2, color: 0x101010 * (c + 1), type: (r + c) % 4 });
  }
  a.bikes = [];
  for (let k = 0; k < 24; k++) a.bikes.push({ x: -30 + (k % 12) * 5, z: k < 12 ? -40 : 40, heading: k * 0.5, type: k % 7, color: 0x3366cc + k, down: k % 9 === 4 });
  a.lamps = [[-5, -38], [3, -36], [-40, 0], [40, 2], [0, 37], [12, 45]];
  a.trees = [[-10, -60]];
  return a;
}

/** Deterministic pseudo-random numbers in [0, 1). */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

const IDLE = RESET_AFTER_S * TICK_HZ;

/**
 * A fixed play on busyPlan's sim (players 1 and 2): random walking, driving and riding with E pressed now and then
 * (cars entered, bikes mounted, things pushed and knocked over), a teleport away and idle time so that the resets run,
 * then play again; once a car is shoved into a lamp through its body. after(events) runs after every step (and once after each teleport, with no events).
 */
export function playScenario(sim: WorldSim, ids: WorldIds, after: (ev: SimEvent[]) => void, ticks = 2400): void {
  const rnd = lcg(7);
  sim.addPlayer(1, { x: -22, z: -27 });
  sim.addPlayer(2, { x: -28, z: -38 });
  after([]);
  const input = (k: number): PlayerInput => {
    const yaw = rnd() * 2 * Math.PI;
    return { ...NEUTRAL_INPUT(yaw), forward: rnd() < 0.8 ? 1 : -1, right: rnd() * 2 - 1, run: rnd() < 0.5, use: rnd() < 0.3, brake: rnd() < 0.05 };
  };
  let held = new Map<number, PlayerInput>();
  const play = (n: number) => {
    for (let t = 0; t < n; t++) {
      // a new input every 20 ticks, E only on its first ticks
      if (t % 20 === 0) held = new Map([[1, input(t)], [2, input(t + 50)]]);
      else held = new Map([...held].map(([p, i]) => [p, { ...i, use: false }]));
      after(sim.step(held));
    }
  };
  const away = (p: number, at: { x: number; z: number }) => {
    sim.removePlayer(p);
    sim.addPlayer(p, at);
    after([]);
  };
  play(ticks);
  // car 2 (at (−5, −30)) shoved into lamp 0 at 54 km/h, from outside the pool (as a test or a replay would)
  for (let t = 0; t < 120; t++) {
    sim.cars.vehicle(ids.car(2))?.chassis.setLinvel({ x: 0, y: 0, z: -15 }, true);
    after(sim.step(new Map()));
  }
  play(ticks / 2);
  away(1, { x: -170, z: -170 });
  away(2, { x: 170, z: -170 });
  play(120);
  sim.advanceIdleTicks(IDLE);
  play(180);
  away(1, { x: 0, z: -20 });
  play(ticks / 2);
}
