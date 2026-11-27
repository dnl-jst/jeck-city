import { afterEach, describe, expect, test } from 'vitest';
import { NEUTRAL_INPUT, type PlayerInput } from '../net/codec';
import { FIXTURE_WORLDS, haveRealAssets, haveRealWorld, realAssets, realWorld, WHOLE_CITY_TIMEOUT } from './fixture.test-util';
import { CAR_SEATS } from '../physics/carseats';
import { fromCarPoint, standPoint, toCarPoint } from './boarding';
import { headingOf, type CarPose } from './rules';
import { WorldSim, type SimEvent } from './world-sim';

/** Ticks after pressing E by which the engine runs: the walk to the door, getting in, door, starter. */
const STARTED = 360;

const N = NEUTRAL_INPUT(0);
const USE: PlayerInput = { ...N, use: true };
const GAS: PlayerInput = { ...N, forward: 1 };

/** Point d m to the left of a car (left = (cos h, −sin h)), offset `along` m forwards. */
function leftOf(c: CarPose, d: number, along = 0): { x: number; z: number } {
  const h = headingOf(c), s = Math.sin(h), co = Math.cos(h);
  return { x: c.x + co * d + s * along, z: c.z - s * d + co * along };
}

/** A car near the spawn with no other car within 12 m (room to drive off and nobody else's car in reach). */
function pickCar(sim: WorldSim): number {
  const ids = sim.cars.ids(), sp = sim.spawn;
  const home = (i: number) => sim.cars.homePose(i)!;
  let best = -1, bestD = Infinity;
  for (const i of ids) {
    const c = home(i);
    const d = Math.hypot(c.x - sp.x, c.z - sp.z);
    if (d >= bestD) continue;
    if (ids.every((j) => j === i || Math.hypot(home(j).x - c.x, home(j).z - c.z) > 12)) [best, bestD] = [i, d];
  }
  if (best < 0) throw new Error('no free-standing car');
  return best;
}

function run(sim: WorldSim, ticks: number, inputs: () => Map<number, PlayerInput> = () => new Map()): SimEvent[] {
  const ev: SimEvent[] = [];
  for (let t = 0; t < ticks; t++) ev.push(...sim.step(inputs()));
  return ev;
}

const dist = (a: { x: number; z: number }, b: { x: number; z: number }) => Math.hypot(a.x - b.x, a.z - b.z);

const worlds: [string, () => Promise<WorldSim>, boolean][] = [
  ...FIXTURE_WORLDS.map((w): [string, () => Promise<WorldSim>, boolean] => [w.name, () => w.sim(), false]),
  [haveRealAssets ? 'real assets' : 'real assets [SKIPPED: apps/client/public/world not found — run the pipeline]', async () => WorldSim.create(await realAssets()), !haveRealAssets],
  [haveRealWorld ? 'real tiles' : 'real tiles [SKIPPED: data/reference/world-s2/manifest3.json not found — set NN_TILE_WORLD]', () => WorldSim.create(realWorld(), { active: 'all' }), !haveRealWorld],
];

for (const [name, world, skip] of worlds) {
  describe.skipIf(skip)(`WorldSim (${name})`, () => {
    /**
     * Every sim a test creates, freed after it: the real city's physics world is large, and a whole file of them
     * left alive runs the Rapier (wasm) heap out of memory.
     */
    const live: WorldSim[] = [];
    const create = async (): Promise<WorldSim> => {
      const sim = await world();
      live.push(sim);
      return sim;
    };
    afterEach(() => {
      for (const sim of live.splice(0)) sim.pw.world.free();
    });
    /** A sim with player 1 standing 2.5 m left of the picked car. */
    async function nextToCar(): Promise<{ sim: WorldSim; car: number }> {
      const sim = await create();
      const car = pickCar(sim);
      sim.addPlayer(1, leftOf(sim.cars.pose(car)!, 2.5));
      run(sim, 10);
      return { sim, car };
    }

    test('two players spawn apart', async () => {
      const sim = await create();
      sim.addPlayer(0);
      sim.addPlayer(1);
      expect(dist(sim.player(0).pos, sim.player(1).pos)).toBeGreaterThanOrEqual(1.4);
      run(sim, 30);
      for (const id of [0, 1]) expect(sim.player(id).char.grounded).toBe(true);
      expect(dist(sim.player(0).pos, sim.player(1).pos)).toBeGreaterThanOrEqual(1.4);
    }, WHOLE_CITY_TIMEOUT);

    test('enter and exit', async () => {
      const { sim, car } = await nextToCar();
      let ev = sim.step(new Map([[1, USE]]));
      expect(ev).toContainEqual({ t: 'enter', id: 1, car, seat: 0 });
      expect(sim.player(1).mode).toBe('drive');
      expect(sim.player(1).carId).toBe(car);
      expect(sim.cars.driverOf(car)).toBe(1);
      // E held: still one action
      ev = run(sim, 5, () => new Map([[1, USE]]));
      expect(sim.player(1).mode).toBe('drive');
      ev.push(...run(sim, STARTED));
      expect(ev.filter((e) => e.t === 'ignition').map((e) => e.t === 'ignition' && e.e)).toEqual(['doorClose', 'crank', 'running']);
      expect(sim.player(1).engine).toBe('running');
      ev = sim.step(new Map([[1, USE]]));
      expect(ev).toContainEqual({ t: 'exit', id: 1, car, seat: 0 });
      expect(sim.player(1).mode).toBe('walk');
      expect(sim.cars.driverOf(car)).toBeNull();
      expect(sim.ignition(car).state).toBe('off');
      run(sim, 30);
      const p = sim.player(1);
      expect(p.char.grounded).toBe(true);
      expect(dist(p.pos, sim.cars.pose(car)!)).toBeLessThan(3.2);
    }, WHOLE_CITY_TIMEOUT);

    test('throttle is dead until running', async () => {
      const { sim, car } = await nextToCar();
      sim.step(new Map([[1, USE]]));
      const start = { ...sim.cars.pose(car)! };
      run(sim, 49, () => new Map([[1, GAS]]));
      expect(sim.player(1).engine).toBe('starting');
      expect(dist(sim.cars.pose(car)!, start)).toBeLessThan(0.05);
    }, WHOLE_CITY_TIMEOUT);

    test('same-tick enter: lower queue order wins', async () => {
      const sim = await create();
      const car = pickCar(sim);
      sim.addPlayer(1, leftOf(sim.cars.pose(car)!, 2.5));
      sim.addPlayer(2, leftOf(sim.cars.pose(car)!, 2, 1.2));
      run(sim, 10);
      // player 2 arrived first and stands at the driver's door: the driver; player 1 gets another seat, or none in a full car
      const ev = sim.step(new Map([[2, USE], [1, USE]]));
      expect(ev).toContainEqual({ t: 'enter', id: 2, car, seat: 0 });
      expect(sim.player(2).mode).toBe('drive');
      expect(sim.cars.driverOf(car)).toBe(2);
      expect(sim.player(1).mode).not.toBe('drive');
    }, WHOLE_CITY_TIMEOUT);

    test('driver leaves → car free, engine off', async () => {
      const { sim, car } = await nextToCar();
      sim.step(new Map([[1, USE]]));
      run(sim, STARTED);
      sim.setRadio(1, 'einslive');
      expect(sim.cars.radioOf(car)).toBe('einslive');
      sim.removePlayer(1);
      expect([...sim.players()]).toEqual([]);
      expect(sim.cars.driverOf(car)).toBeNull();
      expect(sim.cars.radioOf(car)).toBeNull();
      expect(sim.ignition(car).state).toBe('off');
      sim.addPlayer(3, leftOf(sim.cars.pose(car)!, 2.5));
      run(sim, 10);
      expect(sim.step(new Map([[3, USE]]))).toContainEqual({ t: 'enter', id: 3, car, seat: 0 });
    }, WHOLE_CITY_TIMEOUT);

    /** Where one stands to get into seat `seat` of `car` (world). */
    const doorOf = (sim: WorldSim, car: number, seat: number) => {
      const c = sim.cars.pose(car)!;
      return fromCarPoint({ x: c.x, z: c.z, heading: headingOf(c) }, standPoint(CAR_SEATS[sim.cars.typeOf(car)!], seat));
    };

    test('passengers: a seat by the door one stands at, riding along, staying when the driver leaves, out on their side', async () => {
      const sim = await create();
      const car = pickCar(sim);
      sim.addPlayer(1, doorOf(sim, car, 1));
      sim.addPlayer(2, doorOf(sim, car, 0));
      run(sim, 10);
      // the passenger gets in first: nobody drives, the engine stays off
      expect(sim.step(new Map([[1, USE]]))).toContainEqual({ t: 'enter', id: 1, car, seat: 1 });
      expect(sim.player(1)).toMatchObject({ mode: 'sit', carId: null, pass: { car, seat: 1 } });
      expect(sim.cars.driverOf(car)).toBeNull();
      run(sim, 200, () => new Map([[1, GAS]]));
      expect(sim.ignition(car).state).toBe('off');
      expect(dist(sim.cars.pose(car)!, sim.cars.homePose(car)!)).toBeLessThan(0.1); // a passenger's throttle does nothing
      // the driver gets in and drives: the passenger rides along
      expect(sim.step(new Map([[2, USE]]))).toContainEqual({ t: 'enter', id: 2, car, seat: 0 });
      run(sim, STARTED);
      run(sim, 150, () => new Map([[2, GAS]]));
      const there = sim.cars.vehicle(car)!.pose();
      expect(dist(there, sim.cars.homePose(car)!)).toBeGreaterThan(3);
      expect(dist(sim.player(1).pos, there)).toBeLessThan(0.01);
      // no getting out at speed, for the passenger either
      expect(sim.step(new Map([[1, USE], [2, GAS]]))).toContainEqual({ t: 'exitDenied', id: 1, reason: 'speed' });
      run(sim, 400, () => new Map([[2, { ...N, brake: true }]]));
      // the driver leaves: the passenger stays, the car counts as used
      expect(sim.step(new Map([[2, USE]]))).toContainEqual({ t: 'exit', id: 2, car, seat: 0 });
      run(sim, 5);
      expect(sim.cars.driverOf(car)).toBeNull();
      expect(sim.cars.occupied(car)).toBe(true);
      expect(sim.player(1).mode).toBe('sit');
      // the passenger gets out on the right
      expect(sim.step(new Map([[1, USE]]))).toContainEqual({ t: 'exit', id: 1, car, seat: 1 });
      const c = sim.cars.pose(car)!;
      expect(toCarPoint({ x: c.x, z: c.z, heading: headingOf(c) }, sim.player(1).pos.x, sim.player(1).pos.z).x).toBeLessThan(-1);
      expect(sim.player(1).mode).toBe('walk');
      expect(sim.cars.occupied(car)).toBe(false);
    }, WHOLE_CITY_TIMEOUT);

    test('passengers: a full car takes nobody else; a seat is free again when its player leaves the game', async () => {
      const sim = await create();
      const car = pickCar(sim);
      const n = CAR_SEATS[sim.cars.typeOf(car)!].seats.length;
      for (let s = 0; s < n; s++) sim.addPlayer(s + 1, doorOf(sim, car, s));
      run(sim, 10);
      for (let s = 0; s < n; s++) expect(sim.step(new Map([[s + 1, USE]]))).toContainEqual({ t: 'enter', id: s + 1, car, seat: s });
      sim.addPlayer(9, leftOf(sim.cars.pose(car)!, 2.4));
      run(sim, 10);
      expect(sim.step(new Map([[9, USE]]))).toContainEqual({ t: 'enterDenied', id: 9 });
      run(sim, 3);
      sim.removePlayer(n); // the last seat's player
      expect(sim.step(new Map([[9, USE]]))).toContainEqual({ t: 'enter', id: 9, car, seat: n - 1 });
    }, WHOLE_CITY_TIMEOUT);

    test('exit refused at speed', async () => {
      const { sim, car } = await nextToCar();
      sim.step(new Map([[1, USE]]));
      run(sim, STARTED);
      run(sim, 90, () => new Map([[1, GAS]]));
      expect(Math.abs(sim.cars.vehicle(car)!.speed())).toBeGreaterThan(2);
      const ev = sim.step(new Map([[1, { ...GAS, use: true }]]));
      expect(ev).toContainEqual({ t: 'exitDenied', id: 1, reason: 'speed' });
      expect(sim.player(1).mode).toBe('drive');
    }, WHOLE_CITY_TIMEOUT);

    test('braking: brake held, or throttle against the direction of travel; off once the driver is out', async () => {
      const { sim, car } = await nextToCar();
      sim.step(new Map([[1, USE]]));
      expect(sim.braking(car)).toBe(false);
      sim.step(new Map([[1, { ...N, brake: true }]]));
      expect(sim.braking(car)).toBe(true);
      run(sim, STARTED);
      expect(sim.braking(car)).toBe(false);
      run(sim, 90, () => new Map([[1, GAS]]));
      expect(sim.cars.vehicle(car)!.speed()).toBeGreaterThan(1);
      expect(sim.braking(car)).toBe(false);
      sim.step(new Map([[1, { ...N, forward: -1 }]]));
      expect(sim.braking(car)).toBe(true);
      run(sim, 200, () => new Map([[1, { ...N, brake: true }]]));
      expect(sim.braking(car)).toBe(true);
      sim.step(new Map([[1, USE]]));
      expect(sim.player(1).mode).toBe('walk');
      expect(sim.braking(car)).toBe(false);
    }, WHOLE_CITY_TIMEOUT);

    test('deterministic replay', async () => {
      let car = -1;
      const play = async () => {
        const sim = await create();
        if (car < 0) car = pickCar(sim);
        const c = sim.cars.pose(car)!;
        sim.addPlayer(1, leftOf(c, 2.5));
        sim.addPlayer(2);
        // player 1 walks into the car's side (yaw towards it), gets in after 5 s and drives a curve; player 2 strolls
        const towards = Math.atan2(c.x - leftOf(c, 2.5).x, c.z - leftOf(c, 2.5).z);
        for (let t = 0; t < 760; t++) {
          const p1: PlayerInput = t < 300 ? { ...NEUTRAL_INPUT(towards), forward: 0.5 } : t === 300 ? { ...N, use: true } : { ...N, forward: 1, right: t > 610 ? 0.6 : 0 };
          const p2: PlayerInput = { ...NEUTRAL_INPUT(t * 0.01), forward: 1, run: t % 200 < 100, jump: t % 90 === 0 };
          sim.step(new Map([[1, p1], [2, p2]]));
        }
        return sim;
      };
      const [s1, s2] = [await play(), await play()];
      expect(s1.player(1).mode).toBe('drive');
      for (const id of [1, 2]) {
        const p = s1.player(id).pos, q = s2.player(id).pos;
        expect(Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z)).toBeLessThan(1e-6);
      }
      expect(dist(s1.cars.pose(car)!, s1.cars.homePose(car)!)).toBeGreaterThan(5); // it really drove
    }, WHOLE_CITY_TIMEOUT);
  });
}
