import { CHUNK_SIZE } from '../assets/manifest';
import type { ChunkDirectory, ChunkEntry } from './directory';

type XZ = { x: number; z: number };

/** Distances (m, from a point to a chunk's square) of the active set: loaded at once, loaded as time allows, dropped beyond. */
export type ActiveDistances = { need: number; want: number; drop: number };
/** need 160 m, want 260 m, drop 400 m (as the streamed city of the worlds before the tiles). */
export const ACTIVE_DISTANCES: ActiveDistances = { need: 160, want: 260, drop: 400 };

/** Distance (m, x/z) from (x, z) to chunk e's closed square (0 inside). */
export function chunkDistance(e: { ix: number; iz: number }, x: number, z: number): number {
  const dx = Math.max(e.ix * CHUNK_SIZE - x, 0, x - (e.ix + 1) * CHUNK_SIZE);
  const dz = Math.max(e.iz * CHUNK_SIZE - z, 0, z - (e.iz + 1) * CHUNK_SIZE);
  return Math.hypot(dx, dz);
}

/**
 * Which chunks a list of points (players, a camera) needs: by the distance from each point to a chunk's square, looked
 * up through the directory's grid (never a loop over the world).
 */
export class ActiveSet {
  constructor(private readonly dir: ChunkDirectory, private readonly o: ActiveDistances = ACTIVE_DISTANCES) {}

  /**
   * need: every chunk within `need` of a point; want: those beyond `need` but within `want` of one,
   * nearest first; drop: the chunks of `loaded` beyond `drop` of every point (in the order given). No points drops
   * nothing (a moment without players or foci keeps what is loaded; a caller that wants every chunk gone says where).
   */
  plan(points: readonly XZ[], loaded: Iterable<string> = []): { need: string[]; want: string[]; drop: string[] } {
    const best = new Map<ChunkEntry, number>();
    for (const p of points) {
      for (const e of this.dir.near(p.x, p.z, this.o.want)) {
        const d = chunkDistance(e, p.x, p.z), was = best.get(e);
        if (was === undefined || d < was) best.set(e, d);
      }
    }
    const need: string[] = [], want: { key: string; d: number }[] = [];
    for (const [e, d] of best) {
      if (d <= this.o.need) need.push(e.key);
      else want.push({ key: e.key, d });
    }
    want.sort((a, b) => a.d - b.d);
    const drop: string[] = [];
    if (points.length > 0) for (const key of loaded) {
      const e = this.dir.entry(key);
      if (!e || points.every((p) => chunkDistance(e, p.x, p.z) > this.o.drop)) drop.push(key);
    }
    return { need, want: want.map((w) => w.key), drop };
  }
}
