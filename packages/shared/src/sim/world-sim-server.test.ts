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

type Server = { sim: WorldSim; disk: Disk; w: TiledWorldSource & { ids: { car(i: number): number; bike(i: number): number; lamp(i: number): number } } };

async function server(delay = 6, plan = longStrip(), edit: (tiles: SimTile[]) => void = () => {}): Promise<Server> {
  const w = fixtureWorld(plan);
  edit(w.tiles);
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

  test('parked bikes and cars a helicopter passes (bodies made for it) do not become displaced, though their surface lies above their tile height', async () => {
    const plan = longStrip();
    // along the flight line z ≈ 60: bikes 20 m south of it, cars 30 m north, x 200 … 1600
    for (let x = 200; x <= 1600; x += 100) {
      plan.bikes.push({ x, z: 40, heading: Math.PI / 2, type: 0, color: 0x3366cc });
      plan.parked.push({ x: x + 50, z: 90 - 3, heading: Math.PI / 2, color: 0xffffff });
    }
    // as in the real tiles: a bike's tile height can lie a few cm under the surface its body comes to rest on
    const s = await server(30, plan, (tiles) => { for (const t of tiles) for (const b of t.objects.bikes) b.y -= 0.08; });
    const { sim, w } = s;
    await join(s, 1, { x: 20, z: 57 });
    await tick(s, new Map([[1, USE]]));
    expect(sim.player(1).carId).toBe(w.ids.car(0));
    for (let i = 0; i < 400; i++) await tick(s);
    let bodies = 0;
    const seen = new Set<number>();
    for (let t = 0; t < 50 * TICK_HZ; t++) {
      await tick(s, new Map([[1, { ...N, forward: 1, brake: t < 3 * TICK_HZ }]]));
      for (const i of sim.bikes.activeIds()) if (!seen.has(i)) (seen.add(i), bodies++);
      const d = sim.displaced();
      expect(d.bikes, `tick ${t}`).toEqual([]);
      expect(d.cars, `tick ${t}`).toEqual([w.ids.car(0)]); // (the helicopter itself)
    }
    expect(sim.player(1).pos.x).toBeGreaterThan(1650);
    expect(bodies).toBeGreaterThanOrEqual(15); // (every bike along the line got a body on the way)
  }, 120_000);

  test('parked cars standing close (overlapping) get their bodies one after another as a player comes near: none is displaced', async () => {
    const plan = longStrip();
    // cars every 4 m along z = 30 (each about 4.3 m long: neighbours overlap), x 420 … 580
    for (let x = 420; x <= 580; x += 4) plan.parked.push({ x, z: 30, heading: Math.PI / 2, color: 0xffffff });
    const s = await server(6, plan);
    const { sim } = s;
    await join(s, 1, { x: 200, z: 60 });
    // walk east: the cars get their bodies one by one as they come within 150 m
    let made = 0;
    for (let t = 0; t < 90 * TICK_HZ && sim.player(1).pos.x < 560; t++) {
      await tick(s, new Map([[1, { ...N, forward: 1, run: true, yaw: Math.PI / 2 }]]));
      made = Math.max(made, sim.cars.physicsCount());
      expect(sim.displaced().cars, `tick ${t}`).toEqual([]);
    }
    expect(made).toBeGreaterThan(30);
    for (let i = 0; i < 600; i++) await tick(s);
    expect(sim.displaced().cars).toEqual([]);
  }, 120_000);

  test('a car driven into a parked car at rest unlocks and shoves it', async () => {
    const plan = longStrip();
    plan.parked.push({ x: 100, z: 45, heading: 0, color: 0xffffff }); // (14 m ahead of car 1, which faces +z)
    const s = await server(6, plan);
    const { sim, w } = s;
    const target = w.ids.car(3);
    await join(s, 1, { x: 102.5, z: 20 });
    await tick(s, new Map([[1, USE]]));
    expect(sim.player(1).carId).toBe(w.ids.car(1));
    expect(sim.cars.awake()).not.toContain(target);
    for (let i = 0; i < 400; i++) await tick(s);
    const at = { ...sim.cars.vehicle(target)!.pose() };
    for (let i = 0; i < 240; i++) await tick(s, new Map([[1, { ...N, forward: 1 }]]));
    const now = sim.cars.vehicle(target)!.pose();
    expect(Math.hypot(now.x - at.x, now.z - at.z)).toBeGreaterThan(0.5);
    expect(sim.cars.isMoved(target)).toBe(true);
  }, 60_000);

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
    expect(heldAt!.x).toBeGreaterThan(230); // (at the edge of its ring: 160 m short of the missing chunk)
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
