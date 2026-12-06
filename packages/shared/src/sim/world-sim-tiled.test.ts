import { describe, expect, test } from 'vitest';
import { decodeSnapshot, encodeSnapshot, NEUTRAL_INPUT, type PlayerInput, type Snapshot } from '../net/codec';
import { Interest } from '../net/interest';
import { memorySource } from '../world/source';
import { ChunkDirectory } from '../world/directory';
import type { TileObjects } from '../world/objtile';
import { fixturePlan, fixtureWorld, type FixturePlan, type WorldIds } from './fixture.test-util';
import { ownStateOf, type OwnState } from './replay';
import { headingOf, type CarPose } from './rules';
import { buildSnapshot, snapshotRound } from './snapshot';
import { FASTEST_SPEED, GROUND_MARGIN, VEHICLE_REACH, WorldSim, type TiledWorldSource } from './world-sim';
import { MAX_REPLAY_STEPS, TICK_HZ } from '../net/constants';
import { TUNING } from '../physics/tuning';
import { BIKE_SPECS } from '../physics/biketypes';
import { CAR_SPECS } from '../physics/cartypes';

const N = NEUTRAL_INPUT(0);
const USE: PlayerInput = { ...N, use: true };

/**
 * A strip of flat ground x −200..1600, z −100..100 (chunks −1..7 × −1..0): car 0 at (190, 0) facing +x (10 m before
 * the chunk line x = 200), car 1 at (100, 20), a bike at (50, −20), lamp 0 at (60, 30) and a tree beside it in chunk
 * 0_0; car 2 (facing −x) and lamp 1 at x = 1400 (chunk 7_0).
 */
function strip(): FixturePlan {
  const a = fixturePlan();
  const cols = 1801, rows = 201;
  a.terrain = { x0: -200, z0: -100, cols, rows, datum: 0, heights: new Float32Array(cols * rows) };
  a.boundary = [[-190, -90], [1590, -90], [1590, 90], [-190, 90]];
  a.parked = [
    { x: 190, z: 0, heading: Math.PI / 2, color: 0xff0000 },
    { x: 100, z: 20, heading: 0, color: 0x00ff00 },
    { x: 1400, z: 0, heading: -Math.PI / 2, color: 0x0000ff },
  ];
  a.bikes = [{ x: 50, z: -20, heading: 0, type: 0, color: 0x3366cc }];
  a.lamps = [[60, 30], [1400, 30]];
  a.trees = [[70, 30]];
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

  test('canPlace: the chunks around the spot loaded and terrain under it (what addPlayer needs)', async () => {
    const all = await WorldSim.create(fixtureWorld(strip()), { active: 'all' });
    // (the strip's terrain ends at z = ±100; chunks −1..7 × −1..0 reach z = ±200)
    expect([all.canPlace(0, 0), all.canPlace(1400, 50), all.canPlace(0, 150), all.canPlace(5000, 0)]).toEqual([true, true, false, false]);
    expect(() => all.addPlayer(1, { x: 0, z: 150 })).toThrow();
    const { sim } = await players();
    expect([sim.canPlace(0, 0), sim.canPlace(FAR.x, FAR.z)]).toEqual([true, false]);
    await sim.ensureAround([FAR]);
    expect(sim.canPlace(FAR.x, FAR.z)).toBe(true);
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

  test('ensureAround with a budget builds the want chunks fetched so far; without one only the need chunks', async () => {
    const { sim } = await players();
    await sim.ensureAround([{ x: 20, z: 0 }]);
    sim.addPlayer(1, { x: 20, z: 0 });
    // (20, 0): need 160 reaches the chunks 0_* (inside); want 260 reaches 1_* (180 m away)
    await sim.ensureAround();
    await sim.tiled!.settled();
    await sim.ensureAround();
    expect(sim.tiled!.loaded('0_0')).toBe(true);
    expect(sim.tiled!.loaded('1_0')).toBe(false);
    await sim.ensureAround([], 50);
    expect(sim.tiled!.loaded('1_0')).toBe(true);
  }, 60_000);
});

/** As replay.test: the largest allowed prediction error (m). */
const MAX_PREDICTION_ERROR = 0.02;

/** The own part of a snapshot for player id, through the codec. */
function snapOwn(sim: WorldSim, id: number): Snapshot['own'] {
  return decodeSnapshot(encodeSnapshot(buildSnapshot(sim, id, new Interest(), 0, [], (i) => i)))!.own;
}

/** Point d m to the left of a car (left = (cos h, −sin h)). */
const leftOf = (c: CarPose, d: number) => ({ x: c.x + Math.cos(headingOf(c)) * d, z: c.z - Math.sin(headingOf(c)) * d });

/** The chunks a client drops during a run (wraps its TiledWorld's onChunk). */
function dropsOf(sim: WorldSim): string[] {
  const out: string[] = [], tw = sim.tiled!, inner = tw.onChunk;
  tw.onChunk = (key, added, tile) => {
    if (!added) out.push(key);
    inner(key, added, tile);
  };
  return out;
}

/**
 * As replay.test's prediction runs, on the strip: a server sim (every chunk) and a client prediction sim (active
 * players, ensureAround every 30 ticks, as the browser will) run the same inputs; after every 3rd tick the snapshot goes
 * through the codec and the client reconciles at once. Returns the largest position error and the chunks the client
 * dropped.
 */
async function predict(at: { x: number; z: number }, ticks: number, input: (t: number, s: WorldSim) => PlayerInput) {
  const w = fixtureWorld(strip());
  const server = await WorldSim.create(w, { active: 'all' }), client = await WorldSim.create(w, { active: 'players', streamCity: [at] });
  const dropped = dropsOf(client);
  server.addPlayer(1, at);
  client.addPlayer(1, at);
  let err = 0;
  for (let t = 0; t < ticks; t++) {
    if (t % 30 === 0) await client.ensureAround();
    const i = input(t, client);
    server.step(new Map([[1, i]]));
    client.step(new Map([[1, i]]));
    if (server.tick % 3 !== 0) continue;
    const own = ownStateOf(snapOwn(server, 1));
    const p = client.player(1).pos, q = own.car ?? own.bike ?? own.char;
    err = Math.max(err, Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z));
    client.replay(1, { ...own, ignition: client.player(1).carId !== null ? client.ignition(client.player(1).carId!).save() : undefined, use: i.use, jump: i.jump }, []);
  }
  expect(client.player(1).mode).toBe(server.player(1).mode);
  return { err, dropped, server, client, w };
}

describe('prediction on tiles: a players client that drops chunks against an all server', () => {
  test('walking', async () => {
    // the client loaded the spawn's chunks too: 600 m away, they go at its first ensureAround
    const { err, dropped } = await predict({ x: 600, z: 0 }, 600, () => ({ ...N, forward: 1, run: true, yaw: Math.PI / 2 }));
    expect(dropped.length).toBeGreaterThan(0);
    expect(err).toBeLessThan(MAX_PREDICTION_ERROR);
  }, 60_000);

  test('driving away from the start until the chunks behind are dropped', async () => {
    const { err, dropped, server, w } = await predict(BY_CAR, 1800, (t, s) => {
      if (t === 5) return USE;
      const p = s.player(1);
      return { ...N, forward: t > 100 ? 1 : 0, yaw: p.car ? headingOf(p.car) : 0 };
    });
    expect(server.cars.pose(w.ids.car(0))!.x).toBeGreaterThan(450); // (chunk −1_0 is then more than 400 m behind)
    expect(dropped).toContain('-1_0');
    expect(err).toBeLessThan(MAX_PREDICTION_ERROR);
  }, 120_000);
});

/** The tile entry of car or bike `id` (what Task 8's client will read from its home tile). */
function entry<K extends 'parked' | 'bikes'>(w: ReturnType<typeof fixtureWorld>, kind: K, id: number): TileObjects[K][number] {
  const { key, index } = new ChunkDirectory(w.manifest.chunks).locate(kind === 'parked' ? 'car' : 'bike', id);
  return w.tiles.find((t) => `${t.ix}_${t.iz}` === key)!.objects[kind][index]!;
}

describe('objects a players client never loaded', () => {
  /** Server and client with player 1 at x = 1000 (the client holds chunks 4 and 5, not car 2's home 7_0). */
  async function apart() {
    const w = fixtureWorld(strip());
    const server = await WorldSim.create(w, { active: 'all' });
    const here = { x: 1000, z: -10 };
    const client = await WorldSim.create(w, { active: 'players', streamCity: [here] });
    await client.ensureAround([here]);
    for (const s of [server, client]) s.addPlayer(1, here);
    return { w, server, client, here };
  }

  test('a car driven over from a far chunk: the correction into it waits for the car, then replays and matches; its chunk loading later changes nothing', async () => {
    const { w, server, client } = await apart();
    const car = w.ids.car(2);
    expect(client.cars.has(car)).toBe(false);
    // player 2 (server only) drives car 2 from x = 1400 towards the client and gets out
    server.addPlayer(2, leftOf(server.cars.pose(car)!, 2.5));
    run(server, 10);
    server.step(new Map([[2, USE]]));
    run(server, 360);
    for (let t = 0; t < 3000 && server.cars.pose(car)!.x > 1030; t++) server.step(new Map([[2, { ...N, forward: 1, yaw: -Math.PI / 2 }]]));
    run(server, 300, () => new Map([[2, { ...N, brake: true }]]));
    server.step(new Map([[2, USE]]));
    run(server, 120);
    server.removePlayer(2);
    const parked = server.cars.pose(car)!;
    expect(parked.x).toBeLessThan(1100);
    // player 1 walks up to it (both sims) and presses E: the server puts them in, the client has no such car
    const door = leftOf(parked, 2.5);
    for (const s of [server, client]) { s.removePlayer(1); s.addPlayer(1, door); }
    await client.ensureAround();
    run(server, 10);
    run(client, 10);
    server.step(new Map([[1, USE]]));
    client.step(new Map([[1, USE]]));
    expect(server.player(1).carId).toBe(car);
    expect(client.player(1).mode).toBe('walk');
    const from: OwnState = { ...ownStateOf(snapOwn(server, 1)), use: true };
    expect(() => client.replay(1, from, [])).not.toThrow();
    expect(client.missing()).toEqual({ cars: [car], bikes: [] });
    expect(client.player(1).mode).toBe('walk'); // pending: nothing applied
    // adopted from its tile entry: the next correction applies
    client.cars.adopt(car, entry(w, 'parked', car));
    client.cars.adopt(car, entry(w, 'parked', car)); // (no-op)
    client.replay(1, from, []);
    expect(client.missing()).toEqual({ cars: [], bikes: [] });
    expect(client.player(1).carId).toBe(car);
    let err = 0;
    for (let t = 0; t < 600; t++) {
      const i = t > 360 ? { ...N, forward: 1, yaw: Math.PI / 2 } : N;
      server.step(new Map([[1, i]]));
      client.step(new Map([[1, i]]));
      if (server.tick % 3 !== 0) continue;
      const own = ownStateOf(snapOwn(server, 1)), p = client.player(1).pos;
      err = Math.max(err, Math.hypot(p.x - own.car!.x, p.y - own.car!.y, p.z - own.car!.z));
      client.replay(1, { ...own, ignition: client.ignition(car).save(), use: false, jump: false }, []);
    }
    expect(err).toBeLessThan(MAX_PREDICTION_ERROR);
    // its home chunk loads later: still one car with one body
    const v = client.cars.vehicle(car);
    await client.ensureAround([{ x: 1450, z: 0 }]);
    expect(client.tiled!.loaded('7_0')).toBe(true);
    expect(client.cars.vehicle(car)).toBe(v);
    expect(client.cars.ids().filter((i) => i === car)).toHaveLength(1);
    expect(client.cars.homePose(car)).toEqual(server.cars.homePose(car));
  }, 120_000);

  test('a bike moved over from a far chunk: mounting it on the server waits on the client until it is adopted', async () => {
    const { w, server, client } = await apart();
    const bike = w.ids.bike(0); // home (50, −20), chunk 0_0: far from the client
    expect(client.bikes.has(bike)).toBe(false);
    server.bikes.place(bike, { x: 1003, y: 0, z: -10, heading: 0, fall: 0 });
    for (const s of [server, client]) { s.removePlayer(1); s.addPlayer(1, { x: 1002, z: -10 }); }
    run(server, 30);
    run(client, 30);
    server.step(new Map([[1, USE]]));
    client.step(new Map([[1, USE]]));
    expect(server.player(1).bikeId).toBe(bike);
    const from: OwnState = { ...ownStateOf(snapOwn(server, 1)), use: true };
    expect(() => client.replay(1, from, [])).not.toThrow();
    expect(client.missing()).toEqual({ cars: [], bikes: [bike] });
    client.bikes.adopt(bike, entry(w, 'bikes', bike));
    client.replay(1, from, []);
    expect(client.missing()).toEqual({ cars: [], bikes: [] });
    expect(client.player(1).bikeId).toBe(bike);
    let err = 0;
    for (let t = 0; t < 300; t++) {
      const i = { ...N, forward: 1 };
      server.step(new Map([[1, i]]));
      client.step(new Map([[1, i]]));
      if (server.tick % 3 !== 0) continue;
      const own = ownStateOf(snapOwn(server, 1)), p = client.player(1).pos;
      err = Math.max(err, Math.hypot(p.x - own.bike!.x, p.y - own.bike!.y, p.z - own.bike!.z));
      client.replay(1, { ...own, use: false, jump: false }, []);
    }
    expect(err).toBeLessThan(MAX_PREDICTION_ERROR);
    // its home chunk loads: one bike
    await client.ensureAround([{ x: 50, z: -20 }]);
    expect(client.tiled!.loaded('0_-1')).toBe(true);
    expect(client.bikes.ids().filter((i) => i === bike)).toHaveLength(1);
    expect(client.bikes.riderOf(bike)).toBe(1);
  }, 120_000);

  test('a correction far into unloaded ground, with an E press among the inputs, waits for ensureAround, then replays', async () => {
    const w = fixtureWorld(strip());
    const server = await WorldSim.create(w, { active: 'all' }), client = await WorldSim.create(w, { active: 'players' });
    const car = w.ids.car(2);
    client.addPlayer(1, { x: 0, z: -10 });
    // on the server, player 1 sits in car 2 at x = 1400, 1.4 km from what the client has loaded
    server.addPlayer(1, leftOf(server.cars.pose(car)!, 2.5));
    run(server, 10);
    server.step(new Map([[1, USE]]));
    run(server, 400);
    const from = ownStateOf(snapOwn(server, 1));
    expect(from.carId).toBe(car);
    client.cars.adopt(car, entry(w, 'parked', car));
    const inputs = [N, N, USE, N, N];
    expect(() => client.replay(1, from, inputs)).not.toThrow();
    expect(client.groundReady()).toBe(false);
    expect(client.player(1).carId).toBe(car); // the state is set, the steps wait
    await client.ensureAround();
    expect(client.groundReady()).toBe(true);
    client.replay(1, from, inputs);
    expect(client.player(1).mode).toBe('walk'); // got out with the E press
  }, 60_000);

  test('a correction inside loaded ground whose need ring is still loading replays its inputs (no jump back)', async () => {
    const w = fixtureWorld(strip());
    const server = await WorldSim.create(w, { active: 'all' }), client = await WorldSim.create(w, { active: 'players' });
    // at x = 120 the need distance reaches chunk 1_* (80 m), which the client has not loaded; GROUND_MARGIN does not
    const at = { x: 120, z: 0 };
    expect(GROUND_MARGIN).toBeLessThan(80);
    server.addPlayer(1, at);
    client.addPlayer(1, { x: 0, z: 0 });
    run(server, 30);
    const from = ownStateOf(snapOwn(server, 1));
    const run20: PlayerInput[] = Array.from({ length: 20 }, () => ({ ...N, forward: 1, yaw: Math.PI / 2 }));
    client.replay(1, from, run20);
    expect(client.groundReady()).toBe(false);
    expect(client.groundReady(GROUND_MARGIN)).toBe(true);
    // the 20 inputs were replayed: about 20 ticks of walking along +x
    expect(client.player(1).pos.x - from.char.x).toBeGreaterThan(0.5);
  }, 60_000);
});

describe('GROUND_MARGIN covers the longest replay', () => {
  test('at least MAX_REPLAY_STEPS ticks at the fastest speed of any vehicle, plus the largest one\'s reach and a collision triangle\'s reach out of its chunk', () => {
    const speeds = [
      TUNING.heli.maxSpeed, TUNING.vehicle.maxForwardKmh / 3.6, TUNING.character.runSpeed, ...Object.values(BIKE_SPECS).map((b) => b.sprintKmh / 3.6),
    ];
    const reach = Math.max(...Object.values(CAR_SPECS).map((c) => Math.max(Math.hypot(c.length / 2, c.width / 2), c.fly ? Math.abs(c.fly.tail.z) + c.fly.tail.halfZ : 0)));
    expect(GROUND_MARGIN).toBeGreaterThanOrEqual(Math.ceil((Math.max(...speeds) * MAX_REPLAY_STEPS) / TICK_HZ + reach + (2 * TUNING.world.maxTriangleEdge) / 3));
    expect(FASTEST_SPEED).toBe(Math.max(...speeds));
  });

  /** On the server, player 1 sits in car 1, put at (x, 0) facing +x and shoved to the fastest speed; its own state. */
  async function fastCar(x: number) {
    const w = fixtureWorld(strip());
    const server = await WorldSim.create(w, { active: 'all' }), client = await WorldSim.create(w, { active: 'players' });
    const car = w.ids.car(1);
    server.addPlayer(1, leftOf(server.cars.pose(car)!, 2.5));
    run(server, 10);
    server.step(new Map([[1, USE]]));
    run(server, 400);
    expect(server.player(1).carId).toBe(car);
    const b = server.cars.vehicle(car)!.chassis, y = b.translation().y;
    b.setTranslation({ x, y, z: 0 }, true);
    b.setRotation({ x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 }, true); // heading +x
    b.setLinvel({ x: FASTEST_SPEED, y: 0, z: 0 }, true);
    server.step(new Map([[1, { ...N, forward: 1 }]]));
    client.addPlayer(1, { x: 0, z: 0 }); // the client has the chunks 0_* and −1_* (ground to x = 200)
    return { client, from: ownStateOf(snapOwn(server, 1)), w };
  }

  test('a full replay window at top speed towards unloaded ground: replayed on loaded ground only, or held; never throws', async () => {
    const inputs: PlayerInput[] = [...Array.from({ length: MAX_REPLAY_STEPS - 1 }, () => ({ ...N, forward: 1 })), USE];
    const seen: boolean[] = [];
    for (const x of [60, 100, 160, 190]) {
      const { client, from } = await fastCar(x);
      seen.push(client.tiled!.ready([from.car!], GROUND_MARGIN));
      const off: number[] = [];
      const ready = client.tiled!.ready([from.car!], GROUND_MARGIN);
      expect(() => client.replay(1, from, inputs, () => {
        const p = client.player(1).pos;
        if (!client.tiled!.loadedAt(p.x + VEHICLE_REACH, p.z)) off.push(p.x);
      })).not.toThrow();
      expect(off, `from x = ${x}`).toEqual([]);
      const p = client.player(1).pos;
      if (ready) expect(p.x, `from x = ${x}: replayed`).not.toBeCloseTo(from.car!.x, 0);
      else expect(p.x, `from x = ${x}: held`).toBeCloseTo(from.car!.x, 1);
    }
    expect(seen).toEqual([true, true, false, false]); // (both branches ran)
  }, 120_000);
});

