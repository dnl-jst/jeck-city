import { beforeAll, describe, expect, test } from 'vitest';
import { NEUTRAL_INPUT } from '../net/codec';
import { Interest } from '../net/interest';
import { countAccesses, countingSim, countWorldReads, COUNT_OBJECTS } from './counting.test-util';
import { fixturePlan, fixtureWorld, type FixturePlan, type WorldIds } from './fixture.test-util';
import { ResetTimers } from './resets';
import { snapshotFor, snapshotRound } from './snapshot';
import { WorldSim } from './world-sim';

/** At most this many pool entries per operation on the counting world (it holds 2 × COUNT_OBJECTS objects). */
const LIMIT = 500;
/** At most this many entries of the chunk directory's list read per operation (the counting world has 676 chunks; a ring of the want distance, 260 m, holds ≤ 16). */
const CHUNK_LIMIT = 200;
/** At most this many entries the pools' spatial grids look at per operation (a 150 m query over the counting world's density: ≈ 200 per pool). */
const GRID_LIMIT = 1000;

describe(`no pass over the world (${COUNT_OBJECTS} cars and ${COUNT_OBJECTS} bikes, every chunk loaded)`, () => {
  let sim: WorldSim, plan: FixturePlan, ids: WorldIds, count: ReturnType<typeof countAccesses>, reads: ReturnType<typeof countWorldReads>;
  const counts: Record<string, number> = {};
  /** Pool entries `fn` touched; besides, it called no ids(), read < CHUNK_LIMIT entries of the directory's list and its grid queries looked at < GRID_LIMIT entries. */
  const measure = (name: string, fn: () => void) => {
    count.reset();
    reads.reset();
    fn();
    counts[name] = count.n();
    const r = reads.n();
    counts[`${name}: directory entries`] = r.chunks;
    counts[`${name}: grid entries`] = r.gridVisited;
    expect(r.ids, `${name}: ids() calls`).toBe(0);
    expect(r.chunks, `${name}: directory entries read`).toBeLessThan(CHUNK_LIMIT);
    expect(r.gridVisited, `${name}: grid entries looked at`).toBeLessThan(GRID_LIMIT);
    return count.n();
  };

  beforeAll(async () => {
    ({ sim, plan, ids } = await countingSim());
    expect(sim.cars.count).toBe(COUNT_OBJECTS);
    sim.addPlayer(1, { x: 0, z: 0 });
    for (let t = 0; t < 130; t++) sim.step(new Map());
    count = countAccesses(sim);
    reads = countWorldReads(sim);
  }, 120_000);

  test('a tick (with the proximity update and the reset check), a snapshot round, a reset pass', () => {
    while (sim.tick % 60 !== 0) sim.step(new Map());
    expect(measure('tick', () => sim.step(new Map()))).toBeLessThan(LIMIT);
    expect(measure('snapshot', () => {
      const round = snapshotRound(sim, [], (p) => p);
      snapshotFor(round, sim, 1, new Interest(), 0);
    })).toBeLessThan(LIMIT);
    expect(measure('reset pass', () => new ResetTimers().update(sim))).toBeLessThan(LIMIT);
    expect(measure('displaced', () => sim.displaced())).toBeLessThan(LIMIT);
  });

  test('getIn beside a car, and a spawn test', () => {
    // the plan's car nearest the spawn
    let best = 0;
    plan.parked.forEach((c, i) => { if (Math.hypot(c.x, c.z) < Math.hypot(plan.parked[best]!.x, plan.parked[best]!.z)) best = i; });
    const c = plan.parked[best]!;
    sim.removePlayer(1);
    sim.addPlayer(1, { x: c.x + 2.2 * Math.cos(c.heading), z: c.z - 2.2 * Math.sin(c.heading) }); // beside its left side
    sim.step(new Map());
    expect(measure('getIn', () => sim.step(new Map([[1, { ...NEUTRAL_INPUT(0), use: true }]])))).toBeLessThan(LIMIT);
    expect(sim.player(1).carId ?? sim.player(1).pass?.car ?? sim.player(1).bikeId).not.toBeNull();
    expect(measure('spawn', () => sim.addPlayer(2))).toBeLessThan(LIMIT);
    void ids;
    console.log('pool entries per operation', JSON.stringify(counts));
  });
});

describe(`no pass over the world while chunks are built and dropped (active 'players', paced as the server's ticks)`, () => {
  test('a tick touches the pool entries of the chunks it adds or drops, a ring of the directory, no ids()', async () => {
    const { sim } = await countingSim('players');
    const dir = sim.tiled.dir;
    expect(dir.chunks.length).toBeGreaterThanOrEqual(625);
    sim.addPlayer(1, { x: 0, z: 0 });
    const count = countAccesses(sim), reads = countWorldReads(sim);
    const objects = (keys: Iterable<string>) => { let n = 0; for (const k of keys) { const e = dir.entry(k)!; n += e.cars + e.bikes; } return n; };
    let worst = { pool: 0, perObject: 0, chunks: 0, grid: 0 }, added = 0, dropped = 0;
    // one server tick: the paced update (the room's updateAround with its pending points, 3 ms), then the step
    const tick = async (pending: { x: number; z: number }[]) => {
      const before = new Set(sim.tiled.keys());
      count.reset();
      reads.reset();
      sim.updateAround(pending, 3, true);
      sim.step(new Map());
      const pool = count.n(), r = reads.n(), after = new Set(sim.tiled.keys());
      const changed = [...after].filter((k) => !before.has(k)), gone = [...before].filter((k) => !after.has(k));
      added += changed.length;
      dropped += gone.length;
      const moved = objects(changed) + objects(gone);
      expect(r.ids, 'ids() calls').toBe(0);
      expect(r.chunks, 'directory entries read').toBeLessThan(CHUNK_LIMIT);
      expect(r.gridVisited, 'grid entries looked at').toBeLessThan(GRID_LIMIT);
      // a chunk's objects come and go with it (a few map operations each); nothing else of the world is touched
      expect(pool, `pool entries (${changed.length} chunks added, ${gone.length} dropped)`).toBeLessThan(LIMIT + 10 * moved);
      worst = { pool: Math.max(worst.pool, pool), perObject: Math.max(worst.perObject, moved > 0 ? (pool - LIMIT) / moved : 0), chunks: Math.max(worst.chunks, r.chunks), grid: Math.max(worst.grid, r.gridVisited) };
      await sim.tiled.settled();
    };
    for (let t = 0; t < 30; t++) await tick([]); // the spawn's want ring
    // a teleport target 1.5 km off (the room keeps it pending until its ring is ready), then given up: built, then dropped
    const far = { x: 1500, z: 1500 };
    for (let t = 0; t < 400 && !sim.tiled.ready([far]); t++) await tick([far]);
    expect(sim.tiled.ready([far])).toBe(true);
    for (let t = 0; t < 30; t++) await tick([far]);
    const there = dir.near(far.x, far.z, 260).filter((e) => sim.tiled.loaded(e.key)).length;
    expect(there).toBeGreaterThan(4);
    for (let t = 0; t < 400 && dir.near(far.x, far.z, 260).some((e) => sim.tiled.loaded(e.key)); t++) await tick([]);
    expect(dir.near(far.x, far.z, 260).some((e) => sim.tiled.loaded(e.key))).toBe(false);
    expect(added).toBeGreaterThan(8);
    expect(dropped).toBeGreaterThanOrEqual(there);
    console.log('paced ticks: chunks added', added, 'dropped', dropped, 'worst', JSON.stringify(worst));
  }, 120_000);
});

/** 40 lamps in a row at z = 6, a car below each: shoved into them, they lie and sleep; a player 30 m off. */
function lampRow(): FixturePlan {
  const a = fixturePlan();
  a.lamps = [];
  a.parked = [];
  for (let k = 0; k < 40; k++) {
    a.lamps.push([-100 + k * 5, 6]);
    a.parked.push({ x: -100 + k * 5, z: -2, heading: 0, color: 0xffffff });
  }
  a.bikes = [{ x: -6, z: -60, heading: 0, type: 0, color: 1 }];
  a.trees = [];
  return a;
}

describe('owner pass and lamp settling visit awake dynamic bodies only', () => {
  test('40 lying lamps and 40 cars asleep: neither pass looks at them', async () => {
    const w = fixtureWorld(lampRow());
    const sim = await WorldSim.create(w, { active: 'all' });
    sim.addPlayer(1, { x: -50, z: -30 });
    sim.step(new Map());
    for (let t = 0; t < 90; t++) {
      for (let k = 0; k < 40; k++) sim.cars.vehicle(w.ids.car(k))?.chassis.setLinvel({ x: 0, y: 0, z: 15 }, true);
      sim.step(new Map());
    }
    for (let t = 0; t < 900; t++) sim.step(new Map());
    expect(sim.lampsDown().length).toBe(40);
    expect(sim.lampsDown().every((i) => sim.lampState(i) === 'lying')).toBe(true);
    expect(sim.cars.awake()).toEqual([]);
    sim.step(new Map());
    const fields = sim.tiled.fields as unknown as { visited: number }, props = sim.props as unknown as { visited: number };
    // (the player's character is kinematic and in the active set)
    expect(fields.visited).toBeLessThanOrEqual(2);
    expect(props.visited).toBe(0);
  }, 120_000);

  test('a bike body as a ray filter is looked up, not searched for', async () => {
    const w = fixtureWorld();
    const sim = await WorldSim.create(w, { active: 'all' });
    sim.addPlayer(1, { x: -6, z: -27 });
    sim.step(new Map());
    const bike = w.ids.bike(0), b = sim.bikes.body(bike)!;
    expect(b).toBeDefined();
    const bodies = (sim.bikes as unknown as { bodies: Map<number, unknown> }).bodies;
    let walked = 0;
    const values = bodies.values.bind(bodies);
    bodies.values = () => { walked++; return values(); };
    const t = b.translation();
    // across the bike, at hip height: the bike is no obstacle
    expect(sim.bikes.canStepOff({ x: t.x - 1.5, y: t.y - 0.45, z: t.z }, t.x + 1.5, t.z)).toBe(true);
    expect(walked).toBe(0);
  }, 60_000);
});
