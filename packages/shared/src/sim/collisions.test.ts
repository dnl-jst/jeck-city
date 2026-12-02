import { describe, expect, test } from 'vitest';
import { NEUTRAL_INPUT, type PlayerInput } from '../net/codec';
import { TUNING } from '../physics/tuning';
import { KNOCKDOWN_S } from '../net/constants';
import { FIXTURE_WORLDS, idsOf, type SimWorld } from './fixture.test-util';
import { WorldSim, type SimEvent } from './world-sim';

const N = NEUTRAL_INPUT(0);
const R = TUNING.character.radius;

async function newSim(form: SimWorld): Promise<WorldSim> {
  return form.sim();
}

/** Car 0 stands at (5, 0) facing +z; give it speed `v` m/s along +z. */
function launch(sim: WorldSim, v: number): void {
  sim.cars.vehicle(idsOf(sim).car(0))!.chassis.setLinvel({ x: 0, y: 0, z: v }, true);
}

const kmh = (v: number) => v / 3.6;

for (const form of FIXTURE_WORLDS) describe(`people and cars (${form.name})`, () => {
  test('car at 30 km/h knocks a walker down for KNOCKDOWN_S', async () => {
    const sim = await newSim(form);
    sim.addPlayer(1, { x: 5, z: 10 });
    sim.step(new Map());
    sim.step(new Map());
    const start = sim.player(1).pos;
    const ev: SimEvent[] = [];
    let downTicks = 0;
    for (let t = 0; t < 60 * (KNOCKDOWN_S + 2); t++) {
      if (!ev.some((e) => e.t === 'knock')) launch(sim, kmh(30)); // an undriven car brakes: hold 30 km/h up to the hit
      ev.push(...sim.step(new Map()));
      if (sim.player(1).mode === 'down') downTicks++;
    }
    expect(ev.filter((e) => e.t === 'knock')).toEqual([{ t: 'knock', id: 1, by: idsOf(sim).car(0) }]);
    expect(ev.filter((e) => e.t === 'impact')).toHaveLength(1);
    expect(Math.abs(downTicks - KNOCKDOWN_S * 60)).toBeLessThanOrEqual(1);
    expect(sim.player(1).mode).toBe('walk');
    expect(sim.player(1).pos.z - start.z).toBeGreaterThan(0); // displaced in the driving direction (+z)
  }, 30_000);

  test('a held player (its surroundings incomplete) is neither knocked down nor pushed apart from others', async () => {
    const sim = await newSim(form);
    sim.addPlayer(1, { x: 5, z: 10 });
    sim.addPlayer(2, { x: 5.3, z: 10 }); // (overlapping player 1)
    sim.step(new Map());
    (sim as unknown as { held: Set<number> }).held.add(1); // (as WorldSim.holdUnready holds a player)
    const p1 = sim.player(1).pos;
    const ev: SimEvent[] = [];
    for (let t = 0; t < 60 * 3; t++) {
      if (!ev.some((e) => e.t === 'knock')) launch(sim, kmh(30));
      ev.push(...sim.step(new Map()));
    }
    expect(ev.filter((e) => e.t === 'knock' && e.id === 1)).toEqual([]);
    expect(sim.player(1).mode).toBe('walk');
    const q1 = sim.player(1).pos;
    expect(Math.hypot(q1.x - p1.x, q1.y - p1.y, q1.z - p1.z)).toBeLessThan(1e-6);
    expect(ev.some((e) => e.t === 'knock' && e.id === 2)).toBe(true); // (the other one, not held, is)
  }, 30_000);

  test('the car keeps its speed through a knockdown', async () => {
    const sim = await newSim(form);
    sim.addPlayer(1, { x: 5, z: 10 });
    sim.step(new Map());
    let hit = false;
    for (let t = 0; t < 400 && !hit; t++) {
      launch(sim, kmh(30));
      hit = sim.step(new Map()).some((e) => e.t === 'knock');
    }
    expect(hit).toBe(true);
    const v = sim.cars.vehicle(idsOf(sim).car(0))!.chassis.linvel();
    expect(Math.hypot(v.x, v.z) * 3.6).toBeGreaterThanOrEqual(25);
  }, 30_000);

  test('car at 5 km/h pushes without knockdown', async () => {
    const sim = await newSim(form);
    sim.addPlayer(1, { x: 5, z: 4 });
    sim.step(new Map());
    const ev: SimEvent[] = [];
    for (let t = 0; t < 150; t++) {
      launch(sim, kmh(5));
      ev.push(...sim.step(new Map()));
    }
    expect(ev.filter((e) => e.t === 'knock')).toEqual([]);
    expect(sim.player(1).mode).toBe('walk');
    // ahead of the bumper, outside the chassis
    const c = sim.cars.pose(idsOf(sim).car(0))!, p = sim.player(1).pos;
    expect(p.z).toBeGreaterThan(c.z + TUNING.vehicle.length / 2 - 0.1);
  }, 30_000);

  test.each([['behind', 5, -2.45], ['beside', 6.35, 0.5]])('a person %s a creeping car is never shoved into it', async (_n, x, z) => {
    const sim = await newSim(form);
    sim.addPlayer(1, { x, z });
    sim.step(new Map());
    let prev = sim.player(1).pos;
    const V = TUNING.vehicle;
    for (let t = 0; t < 150; t++) {
      launch(sim, kmh(5));
      sim.step(new Map());
      const p = sim.player(1).pos, c = sim.cars.pose(idsOf(sim).car(0))!;
      expect(Math.hypot(p.x - prev.x, p.z - prev.z)).toBeLessThan(0.55);
      const inside = Math.abs(p.x - c.x) < V.width / 2 && Math.abs(p.z - c.z) < V.length / 2;
      expect(inside).toBe(false);
      prev = p;
    }
  }, 30_000);

  test('walkers do not overlap', async () => {
    const sim = await newSim(form);
    sim.addPlayer(1, { x: -40, z: -4 });
    sim.addPlayer(2, { x: -40, z: 4 });
    sim.step(new Map());
    let min = Infinity;
    for (let t = 0; t < 360; t++) {
      sim.step(new Map([[1, { ...NEUTRAL_INPUT(0), forward: 1 }], [2, { ...NEUTRAL_INPUT(Math.PI), forward: 1 }]]));
      const a = sim.player(1).pos, b = sim.player(2).pos;
      min = Math.min(min, Math.hypot(a.x - b.x, a.z - b.z));
    }
    expect(min).toBeGreaterThanOrEqual(2 * R - 0.05);
  }, 30_000);

  test('down player ignores input', async () => {
    const sim = await newSim(form);
    sim.addPlayer(1, { x: -40, z: 0 });
    sim.step(new Map());
    sim.onFoot()[0]!.char.knock({ x: 0, y: 0, z: 0 }, 60);
    const start = sim.player(1).pos;
    const walk: PlayerInput = { ...N, forward: 1, run: true };
    for (let t = 0; t < 30; t++) {
      sim.step(new Map([[1, walk]]));
      expect(sim.player(1).mode).toBe('down');
    }
    const p = sim.player(1).pos;
    expect(Math.hypot(p.x - start.x, p.z - start.z)).toBeLessThan(0.01);
    for (let t = 0; t < 40; t++) sim.step(new Map([[1, walk]]));
    expect(sim.player(1).pos.z).toBeGreaterThan(start.z + 0.5); // up again and walking
  }, 30_000);

  test('a down player cannot get into a car', async () => {
    const sim = await newSim(form);
    sim.addPlayer(1, { x: 2.5, z: 0 });
    sim.step(new Map());
    sim.onFoot()[0]!.char.knock({ x: 0, y: 0, z: 0 }, 60);
    sim.step(new Map());
    const ev = sim.step(new Map([[1, { ...N, use: true }]]));
    expect(ev.some((e) => e.t === 'enter')).toBe(false);
    expect(sim.player(1).mode).toBe('down');
    expect(sim.cars.driverOf(idsOf(sim).car(0))).toBeNull();
    sim.step(new Map()); // E released
    for (let t = 0; t < 70; t++) sim.step(new Map());
    // (whichever seat is behind the door they lie at)
    expect(sim.step(new Map([[1, { ...N, use: true }]]))).toContainEqual(expect.objectContaining({ t: 'enter', id: 1, car: idsOf(sim).car(0) }));
  }, 30_000);
});
