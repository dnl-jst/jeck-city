import { describe, expect, it } from 'vitest';
import type { ChunkEntry } from '@nn/shared';
import { prng, type BotRole, type VehicleSpot } from './bot';
import { centreCount, pickCentres, planBots, type Group } from './plan';

type Plan = { role: BotRole; start: { x: number; z: number }; vehicles: VehicleSpot[] }[];

/** loadtest.ts' plan() as it was before --spread and --heli (commit 359b192), verbatim but for nBots as a parameter. */
function today(near: { cars: VehicleSpot[]; bikes: VehicleSpot[] }, rng: () => number, nBots: number): Plan {
  function shuffle<T>(xs: T[], rng: () => number): T[] {
    const a = [...xs];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [a[i], a[j]] = [a[j]!, a[i]!];
    }
    return a;
  }
  const cars = shuffle(near.cars, rng);
  const bikes = shuffle(near.bikes, rng);
  const spots = (pool: { x: number; z: number; heading: number }[], k: number, n: number): VehicleSpot[] =>
    pool.filter((_, i) => i % n === k).map(({ x, z, heading }) => ({ x, z, heading }));
  const out: Plan = [];
  for (let i = 0; i < nBots; i++) {
    const k = i % 10;
    const role: BotRole = k === 9 ? 'ride' : k % 2 === 0 ? 'walk' : 'drive';
    const c = cars[Math.floor(rng() * cars.length)]!;
    const side = rng() < 0.5 ? 3 : -3;
    out.push({ role, start: { x: c.x + side * Math.cos(c.heading), z: c.z - side * Math.sin(c.heading) }, vehicles: [] });
  }
  const drivers = out.filter((b) => b.role === 'drive'), riders = out.filter((b) => b.role === 'ride');
  drivers.forEach((b, k) => { b.vehicles = spots(cars, k, drivers.length); });
  riders.forEach((b, k) => { b.vehicles = spots(bikes, k, riders.length); });
  return out;
}

/** n spots scattered around (cx, cz) with ids from `id0`, from a fixed PRNG. */
function spotsAround(n: number, cx: number, cz: number, id0: number, seed: number) {
  const r = prng(seed);
  return Array.from({ length: n }, (_, i) => ({ id: id0 + i, x: cx + 600 * r() - 300, z: cz + 600 * r() - 300, heading: 2 * Math.PI * r() }));
}

const spawn = { x: 246.38, z: 2430.54 };

describe('planBots', () => {
  it('with one group at the spawn and no helicopters: exactly the plan of today (roles, starts, vehicles, PRNG use)', () => {
    const near = { cars: spotsAround(37, spawn.x, spawn.z, 100, 5), bikes: spotsAround(23, spawn.x, spawn.z, 9000, 6) };
    for (const seed of [1, 2, 7]) for (const n of [1, 7, 60, 120]) {
      const r1 = prng(seed), r2 = prng(seed);
      const got = planBots([{ centre: spawn, ...near }], n, r1);
      const want = today(near, r2, n);
      expect(got.map(({ role, start, vehicles }) => ({ role, start, vehicles }))).toEqual(want);
      expect(got.every((b) => b.home.x === spawn.x && b.home.z === spawn.z)).toBe(true);
      expect(r1()).toBe(r2()); // the PRNG was used exactly as much
    }
  });

  it('spreads the bots evenly over the groups, each with a mix of roles, starts and vehicles of its own group', () => {
    const groups: Group[] = [0, 1, 2, 3, 4].map((g) => ({
      centre: { x: 1000 * g, z: 0 }, cars: spotsAround(20, 1000 * g, 0, 100 * g, g + 1), bikes: spotsAround(8, 1000 * g, 0, 5000 + 100 * g, g + 11),
    }));
    const plan = planBots(groups, 60, prng(1));
    for (const [g, grp] of groups.entries()) {
      const mine = plan.filter((b) => b.home.x === grp.centre.x);
      expect(mine).toHaveLength(12);
      expect(new Set(mine.map((b) => b.role))).toEqual(new Set(['walk', 'drive', 'ride']));
      for (const b of mine) {
        expect(Math.hypot(b.start.x - grp.centre.x, b.start.z - grp.centre.z)).toBeLessThan(450);
        const pool = b.role === 'ride' ? grp.bikes : grp.cars;
        for (const v of b.vehicles) expect(pool.some((p) => p.x === v.x && p.z === v.z)).toBe(true);
      }
      expect(g).toBeGreaterThanOrEqual(0);
    }
  });

  it('a helicopter share: drivers first take the helicopters (one each), the rest drive; helicopters leave the car pools', () => {
    const cars = spotsAround(30, 0, 0, 0, 3);
    const helis = [{ id: 7000, x: 5000, z: 5000, heading: 0.6 }];
    const plan = planBots([{ centre: { x: 0, z: 0 }, cars: [...cars, { ...helis[0]! }], bikes: spotsAround(6, 0, 0, 100, 4) }], 60, prng(1), { heli: 0.2, helis });
    const flyers = plan.filter((b) => b.role === 'heli');
    expect(flyers).toHaveLength(1);
    expect(flyers[0]!.vehicles).toEqual([{ x: 5000, z: 5000, heading: 0.6 }]);
    expect(plan.filter((b) => b.heliWanted)).toHaveLength(12); // 0.2 × 60 asked for, 11 fell back to driving
    expect(plan.filter((b) => b.heliWanted && b.role === 'drive')).toHaveLength(11);
    expect(plan.filter((b) => b.role === 'drive')).toHaveLength(24 - 1);
    for (const b of plan.filter((b) => b.role === 'drive')) expect(b.vehicles.some((v) => v.x === 5000)).toBe(false);
    // more helicopters: as many fly
    const many = [0, 1, 2].map((i) => ({ id: 7000 + i, x: 100 * i, z: 0, heading: 0 }));
    expect(planBots([{ centre: { x: 0, z: 0 }, cars, bikes: spotsAround(6, 0, 0, 100, 4) }], 10, prng(1), { heli: 0.2, helis: many }).filter((b) => b.role === 'heli')).toHaveLength(2);
  });
});

/** A directory entry with c cars and b bikes at (ix, iz). */
const entry = (ix: number, iz: number, cars: number, bikes: number): ChunkEntry =>
  ({ key: `${ix}_${iz}`, ix, iz, glb: null, sim: { file: `sim_${ix}_${iz}.bin`, bytes: 1 }, obj: null, cars, bikes, lamps: 0 });

describe('pickCentres', () => {
  const chunks: ChunkEntry[] = [];
  for (let iz = -15; iz < 15; iz++) for (let ix = -15; ix < 15; ix++) chunks.push(entry(ix, iz, (ix + iz) % 3 === 0 ? 0 : 2, ix % 4 === 0 ? 0 : 1));

  it('spread ≤ 300: the spawn alone, without touching the PRNG', () => {
    const r = prng(1), r2 = prng(1);
    expect(pickCentres(chunks, { x: 10, z: 20 }, 300, r)).toEqual([{ x: 10, z: 20 }]);
    expect(r()).toBe(r2());
    expect(centreCount(300)).toBe(1);
  });

  it('wider: at least spread / 600 centres, in chunks with cars and bikes, within the spread, apart, the same for the same seed', () => {
    expect(centreCount(3000)).toBe(5);
    expect(centreCount(1000)).toBe(2);
    const a = pickCentres(chunks, { x: 0, z: 0 }, 3000, prng(1));
    expect(a).toHaveLength(5);
    expect(pickCentres(chunks, { x: 0, z: 0 }, 3000, prng(1))).toEqual(a);
    expect(pickCentres(chunks, { x: 0, z: 0 }, 3000, prng(2))).not.toEqual(a);
    for (const c of a) {
      expect(Math.hypot(c.x, c.z)).toBeLessThanOrEqual(3000);
      const e = chunks.find((k) => k.ix === Math.floor(c.x / 200) && k.iz === Math.floor(c.z / 200))!;
      expect(e.cars > 0 && e.bikes > 0).toBe(true);
    }
    for (let i = 0; i < a.length; i++) for (let j = 0; j < i; j++) expect(Math.hypot(a[i]!.x - a[j]!.x, a[i]!.z - a[j]!.z)).toBeGreaterThanOrEqual(600);
  });
});
