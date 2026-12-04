import { describe, expect, test } from 'vitest';
import { NEUTRAL_INPUT, type PlayerInput } from '../net/codec';
import { RESET_AFTER_S, TICK_HZ } from '../net/constants';
import { TUNING } from '../physics/tuning';
import { memorySource, type TileSource } from '../world/source';
import type { SimTile } from '../world/simtile';
import { fixtureWorld } from './fixture.test-util';
import { longStrip } from './strip.test-util';
import { WorldSim, type TiledWorldSource } from './world-sim';

// The server's way of loading (Pace): created without a tile, every tick an update with the players as urgent points,
// joins and teleports waiting in readyAround. The room does the same (apps/server/src/room.ts).

const N = NEUTRAL_INPUT(0);
const USE: PlayerInput = { ...N, use: true };
/** The per-tick loading budget the server uses (room.ts LOAD_BUDGET_MS). */
const BUDGET = 3;

/**
 * The tiles as from a disk: load answers `delay` ticks later (see Disk.tick), loadNow at once; both counted. A key in
 * `hold` does not answer until released.
 */
class Disk implements TileSource {
  reads: string[] = [];
  readsNow: string[] = [];
  readonly hold = new Set<string>();
  /** Keys whose reads (load or loadNow) fail this many more times (Infinity: never load). */
  readonly failing = new Map<string, number>();
  private queue: { key: string; due: number; done: (t: SimTile) => void }[] = [];
  private ticks = 0;
  private readonly byKey: Map<string, SimTile>;
  constructor(tiles: SimTile[], private readonly delay = 6) {
    this.byKey = new Map(tiles.map((t) => [`${t.ix}_${t.iz}`, t]));
  }
  load(key: string): Promise<SimTile> {
    this.reads.push(key);
    if (this.fails(key)) return Promise.reject(new Error(`EIO ${key}`));
    return new Promise((done) => this.queue.push({ key, due: this.ticks + this.delay, done }));
  }
  loadNow(key: string): SimTile {
    this.readsNow.push(key);
    if (this.fails(key)) throw new Error(`EIO ${key}`);
    return this.byKey.get(key)!;
  }
  private fails(key: string): boolean {
    const n = this.failing.get(key) ?? 0;
    if (n <= 0) return false;
    this.failing.set(key, n - 1);
    return true;
  }
  /** One tick passed: answers what is due and not held. */
  tick(): void {
    this.ticks++;
    this.queue = this.queue.filter((q) => {
      if (q.due > this.ticks || this.hold.has(q.key)) return true;
      q.done(this.byKey.get(q.key)!);
      return false;
    });
  }
}

type Server = { sim: WorldSim; disk: Disk; w: TiledWorldSource & { tiles: SimTile[]; ids: { car(i: number): number; bike(i: number): number; lamp(i: number): number } } };

async function server(delay = 6, plan = longStrip()): Promise<Server> {
  const w = fixtureWorld(plan);
  const disk = new Disk(w.tiles, delay);
  const sim = await WorldSim.create({ manifest: w.manifest, source: disk }, { active: 'players', startEmpty: true });
  return { sim, disk, w };
}

/** One server tick: the disk answers, the paced update (the players urgent, `pending` waiting), the step; loading ms (CPU). */
async function tick(s: Server, inputs: Map<number, PlayerInput> = new Map(), pending: { x: number; z: number }[] = []): Promise<number> {
  s.disk.tick();
  await new Promise((r) => setImmediate(r)); // (the read's continuation: between ticks, as on the server)
  // (thread CPU time: a test file sharing the machine with others is preempted, which wall time would count)
  const t0 = process.threadCpuUsage();
  s.sim.updateAround(pending, BUDGET, true);
  const d = process.threadCpuUsage(t0), ms = (d.user + d.system) / 1000;
  s.sim.step(inputs);
  return ms;
}

/** A player joins at `at` as the room does: ticks run (for `others`' inputs) until the ground there is ready, then addPlayer. */
async function join(s: Server, id: number, at?: { x: number; z: number }, others: () => Map<number, PlayerInput> = () => new Map()): Promise<number> {
  const where = at ?? s.sim.spawn;
  let ready = false, ticks = 0;
  void s.sim.readyAround([where]).then(() => (ready = true));
  while (!ready) {
    expect(s.sim.hasPlayer(id)).toBe(false);
    await tick(s, others(), [where]);
    ticks++;
    if (ticks > 600) throw new Error('join: the ground never came');
  }
  s.sim.addPlayer(id, at);
  return ticks;
}

const colliders = (sim: WorldSim): number => {
  let n = 0;
  sim.pw.world.forEachCollider(() => n++);
  return n;
};

describe('WorldSim as the server loads it (paced, active players)', () => {
  test('created without a tile: nothing read, nothing loaded, and with nobody there nothing is asked for', async () => {
    const s = await server();
    const base = colliders(s.sim);
    expect(s.sim.tiled.keys()).toEqual([]);
    for (let i = 0; i < 30; i++) await tick(s);
    expect([s.disk.reads, s.disk.readsNow, s.sim.tiled.keys()]).toEqual([[], [], []]);
    expect(colliders(s.sim)).toBe(base);
  });

  test('a join waits for its need ring while the others keep stepping; the figure exists only once it is there', async () => {
    const s = await server();
    await join(s, 1);
    const far = { x: 1200, z: 0 };
    for (const k of ['5_0', '6_0', '7_0']) s.disk.hold.add(k);
    let ready = false;
    void s.sim.readyAround([far]).then(() => (ready = true));
    const t0 = s.sim.tick;
    for (let i = 0; i < 60; i++) await tick(s, new Map([[1, { ...N, forward: 1 }]]), [far]);
    expect(ready).toBe(false);
    expect(s.sim.tick - t0).toBe(60); // (player 1 walked on meanwhile)
    expect(s.sim.player(1).pos.z).toBeGreaterThan(1);
    s.disk.hold.clear();
    const ticks = await join(s, 2, far, () => new Map([[1, N]]));
    expect(ticks).toBeGreaterThan(0);
    expect(s.sim.tiled.ready([far])).toBe(true);
    for (let i = 0; i < 30; i++) await tick(s);
    expect(s.sim.player(2).char.grounded).toBe(true);
    // the players' rings came through the waiting and the want ring, never inside a tick
    expect(s.sim.tiled.stats).toEqual({ syncReads: 0, needBuilds: 0 });
  });

  test('two players 1 km apart hold only their rings; when one leaves its chunks go, displaced objects there keep pose and state, and a later player finds them', async () => {
    const s = await server();
    const { sim, w } = s;
    await join(s, 1);
    for (let i = 0; i < 120; i++) await tick(s); // the want ring around the spawn
    const alone = { chunks: sim.tiled.keys().sort(), colliders: colliders(sim), cars: [...sim.cars.ids()], bikes: [...sim.bikes.ids()] };
    const car = w.ids.car(2), lamp = w.ids.lamp(1);
    await join(s, 2, { x: 1400, z: 2.5 });
    // only the two rings: nothing between them (x 400..1000) is loaded
    for (const k of sim.tiled.keys()) {
      const ix = Number(k.split('_')[0]);
      expect(ix <= 2 || ix >= 4, k).toBe(true);
    }
    expect(sim.tiled.loaded('3_0')).toBe(false);
    // player 2 drives car 2 a little and leaves it there
    await tick(s, new Map([[2, USE]]));
    expect(sim.player(2).carId).toBe(car);
    for (let i = 0; i < 400; i++) await tick(s);
    for (let i = 0; i < 90; i++) await tick(s, new Map([[2, { ...N, forward: 1 }]]));
    for (let i = 0; i < 240; i++) await tick(s, new Map([[2, { ...N, brake: true }]]));
    await tick(s, new Map([[2, USE]]));
    expect(sim.player(2).mode).toBe('walk');
    for (let i = 0; i < 120; i++) await tick(s);
    const left = { ...sim.cars.pose(car)! };
    expect(sim.cars.isMoved(car)).toBe(true);
    expect(left.x).toBeLessThan(1398);
    sim.removePlayer(2);
    // paced drops: within a second the far chunks are gone, everything else as when player 1 was alone
    for (let i = 0; i < 60; i++) await tick(s);
    expect(sim.tiled.keys().sort()).toEqual(alone.chunks);
    expect(colliders(sim)).toBe(alone.colliders);
    expect([...sim.cars.ids()]).toEqual([...alone.cars, car].sort((a, b) => a - b));
    expect([...sim.bikes.ids()]).toEqual(alone.bikes);
    expect(sim.cars.vehicle(car)).toBeNull();
    expect(sim.cars.pose(car)).toEqual(left);
    expect([sim.props.lampPose(lamp), sim.lampState(lamp)]).toEqual([undefined, 'standing']);
    expect(sim.displaced().cars).toContain(car);
    // a later player there finds the car where it was left
    const ticks = await join(s, 3, { x: left.x, z: left.z - 6 });
    expect(ticks).toBeGreaterThan(0);
    for (let i = 0; i < 31; i++) await tick(s);
    const v = sim.cars.vehicle(car);
    expect(v).not.toBeNull();
    expect(Math.hypot(v!.pose().x - left.x, v!.pose().z - left.z)).toBeLessThan(0.05);
    expect(sim.cars.isMoved(car)).toBe(true);
  }, 60_000);

  test('a displaced car in a chunk nobody has loaded goes home after RESET_AFTER_S without loading the chunk (its tile has it at home)', async () => {
    const s = await server();
    const { sim, w } = s;
    const car = w.ids.car(2);
    await join(s, 1);
    await join(s, 2, { x: 1400, z: 2.5 });
    await tick(s, new Map([[2, USE]]));
    expect(sim.player(2).carId).toBe(car);
    for (let i = 0; i < 400; i++) await tick(s);
    for (let i = 0; i < 90; i++) await tick(s, new Map([[2, { ...N, forward: 1 }]]));
    for (let i = 0; i < 240; i++) await tick(s, new Map([[2, { ...N, brake: true }]]));
    await tick(s, new Map([[2, USE]]));
    for (let i = 0; i < 120; i++) await tick(s);
    sim.removePlayer(2);
    for (let i = 0; i < 60; i++) await tick(s);
    expect(sim.tiled.loaded('7_0') || sim.tiled.loaded('6_0')).toBe(false);
    expect(sim.cars.isMoved(car)).toBe(true);
    const reads = s.disk.reads.length;
    // not yet: the timer runs from when it was left
    sim.advanceIdleTicks(RESET_AFTER_S * TICK_HZ - 300 * TICK_HZ);
    for (let i = 0; i < 120; i++) await tick(s);
    expect(sim.cars.has(car)).toBe(true);
    sim.advanceIdleTicks(300 * TICK_HZ);
    for (let i = 0; i < 120; i++) await tick(s);
    expect(sim.cars.has(car)).toBe(false); // forgotten
    expect(sim.displaced().cars).not.toContain(car);
    expect(s.disk.reads.length).toBe(reads); // (no tile read for it)
    // whoever comes there later finds it at home
    await join(s, 3, { x: 1380, z: 6 });
    expect(sim.cars.pose(car)).toEqual(sim.cars.homePose(car));
  }, 60_000);

  test('reset timers: a car displaced across an unload and a reload of its chunk keeps its timer; one that went home and is displaced anew starts fresh', async () => {
    const s = await server();
    const { sim, w } = s;
    const car = w.ids.car(2), by = { x: 1380, z: 10 };
    await join(s, 1);
    const visit = async (act: () => void = () => {}) => {
      await join(s, 2, by);
      act();
      for (let i = 0; i < 30; i++) await tick(s);
      sim.removePlayer(2);
      for (let i = 0; i < 120; i++) await tick(s); // (7_0 dropped)
      expect(sim.tiled.loaded('7_0')).toBe(false);
    };
    const moved = () => { const c = sim.cars.pose(car) ?? sim.cars.homePose(car)!; sim.cars.place(car, { ...c, x: c.x - 3 }); };
    const wait = async (s0: number) => { sim.advanceIdleTicks(s0 * TICK_HZ); for (let i = 0; i < 2 * TICK_HZ; i++) await tick(s); };
    await visit(moved); // t = 0: displaced
    await wait(300);
    await visit(); // t ≈ 300 s: its chunk loaded and dropped again, the car still displaced
    expect(sim.cars.isMoved(car)).toBe(true);
    await wait(250); // t ≈ 550 s: not yet
    expect(sim.cars.has(car)).toBe(true);
    await wait(60); // t ≈ 610 s: 600 s after it was displaced, not after the reload
    expect(sim.cars.has(car)).toBe(false);
    // home now; displaced anew: a fresh 600 s
    await visit(moved);
    await wait(500);
    expect(sim.cars.has(car)).toBe(true);
    await wait(110);
    expect(sim.cars.has(car)).toBe(false);
  }, 60_000);

  test('resting bodies near one player (a parked car, a moved bike, a lying lamp) stay asleep while chunks 1 km away are built and removed, paced (server) and whole (client)', async () => {
    const s = await server();
    const { sim, w } = s;
    const car = w.ids.car(1), bike = w.ids.bike(0), lamp = w.ids.lamp(0);
    const near = { x: 70, z: 10 };
    await join(s, 1, near);
    // a moved bike and a lamp knocked over (lying: it gets a sleeping body when its chunk loads again)
    const b = sim.bikes.pose(bike)!, l = sim.props.lampPose(lamp)!;
    sim.bikes.place(bike, { ...b, x: b.x + 1 });
    sim.props.follow(lamp, { ...l, qx: Math.SQRT1_2, qy: 0, qz: 0, qw: Math.SQRT1_2 });
    sim.removePlayer(1);
    await join(s, 1, { x: 1300, z: 0 });
    for (let i = 0; i < 120; i++) await tick(s); // (0_0 dropped: the lamp lies without a body)
    expect(sim.tiled.loaded('0_0')).toBe(false);
    sim.removePlayer(1);
    await join(s, 1, near);
    for (let i = 0; i < 600; i++) await tick(s); // (everything settles and sleeps; the far chunks go)
    const asleep = () => ({
      car: sim.cars.vehicle(car)?.chassis.isSleeping(), bike: sim.bikes.body(bike)?.isSleeping(), lamp: sim.lampState(lamp),
      cars: sim.cars.awake(), bikes: sim.bikes.awake(),
    });
    const quiet = { car: true, bike: true, lamp: 'lying', cars: [], bikes: [] };
    expect(asleep()).toEqual(quiet);
    // server: a second player 1.2 km away comes (paced builds), plays, goes (paced drops)
    await join(s, 2, { x: 1300, z: 0 }, () => { expect(asleep()).toEqual(quiet); return new Map(); });
    for (let i = 0; i < 300; i++) {
      await tick(s, new Map([[2, { ...N, forward: 1, run: true, yaw: -Math.PI / 2 }]]));
      expect(asleep(), `tick ${i}`).toEqual(quiet);
    }
    sim.removePlayer(2);
    for (let i = 0; i < 120; i++) {
      await tick(s);
      expect(asleep(), `after leaving, tick ${i}`).toEqual(quiet);
    }
    expect(sim.tiled.loaded('6_0')).toBe(false);
    // server, urgent: a far point's need ring read and built inside one call, then dropped again
    const p1 = sim.player(1).pos, far = { x: 1300, z: 0 };
    sim.tiled.update([p1, far], 0, { urgent: [p1, far] });
    expect(sim.tiled.ready([far])).toBe(true);
    sim.step(new Map());
    expect(asleep()).toEqual(quiet);
    for (let i = 0; i < 30; i++) {
      sim.tiled.update([p1], 3, { urgent: [p1] });
      sim.step(new Map());
      expect(asleep(), `urgent drop, tick ${i}`).toEqual(quiet);
    }
    expect(sim.tiled.loaded('6_0')).toBe(false);
    // client: whole chunks added and removed (TiledWorld.addChunk / removeChunk) far away
    for (const k of ['7_0', '7_-1']) sim.tiled.addChunk(w.tiles.find((t) => `${t.ix}_${t.iz}` === k)!);
    sim.step(new Map());
    expect(asleep()).toEqual(quiet);
    for (const k of ['7_0', '7_-1']) sim.tiled.removeChunk(k);
    sim.step(new Map());
    expect(asleep()).toEqual(quiet);
  }, 120_000);

  test('a helicopter at 38 m/s for 60 s never flies over ground that is not loaded, and its need ring is never loaded inside a tick', async () => {
    const s = await server(30); // a slow disk: half a second per tile
    const { sim, w } = s;
    const heli = w.ids.car(0);
    await join(s, 1, { x: 20, z: 57 }); // (its left: −z)
    await tick(s, new Map([[1, USE]]));
    expect(sim.player(1).carId).toBe(heli);
    // rotor up, then lift off and full speed east
    for (let i = 0; i < 400; i++) await tick(s);
    const stats = { ...sim.tiled.stats };
    let worst = 0, top = 0;
    const x0 = sim.player(1).pos.x;
    for (let t = 0; t < 60 * TICK_HZ; t++) {
      const ms = await tick(s, new Map([[1, { ...N, forward: 1, brake: t < 3 * TICK_HZ }]]));
      worst = Math.max(worst, ms);
      const p = sim.player(1).pos, v = sim.player(1).vel;
      top = Math.max(top, Math.hypot(v.x, v.z));
      // server-side, every tick: the ground under it and its need ring are there
      expect(sim.tiled.fields.covers(p.x, p.z), `tick ${t} at x ${p.x.toFixed(0)}`).toBe(true);
      expect(sim.tiled.ready([p]), `tick ${t} at x ${p.x.toFixed(0)}`).toBe(true);
    }
    expect(top).toBeGreaterThan(TUNING.heli.maxSpeed - 1);
    expect(sim.player(1).pos.x - x0).toBeGreaterThan(2000);
    expect(sim.tiled.stats).toEqual(stats); // nothing needed had to be read or built inside a tick
    expect(stats).toEqual({ syncReads: 0, needBuilds: 0 });
    expect(s.disk.readsNow).toEqual([]);
    expect(worst).toBeLessThan(2 * BUDGET);
    // behind it the chunks went: x0 is more than 400 m back
    expect(sim.tiled.loaded('0_0')).toBe(false);
  }, 120_000);

  test('parked bikes and cars get bodies by 3-D distance: a helicopter 120 m up makes none below it; landing, it has them well before it touches', async () => {
    const plan = longStrip();
    // bikes 20 m south of the flight line z = 60, cars 30 … 100 m north of it would be off the strip: cars at z = 0 … −80
    for (let x = 300; x <= 1500; x += 100) plan.bikes.push({ x, z: 40, heading: Math.PI / 2, type: 0, color: 0x3366cc });
    for (let x = 300; x <= 1500; x += 100) plan.parked.push({ x: x + 50, z: -80 + ((x / 100) % 4) * 25, heading: Math.PI / 2, color: 0xffffff });
    const s = await server(6, plan);
    const { sim, w } = s;
    await join(s, 1, { x: 20, z: 57 });
    await tick(s, new Map([[1, USE]]));
    const heli = w.ids.car(0);
    expect(sim.player(1).carId).toBe(heli);
    for (let i = 0; i < 400; i++) await tick(s);
    const ground = sim.player(1).pos.y;
    // straight up to 120 m, then east at full speed, holding the height
    let bikeBodies = 0, carBodies = 0, dbg = '';
    const carsNear = new Set<number>();
    const carIds = Array.from({ length: 13 }, (_, k) => w.ids.car(3 + k));
    for (let t = 0; t < 70 * TICK_HZ && sim.player(1).pos.x < 1550; t++) {
      const h = sim.player(1).pos.y - ground;
      await tick(s, new Map([[1, { ...N, brake: h < 120, run: h > 125, forward: h > 110 ? 1 : 0 }]]));
      const p = sim.player(1).pos;
      if (p.y - ground > 60 && p.x > 250) {
        bikeBodies += sim.bikes.activeIds().length;
        if (sim.bikes.activeIds().length && !dbg) dbg = `t ${t} heli ${JSON.stringify(p)} bikes ${sim.bikes.activeIds().map((i) => JSON.stringify(sim.bikes.pose(i)))}`;
        for (const i of carIds) {
          const c = sim.cars.pose(i);
          if (!c) continue; // (its chunk not loaded)
          const d3 = Math.hypot(c.x - p.x, c.y - p.y, c.z - p.z);
          // beyond the far radius in 3-D: none (plus the 19 m it flies between two proximity updates, every 0.5 s)
          if (sim.cars.vehicle(i) && d3 > 200 + 20) carBodies++;
          if (sim.cars.vehicle(i) && d3 <= 150) carsNear.add(i);
        }
      }
    }
    expect(sim.player(1).pos.x).toBeGreaterThan(1500);
    expect(sim.player(1).pos.y - ground).toBeGreaterThan(110);
    expect(bikeBodies, dbg).toBe(0);
    expect(carBodies).toBe(0);
    expect(carsNear.size).toBeGreaterThan(0); // (within the 3-D radius they still get theirs)
    // it comes down beside the last bike (1500, 40): the bikes there get bodies while it is still high
    let heightAtBody = -1;
    for (let t = 0; t < 60 * TICK_HZ && sim.player(1).pos.y - ground > 3; t++) {
      const p = sim.player(1).pos, h = p.y - ground;
      const back = p.x > 1505 ? -1 : 0;
      await tick(s, new Map([[1, { ...N, run: true, forward: back }]]));
      const bike = w.ids.bike(1 + 12); // (the bike at x = 1500)
      if (heightAtBody < 0 && sim.bikes.body(bike)) heightAtBody = h;
    }
    expect(heightAtBody).toBeGreaterThan(15);
    expect(sim.player(1).pos.y - ground).toBeLessThan(5);
  }, 120_000);

  test('a tile that fails 6 times (the want ring met the first ones): the player whose ring needs it is held (no step, no fall, inputs ignored) while the other plays on; retried on the backoff, released the tick it is there', async () => {
    const s = await server();
    const { sim } = s;
    sim.tiled.now = () => (sim.tick * 1000) / TICK_HZ; // (the backoff in simulated time)
    for (const k of ['2_0', '2_-1']) s.disk.failing.set(k, 6); // (at 0, 1, 4, 14, 24, 34 s; loads at 44 s)
    await join(s, 1);
    await join(s, 2, { x: 150, z: 0 });
    const east = { ...N, forward: 1, run: true, yaw: Math.PI / 2 };
    const failed: string[] = [];
    sim.tiled.onFail = (k) => failed.push(k);
    let heldAt: { x: number; y: number; z: number } | null = null, heldTicks = 0, released = -1;
    const p1 = sim.player(1).pos;
    for (let t = 0; t < 60 * TICK_HZ && released < 0; t++) {
      await tick(s, new Map([[1, { ...N, forward: 1 }], [2, { ...east, use: t % 30 === 0, jump: t % 45 === 0 }]]));
      const p = sim.player(2).pos;
      if (sim.isHeld(2)) {
        heldAt ??= p;
        heldTicks++;
        expect(Math.hypot(p.x - heldAt.x, p.y - heldAt.y, p.z - heldAt.z), `tick ${t}`).toBeLessThan(1e-6);
        expect(sim.player(2).mode).toBe('walk');
        expect(sim.tiled.failing()).toBeGreaterThan(0);
      } else if (heldAt) released = t;
      expect(sim.tiled.fields.covers(p.x, p.z)).toBe(true);
    }
    expect(heldAt).not.toBeNull();
    expect(heldAt!.x).toBeGreaterThan(325); // (GROUND_MARGIN = 70 m short of the missing chunk at x = 400)
    expect(released).toBeGreaterThan(0);
    expect(sim.tiled.loaded('2_0') && sim.tiled.loaded('2_-1')).toBe(true);
    expect(sim.tiled.failing()).toBe(0);
    // the backoff (1, 3, 10, 10 … s), not a read per tick: 6 failures and the read that worked
    expect(heldTicks / TICK_HZ).toBeGreaterThan(10);
    expect(s.disk.readsNow.filter((k) => k === '2_0').length + s.disk.reads.filter((k) => k === '2_0').length).toBe(7);
    expect(failed.sort()).toEqual(['2_-1', '2_0']); // (once per failure period)
    // player 1 played on meanwhile
    expect(Math.hypot(sim.player(1).pos.x - p1.x, sim.player(1).pos.z - p1.z)).toBeGreaterThan(20);
    // and player 2 walks on
    const x = sim.player(2).pos.x;
    for (let t = 0; t < 60; t++) await tick(s, new Map([[2, east]]));
    expect(sim.player(2).pos.x).toBeGreaterThan(x + 2);
  }, 120_000);

  test('held: a rider\'s bike stays where it is (kinematic, moved only by its rider\'s input), and a knocked-down figure lies still', async () => {
    const s = await server();
    const { sim, w } = s;
    await join(s, 1, { x: 50, z: -18.5 }); // (beside the bike at (50, −20))
    await join(s, 2, { x: 0, z: 30 });
    await tick(s, new Map([[1, USE]]));
    expect(sim.player(1).mode).toBe('ride');
    for (let i = 0; i < 60; i++) await tick(s, new Map([[1, { ...N, forward: 1 }]]));
    // a car-like knock for player 2, then both held (as WorldSim.holdUnready holds a player)
    (sim as unknown as { list: Map<number, { char: { knock(v: { x: number; y: number; z: number }, ticks: number): void } }> }).list.get(2)!.char.knock({ x: 4, y: 2, z: 0 }, 300);
    await tick(s);
    const held = (sim as unknown as { held: Set<number> }).held;
    held.add(1);
    held.add(2);
    const b0 = sim.player(1).pos, f0 = sim.player(2).pos;
    expect(sim.player(2).mode).toBe('down');
    for (let i = 0; i < 120; i++) {
      sim.updateAround([], 3, false); // (no paced update: it would release them, nothing is missing)
      sim.step(new Map([[1, { ...N, forward: 1 }], [2, { ...N, forward: 1 }]]));
    }
    const b1 = sim.player(1).pos, f1 = sim.player(2).pos;
    expect(Math.hypot(b1.x - b0.x, b1.y - b0.y, b1.z - b0.z)).toBeLessThan(1e-6);
    expect(Math.hypot(f1.x - f0.x, f1.y - f0.y, f1.z - f0.z)).toBeLessThan(1e-6);
    expect([sim.player(1).mode, sim.player(2).mode]).toEqual(['ride', 'down']);
    void w;
  }, 60_000);

  test('a chunk that never loads: a player with it in the need ring but beyond GROUND_MARGIN plays on; held only within 70 m', async () => {
    const s = await server();
    const { sim } = s;
    sim.tiled.now = () => (sim.tick * 1000) / TICK_HZ;
    for (const k of ['2_0', '2_-1']) s.disk.failing.set(k, Infinity); // (x 400 … 600)
    await join(s, 1, { x: 230, z: 0 }); // (2_* 170 m away: not needed yet)
    let firstHeld = -1, xs: number[] = [];
    for (let t = 0; t < 40 * TICK_HZ && firstHeld < 0; t++) {
      await tick(s, new Map([[1, { ...N, forward: 1, run: true, yaw: Math.PI / 2 }]]));
      const x = sim.player(1).pos.x;
      xs.push(x);
      if (sim.isHeld(1)) firstHeld = x;
    }
    expect(sim.tiled.failing()).toBe(2);
    expect(xs.some((x) => x > 260 && x < 320)).toBe(true); // (walked on with the broken chunks in its need ring)
    expect(firstHeld).toBeGreaterThan(325);
    expect(firstHeld).toBeLessThan(335);
  }, 120_000);

  test('a tile that never loads: the player stays held and safe; a driver\'s car is held too and runs on afterwards', async () => {
    const s = await server();
    const { sim, w } = s;
    sim.tiled.now = () => (sim.tick * 1000) / TICK_HZ;
    s.disk.failing.set('5_0', Infinity); // (x 1000 … 1200: needed once the car is west of x = 1360)
    await join(s, 1, { x: 1400, z: 2.5 }); // (beside car 2, which faces −x)
    await tick(s, new Map([[1, USE]]));
    expect(sim.player(1).carId).toBe(w.ids.car(2));
    for (let i = 0; i < 400; i++) await tick(s); // (engine)
    let heldAt: { x: number; y: number; z: number } | null = null;
    for (let t = 0; t < 40 * TICK_HZ; t++) {
      await tick(s, new Map([[1, { ...N, forward: 1 }]]));
      const p = sim.player(1).pos;
      if (sim.isHeld(1)) {
        heldAt ??= p;
        expect(Math.hypot(p.x - heldAt.x, p.y - heldAt.y, p.z - heldAt.z), `tick ${t}`).toBeLessThan(1e-3);
      } else expect(heldAt, `released at tick ${t}`).toBeNull();
    }
    expect(heldAt).not.toBeNull();
    expect(sim.tiled.failing()).toBe(1);
    expect(sim.player(1).mode).toBe('drive');
    // the ground comes: the car drives on
    s.disk.failing.delete('5_0');
    for (let t = 0; t < 20 * TICK_HZ && sim.isHeld(1); t++) await tick(s, new Map([[1, { ...N, forward: 1 }]]));
    expect(sim.isHeld(1)).toBe(false);
    const x = sim.player(1).pos.x;
    for (let t = 0; t < 120; t++) await tick(s, new Map([[1, { ...N, forward: 1 }]]));
    expect(Math.abs(sim.player(1).pos.x - x) + Math.abs(sim.player(1).pos.z - heldAt!.z)).toBeGreaterThan(1);
  }, 120_000);

  test('a player whose need ring is not there (no want ring ahead: a disk that never answers) gets it inside the tick, read at once', async () => {
    const s = await server();
    await join(s, 1);
    for (const k of ['2_0', '2_-1']) s.disk.hold.add(k);
    // put the figure 300 m on: far beyond the want ring, as a teleport without waiting would
    const p = { x: 330, z: 0 };
    s.sim.removePlayer(1);
    // (a test shortcut: the ground at p is there only as the tick builds it; addPlayer needs it, so the room never does this)
    s.sim.updateAround([p], BUDGET, true);
    expect(s.sim.tiled.stats.needBuilds).toBe(0);
    s.sim.tiled.update([p], 0, { urgent: [p] });
    expect(s.sim.tiled.ready([p])).toBe(true);
    expect(s.disk.readsNow.sort()).toEqual(['2_-1', '2_0']); // (1_* came with the want ring around the spawn)
    expect(s.sim.tiled.stats.syncReads).toBe(2);
    expect(memorySource([]).loadNow).toBeUndefined();
  });
});
