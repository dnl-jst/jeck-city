import { fixturePlan, fixtureWorld, type FixturePlan, type WorldIds } from './fixture.test-util';
import { WorldSim } from './world-sim';

/** Objects of each kind in the counting world, and how far they are spread (± m in x and z). */
export const COUNT_OBJECTS = 50_000;
const SPREAD = 2500;

/**
 * The counting world: COUNT_OBJECTS parked cars and as many bikes spread evenly at random over ±2.5 km (625 chunks,
 * 80 of each per chunk), flat terrain only around the spawn (±300 m; elsewhere 0 × 0 tiles, so nothing far away can get
 * a body), 4 lamps near the spawn. Loaded whole (active 'all') it is cheap to build: only objects near a player get a body.
 */
export function countingPlan(): FixturePlan {
  const a = fixturePlan();
  const cols = 601;
  a.terrain = { x0: -300, z0: -300, cols, rows: cols, datum: 0, heights: new Float32Array(cols * cols) };
  a.boundary = [[-290, -290], [290, -290], [290, 290], [-290, 290]];
  let s = 12345;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  const at = () => -SPREAD + 2 * SPREAD * rnd();
  a.parked = Array.from({ length: COUNT_OBJECTS }, (_, i) => ({ x: at(), z: at(), heading: rnd() * 6, color: i & 0xffffff, type: i % 4 }));
  a.bikes = Array.from({ length: COUNT_OBJECTS }, (_, i) => ({ x: at(), z: at(), heading: rnd() * 6, type: i % 7, color: i & 0xffffff }));
  a.lamps = [[20, 20], [-20, 20], [20, -20], [-20, -20]];
  a.trees = [];
  return a;
}

/**
 * The counting world as a sim, its plan and the ids of the plan's objects: every chunk loaded (active 'all', default),
 * or loaded around the players (active 'players': at first the spawn's need ring).
 */
export async function countingSim(active: 'all' | 'players' = 'all'): Promise<{ sim: WorldSim; plan: FixturePlan; ids: WorldIds }> {
  const plan = countingPlan(), w = fixtureWorld(plan);
  return { sim: await WorldSim.create(w, { active }), plan, ids: w.ids };
}

/**
 * Counts every access to the per-id entries of the sim's pools (the cars', bikes' and lamps' maps: get, has, set,
 * delete, and each entry an iteration yields). n() is the count since the last reset().
 */
export function countAccesses(sim: WorldSim): { n(): number; reset(): void } {
  let n = 0;
  const wrap = (m: Map<number, unknown>) => {
    const P = Map.prototype;
    for (const k of ['get', 'has', 'set', 'delete'] as const) {
      const f = P[k] as (...a: unknown[]) => unknown;
      (m as unknown as Record<string, unknown>)[k] = (...a: unknown[]) => { n++; return f.apply(m, a); };
    }
    const it = <T>(src: () => IterableIterator<T>) => function* () { for (const x of src.call(m)) { n++; yield x; } };
    (m as unknown as Record<string, unknown>).keys = it(P.keys as () => IterableIterator<number>);
    (m as unknown as Record<string, unknown>).values = it(P.values as () => IterableIterator<unknown>);
    (m as unknown as Record<string, unknown>).entries = it(P.entries as () => IterableIterator<[number, unknown]>);
    (m as unknown as Record<PropertyKey, unknown>)[Symbol.iterator] = it(P.entries as () => IterableIterator<[number, unknown]>);
    (m as unknown as Record<string, unknown>).forEach = (fn: (v: unknown, k: number) => void) => { for (const [k, v] of P.entries.call(m)) { n++; fn(v, k); } };
  };
  const pools = sim as unknown as { cars: { cars: Map<number, unknown> }; bikes: { bikes: Map<number, unknown> }; props: { lamps: Map<number, unknown> } };
  wrap(pools.cars.cars);
  wrap(pools.bikes.bikes);
  wrap(pools.props.lamps);
  return { n: () => n, reset: () => { n = 0; } };
}

/**
 * Counts what else a pass over the world would touch: the elements of the chunk directory's list read (dir.chunks:
 * index reads and each element an iteration yields), the entries the pools' spatial grids looked at (their `visited`)
 * and the calls of the pools' ids(). n() is the sum of each since the last reset().
 */
export function countWorldReads(sim: WorldSim): { n(): { chunks: number; gridVisited: number; ids: number }; reset(): void } {
  let chunks = 0, ids = 0;
  const dir = sim.tiled.dir, list = dir.chunks;
  const proxy = new Proxy(list, {
    get(t, k, r) {
      if (typeof k === 'string' && /^\d+$/.test(k)) chunks++;
      if (k === Symbol.iterator) return function* () { for (const e of t) { chunks++; yield e; } };
      if (k === 'map' || k === 'filter' || k === 'forEach' || k === 'some' || k === 'every' || k === 'find') {
        return (...a: unknown[]) => { chunks += t.length; return (t[k] as (...x: unknown[]) => unknown).apply(t, a); };
      }
      return Reflect.get(t, k, r);
    },
  });
  Object.defineProperty(dir, 'chunks', { value: proxy, configurable: true });
  const pools = sim as unknown as { cars: { grid: { visited: number }; ids(): readonly number[] }; bikes: { grid: { visited: number }; ids(): readonly number[] } };
  for (const p of [pools.cars, pools.bikes]) {
    const f = p.ids.bind(p);
    p.ids = () => { ids++; return f(); };
  }
  const visited = () => pools.cars.grid.visited + pools.bikes.grid.visited;
  let v0 = visited();
  return {
    n: () => ({ chunks, gridVisited: visited() - v0, ids }),
    reset: () => { chunks = 0; ids = 0; v0 = visited(); },
  };
}
