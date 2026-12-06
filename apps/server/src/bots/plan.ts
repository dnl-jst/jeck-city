import { CHUNK_SIZE, type ChunkEntry } from '@nn/shared';
import type { BotRole, VehicleSpot } from './bot';

type XZ = { x: number; z: number };
/** A parked car or bike to plan with; `id` (the chunk directory's numbering) lets helicopters be told apart. */
type Spot = VehicleSpot & { id?: number };

/** Bots stay within this radius (m) of their group's centre; a spread up to it means one group at the spawn (as before). */
export const AREA_RADIUS = 300;
/** Metres of spread per group centre: a spread of s m gets at least s / CENTRE_EVERY centres. */
const CENTRE_EVERY = 600;
/** Centres are picked at least this far (m) apart while the candidates allow it. */
const CENTRE_GAP = 600;

/** A group of bots: its centre (the bots' home) and the parked cars and bikes within AREA_RADIUS of it. */
export type Group = { centre: XZ; cars: Spot[]; bikes: Spot[] };

/**
 * One bot's plan: role, where a walker starts, the vehicles to try (cars, bikes or its helicopter), its home (the group's
 * centre). heliWanted: it was picked for the helicopter share (flies, or drives when there was no helicopter left).
 */
export type BotPlan = { role: BotRole; start: XZ; vehicles: VehicleSpot[]; home: XZ; heliWanted: boolean };

function shuffle<T>(xs: T[], rng: () => number): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/** How many group centres a spread of `spread` m gets: 1 up to AREA_RADIUS, else at least spread / CENTRE_EVERY. */
export function centreCount(spread: number): number {
  return spread <= AREA_RADIUS ? 1 : Math.max(1, Math.ceil(spread / CENTRE_EVERY));
}

/**
 * Group centres for a spread: up to AREA_RADIUS the spawn alone (the PRNG is not touched); wider, centreCount(spread)
 * chunk centres within `spread` of the spawn, of chunks holding both cars and bikes, picked in the PRNG's order and at
 * least CENTRE_GAP apart while the candidates allow it.
 */
export function pickCentres(chunks: readonly ChunkEntry[], spawn: XZ, spread: number, rng: () => number): XZ[] {
  if (spread <= AREA_RADIUS) return [{ x: spawn.x, z: spawn.z }];
  const k = centreCount(spread);
  const cands = shuffle(
    chunks
      .filter((e) => e.cars > 0 && e.bikes > 0)
      .map((e) => ({ x: (e.ix + 0.5) * CHUNK_SIZE, z: (e.iz + 0.5) * CHUNK_SIZE }))
      .filter((c) => Math.hypot(c.x - spawn.x, c.z - spawn.z) <= spread),
    rng,
  );
  const out: XZ[] = [];
  for (const c of cands) {
    if (out.length >= k) break;
    if (out.every((o) => Math.hypot(o.x - c.x, o.z - c.z) >= CENTRE_GAP)) out.push(c);
  }
  // (too few far enough apart: the rest closer together)
  for (const c of cands) {
    if (out.length >= k) break;
    if (!out.includes(c)) out.push(c);
  }
  if (out.length === 0) throw new Error(`no chunk with cars and bikes within ${spread} m of the spawn`);
  return out;
}

/**
 * Bot roles and starting points, the bots spread evenly over the groups in blocks of consecutive bots: per ten bots
 * 5 walk, 4 drive, 1 ride; walkers start next to a parked car of their group, drivers and riders each get their own
 * vehicles of the group. With one group and no helicopter share this is exactly the plan from before groups existed
 * (pinned by a test). `heli`: that share of the bots (drivers first, then walkers, then riders) takes the helicopters in
 * `helis`, one each; those left over drive. With a share, the helicopters are taken out of the groups' car pools.
 */
export function planBots(groups: readonly Group[], nBots: number, rng: () => number, o: { heli?: number; helis?: Spot[] } = {}): BotPlan[] {
  const share = o.heli ?? 0, helis = o.helis ?? [];
  const heliIds = new Set(helis.map((h) => h.id));
  const pools = groups.map((g) => {
    const own = share > 0 ? g.cars.filter((c) => c.id === undefined || !heliIds.has(c.id)) : g.cars;
    const cars = shuffle(own, rng);
    const bikes = shuffle(g.bikes, rng);
    return { centre: g.centre, cars, bikes };
  });
  // interleaved, so no two bots of a kind aim for the same vehicle first
  const spots = (pool: Spot[], k: number, n: number): VehicleSpot[] =>
    pool.filter((_, i) => i % n === k).map(({ x, z, heading }) => ({ x, z, heading }));
  const groupOf: number[] = [];
  const out: BotPlan[] = [];
  for (let i = 0; i < nBots; i++) {
    const g = Math.floor((i * pools.length) / nBots), pool = pools[g]!;
    groupOf.push(g);
    const k = i % 10;
    const role: BotRole = k === 9 ? 'ride' : k % 2 === 0 ? 'walk' : 'drive';
    const c = pool.cars[Math.floor(rng() * pool.cars.length)]!;
    const side = rng() < 0.5 ? 3 : -3;
    out.push({ role, start: { x: c.x + side * Math.cos(c.heading), z: c.z - side * Math.sin(c.heading) }, vehicles: [], home: { ...pool.centre }, heliWanted: false });
  }
  if (share > 0) {
    const order = (['drive', 'walk', 'ride'] as const).flatMap((r) => out.filter((b) => b.role === r));
    order.slice(0, Math.round(share * nBots)).forEach((b, j) => {
      b.heliWanted = true;
      const h = helis[j];
      if (h) {
        b.role = 'heli';
        b.vehicles = [{ x: h.x, z: h.z, heading: h.heading }];
      } else b.role = 'drive';
    });
  }
  pools.forEach((pool, g) => {
    const mine = out.filter((_, i) => groupOf[i] === g);
    const drivers = mine.filter((b) => b.role === 'drive'), riders = mine.filter((b) => b.role === 'ride');
    drivers.forEach((b, k) => { b.vehicles = spots(pool.cars, k, drivers.length); });
    riders.forEach((b, k) => { b.vehicles = spots(pool.bikes, k, riders.length); });
  });
  return out;
}
