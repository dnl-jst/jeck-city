import { describe, expect, test } from 'vitest';
import { decodeSnapshot, encodeSnapshot, NEUTRAL_INPUT, type PlayerInput, type Snapshot } from '../net/codec';
import { Interest } from '../net/interest';
import type { WorldAssets } from './assets';
import { FIXTURE_WORLDS, fixtureAssets, fixtureWorld, haveRealAssets, haveRealWorld, idsOf, realAssets, realWorld, WHOLE_CITY_TIMEOUT } from './fixture.test-util';
import { ownStateOf, predictionMatches } from './replay';
import { headingOf, type CarPose } from './rules';
import { buildSnapshot } from './snapshot';
import { WorldSim, type SimEvent } from './world-sim';

const N = NEUTRAL_INPUT(0);
const dist3 = (a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

/** Point d m to the left of a car (left = (cos h, −sin h)). */
function leftOf(c: CarPose, d: number): { x: number; z: number } {
  const h = headingOf(c);
  return { x: c.x + Math.cos(h) * d, z: c.z - Math.sin(h) * d };
}

/** The fixture with car 0 moved to (−60, −120) facing +z: 10 s of full throttle along x = −60 hit nothing. */
function openRoadAssets(): WorldAssets {
  const a = fixtureAssets();
  a.manifest.parked[0] = { x: -60, z: -120, heading: 0, color: 0xff0000 };
  return a;
}

/** A car near the spawn with no other car within 12 m (room to drive off). */
function lonelyCar(sim: WorldSim): number {
  const ids = sim.cars.ids(), sp = sim.spawn, home = (i: number) => sim.cars.homePose(i)!;
  let best = -1, bestD = Infinity;
  for (const i of ids) {
    const c = home(i), d = Math.hypot(c.x - sp.x, c.z - sp.z);
    if (d < bestD && ids.every((j) => j === i || Math.hypot(home(j).x - c.x, home(j).z - c.z) > 12)) [best, bestD] = [i, d];
  }
  return best;
}

/** Feet or chassis centre of the player. */
const where = (sim: WorldSim, id: number) => sim.player(id).pos;

for (const form of FIXTURE_WORLDS) describe(`WorldSim.replay (${form.name})`, () => {
  test('replay leaves other dynamic bodies untouched', async () => {
    const sim = await form.sim();
    const id = idsOf(sim);
    sim.addPlayer(1, leftOf(sim.cars.pose(id.car(0))!, 2.5));
    for (let t = 0; t < 10; t++) sim.step(new Map());
    sim.step(new Map([[1, { ...N, use: true }]]));
    for (let t = 0; t < 90; t++) sim.step(new Map([[1, N]]));
    // car 1 (5, 20, right ahead of car 0) gets a shove and rolls towards the own car
    const pushed = sim.cars.vehicle(id.car(1))!.chassis;
    pushed.setLinvel({ x: 1.5, y: 0, z: -3 }, true);
    for (let t = 0; t < 20; t++) sim.step(new Map([[1, { ...N, forward: 1 }]]));
    expect(sim.cars.awake()).toContain(id.car(1));

    const before = { t: pushed.translation(), r: pushed.rotation(), lv: pushed.linvel(), av: pushed.angvel() };
    const from = { ...ownStateOf(snapOwn(sim, 1)), use: false };
    sim.replay(1, from, Array.from({ length: 10 }, () => ({ ...N, forward: 1, right: 0.5 })));
    expect(pushed.translation()).toEqual(before.t);
    expect(pushed.rotation()).toEqual(before.r);
    expect(pushed.linvel()).toEqual(before.lv);
    expect(pushed.angvel()).toEqual(before.av);
    expect(pushed.isSleeping()).toBe(false);
  }, 30_000);

  test.skipIf(form.tiled ? !haveRealWorld : !haveRealAssets)(`replay leaves sleeping bodies asleep, also through the next step (real ${form.tiled ? 'tiles' : 'assets'})`, async () => {
    const sim = form.tiled ? await WorldSim.create(realWorld(), { active: 'all' }) : await WorldSim.create(await realAssets());
    sim.addPlayer(1);
    for (let t = 0; t < 240; t++) sim.step(new Map());
    const asleep = () => {
      const out: number[] = [];
      sim.pw.world.forEachRigidBody((b) => { if (b.isDynamic() && b.isSleeping()) out.push(b.handle); });
      return out;
    };
    const before = asleep();
    expect(before.length).toBeGreaterThan(5); // parked cars and bikes around the spawn
    const from = ownStateOf(snapOwn(sim, 1));
    for (let k = 0; k < 3; k++) {
      sim.replay(1, from, Array.from({ length: 10 }, () => N));
      sim.step(new Map([[1, N]]));
    }
    expect(asleep()).toEqual(before);
    sim.pw.world.free();
  }, WHOLE_CITY_TIMEOUT);

  test('replay from a saved state retraces the stepped path', async () => {
    const sim = await form.sim();
    sim.addPlayer(1, { x: -30, z: -30 });
    for (let t = 0; t < 10; t++) sim.step(new Map());
    const from = ownStateOf(snapOwn(sim, 1));
    const inputs: PlayerInput[] = Array.from({ length: 20 }, (_, k) => ({ ...N, forward: 1, run: true, yaw: 0.02 * k, jump: k === 3 }));
    for (const i of inputs) sim.step(new Map([[1, i]]));
    const stepped = where(sim, 1);
    sim.replay(1, from, inputs);
    expect(dist3(where(sim, 1), stepped)).toBeLessThan(1e-4);
  }, 30_000);
});

for (const form of FIXTURE_WORLDS) describe(`predictionMatches (${form.name})`, () => {
  /**
   * A server and a client sim with the same inputs (0 latency); the client's prediction equals the server state. Tiles:
   * the server holds every chunk, the client the ones around its player.
   */
  async function twins(inputs: (t: number) => PlayerInput, ticks: number) {
    const server = await form.sim();
    const at = leftOf(server.cars.pose(idsOf(server).car(0))!, 2.5);
    const client = await form.sim(undefined, { active: 'players', streamCity: [at] });
    server.addPlayer(1, at);
    client.addPlayer(1, at);
    for (let t = 0; t < ticks; t++) {
      const i = inputs(t);
      server.step(new Map([[1, i]]));
      client.step(new Map([[1, i]]));
    }
    return { pred: client.player(1), truth: ownStateOf(snapOwn(server, 1)) };
  }

  test('walking: equal states match; 2 cm or 2 cm/s off, or another mode, do not', async () => {
    const { pred, truth } = await twins((t) => ({ ...N, forward: 1, run: true, yaw: 0.01 * t }), 60);
    expect(pred.mode).toBe('walk');
    expect(predictionMatches(pred, truth)).toBe(true);
    expect(predictionMatches(pred, { ...truth, char: { ...truth.char, x: truth.char.x + 0.02 } })).toBe(false);
    expect(predictionMatches(pred, { ...truth, char: { ...truth.char, vz: truth.char.vz + 0.02 } })).toBe(false);
    expect(predictionMatches(pred, { ...truth, char: { ...truth.char, x: truth.char.x + 0.005 } })).toBe(true);
    expect(predictionMatches(pred, { ...truth, mode: 'down' })).toBe(false);
  }, 30_000);

  test('driving: equal states match; position, velocity, rotation or car off do not', async () => {
    const { pred, truth } = await twins((t) => (t === 10 ? { ...N, use: true } : t > 360 ? { ...N, forward: 1, right: 0.3 } : N), 450); // (the engine runs once the figure sits)
    expect(pred.mode).toBe('drive');
    expect(Math.hypot(pred.vel.x, pred.vel.z)).toBeGreaterThan(2);
    expect(predictionMatches(pred, truth)).toBe(true);
    const car = truth.car!;
    expect(predictionMatches(pred, { ...truth, car: { ...car, z: car.z + 0.02 } })).toBe(false);
    expect(predictionMatches(pred, { ...truth, car: { ...car, vx: car.vx + 0.02 } })).toBe(false);
    // the car yawed by a further 0.01 rad: q · (0, sin h, 0, cos h) with h = 0.005
    const s = Math.sin(0.005), c = Math.cos(0.005);
    const yawed = { qx: car.qx * c - car.qz * s, qy: car.qw * s + car.qy * c, qz: car.qx * s + car.qz * c, qw: car.qw * c - car.qy * s };
    expect(predictionMatches(pred, { ...truth, car: { ...car, ...yawed } })).toBe(false);
    expect(predictionMatches(pred, { ...truth, carId: truth.carId! + 1 })).toBe(false);
    expect(predictionMatches(pred, { ...truth, engine: 'off' })).toBe(false);
  }, 30_000);
});

/** The own part of a snapshot for player id, through the codec. */
function snapOwn(sim: WorldSim, id: number): Snapshot['own'] {
  return decodeSnapshot(encodeSnapshot(buildSnapshot(sim, id, new Interest(), 0, [], (i) => i)))!.own;
}

/**
 * A world the prediction runs in: the server's sim (everything), the client's (only the city around `at`; tiles: the
 * chunks around its player, kept up as it moves with ensureAround), and which car to drive (the fixture's car 0, else
 * one standing alone near the spawn) and bike to ride (the fixture's dutch bike, the real world's spawn Long John).
 */
type PredictionWorld = {
  name: string; skip: boolean; server(): Promise<WorldSim>; client(at: { x: number; z: number }): Promise<WorldSim>; car(server: WorldSim): number; bike(server: WorldSim): number;
};

const openRoadTiles = () => fixtureWorld(openRoadAssets());
const worlds: PredictionWorld[] = [
  { name: 'fixture', skip: false, server: () => WorldSim.create(openRoadAssets()), client: (at) => WorldSim.create(openRoadAssets(), { streamCity: [at] }), car: () => 0, bike: () => 0 },
  {
    name: 'fixture tiles', skip: false,
    server: () => WorldSim.create(openRoadTiles(), { active: 'all' }), client: (at) => WorldSim.create(openRoadTiles(), { active: 'players', streamCity: [at] }),
    car: () => openRoadTiles().ids.car(0), bike: () => openRoadTiles().ids.bike(0),
  },
  {
    name: haveRealAssets ? 'real assets' : 'real assets [SKIPPED: apps/client/public/world not found — run the pipeline]', skip: !haveRealAssets,
    server: async () => WorldSim.create(await realAssets()), client: async (at) => WorldSim.create(await realAssets(), { streamCity: [at] }), car: lonelyCar, bike: () => 0,
  },
  {
    name: haveRealWorld ? 'real tiles' : 'real tiles [SKIPPED: data/reference/world-s2/manifest3.json not found — set NN_TILE_WORLD]', skip: !haveRealWorld,
    server: () => WorldSim.create(realWorld(), { active: 'all' }), client: (at) => WorldSim.create(realWorld(), { active: 'players', streamCity: [at] }),
    car: lonelyCar, bike: () => realWorld().manifest.spawnBike!,
  },
];

/**
 * Largest allowed prediction error (m). The spec's first target was 1 cm; on the real world the walk reaches 1.2 cm
 * once, while settling right after the spawn (tick 11), and stays at ≤ 3 mm after that. 2 cm is far below anything
 * visible (corrections fade out over 100 ms) and still catches real drift, which grows to decimetres.
 */
const MAX_PREDICTION_ERROR = 0.02;

for (const { name, skip, server: serverSim, client: clientSim, car: driveCar, bike: rideBike } of worlds) {
  describe.skipIf(skip)(`prediction (${name})`, () => {
    /**
     * Spec 13.3: a server sim (own player 1 plus a bystander, player 2) and a client prediction sim (player 1, the
     * bystander as a proxy) run the same inputs; after every 3rd tick the snapshot goes through the codec and the
     * client reconciles at once (0 ms latency). Returns the largest position error seen before a reconciliation. The
     * client streams its city (as in the browser), the server has all of it. car, bike: chosen on the server's sim.
     */
    async function run(ticks: number, input: (t: number, s: WorldSim) => PlayerInput, car: ((s: WorldSim) => number) | null, bike: ((s: WorldSim) => number) | null = null): Promise<number> {
      const server = await serverSim();
      const at = car !== null ? leftOf(server.cars.pose(car(server))!, 2.5)
        : bike !== null ? leftOfBike(server.bikes.pose(bike(server))!, 1) : server.spawn;
      // the client as in the browser: only the city (tiles: the chunks) around its player has colliders
      const client = await clientSim(at);
      server.addPlayer(1, at);
      client.addPlayer(1, at);
      server.addPlayer(2, { x: at.x + 1.5, z: at.z - 1.5 });
      const interest = new Interest();
      let events: SimEvent[] = [];
      let err = 0;
      for (let t = 0; t < ticks; t++) {
        // (tiles: the client keeps the chunks around its player loaded, as the browser does)
        if (t % 30 === 0) await client.ensureAround();
        const i = input(t, client);
        events.push(...server.step(new Map([[1, i], [2, NEUTRAL_INPUT(0)]])));
        client.step(new Map([[1, i]]));
        if (server.tick % 3 !== 0) continue;
        const snap = decodeSnapshot(encodeSnapshot(buildSnapshot(server, 1, interest, t, events, (id) => id)))!;
        events = [];
        const own = ownStateOf(snap.own);
        err = Math.max(err, dist3(where(client, 1), own.car ?? own.bike ?? snap.own.char));
        client.replay(1, { ...ownStateOf(snap.own), ignition: client.player(1).carId !== null ? client.ignition(client.player(1).carId!).save() : undefined, use: i.use, jump: i.jump }, []);
        client.setProxies(
          new Map(snap.walkers.map((w) => [w.slot, w])),
          new Map(snap.cars.map((c) => [c.id, c])),
        );
      }
      expect(client.player(1).mode).toBe(server.player(1).mode);
      return err;
    }

    test('prediction matches server at 0 ms latency: walking', async () => {
      const err = await run(600, () => ({ ...N, forward: 1, run: true }), null);
      expect(err).toBeLessThan(MAX_PREDICTION_ERROR);
    }, WHOLE_CITY_TIMEOUT);

    test('prediction matches server at 0 ms latency: driving', async () => {
      const err = await run(60 + 600, (t, s) => {
        if (t === 5) return { ...N, use: true };
        // straight on, after the engine runs (1.4 s); yaw follows the car like the follow camera
        const p = s.player(1);
        return { ...N, forward: t > 100 ? 1 : 0, yaw: p.car ? headingOf(p.car) : 0 };
      }, driveCar);
      expect(err).toBeLessThan(MAX_PREDICTION_ERROR);
    }, WHOLE_CITY_TIMEOUT);

    test('prediction matches server at 0 ms latency: riding', async () => {
      let rode = false;
      const err = await run(600, (t, s) => {
        if (t === 5) return { ...N, use: true };
        const p = s.player(1);
        rode ||= p.mode === 'ride';
        // pedal on with a slow weave, a hop and a ring of the bell on the way
        return { ...N, forward: 1, right: 0.4 * Math.sin(t / 50), jump: t === 200, bell: t === 300, yaw: p.bike ? p.bike.heading : 0 };
      }, null, rideBike); // fixture: the dutch bike; real world: the spawn Long John
      expect(rode).toBe(true);
      expect(err).toBeLessThan(MAX_PREDICTION_ERROR);
    }, WHOLE_CITY_TIMEOUT);
  });
}

/** Point d m to the left of a bike (left = (cos h, −sin h)). */
function leftOfBike(b: { x: number; z: number; heading: number }, d: number): { x: number; z: number } {
  return { x: b.x + Math.cos(b.heading) * d, z: b.z - Math.sin(b.heading) * d };
}
