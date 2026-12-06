import { CHUNK_SIZE } from '../assets/manifest';

/**
 * One chunk of the world (manifest version 3): chunk (ix, iz) covers x ∈ [ix·200, ix·200+200), z likewise.
 * glb: the rendered chunk (null when there is nothing to draw); sim: its sim tile (world/simtile.ts); obj: its objects
 * file (world/objtile.ts: what the client draws from tile data, for a chunk it draws but does not simulate; null when
 * the chunk has none of those objects); cars/bikes/lamps: how many parked cars, bikes and lamps the tile holds (they define the ids, see ChunkDirectory).
 */
export type ChunkEntry = {
  key: string; ix: number; iz: number;
  glb: { file: string; bytes: number } | null;
  sim: { file: string; bytes: number };
  obj: { file: string; bytes: number } | null;
  cars: number; bikes: number; lamps: number;
};

export type IdKind = 'car' | 'bike' | 'lamp';

const KINDS: readonly IdKind[] = ['car', 'bike', 'lamp'];
const count = (e: ChunkEntry, k: IdKind): number => (k === 'car' ? e.cars : k === 'bike' ? e.bikes : e.lamps);

/**
 * The chunk directory of a world. The id of a car, bike or lamp is the sum of the counts of all chunks before its
 * chunk (in the order of `chunks`, which the pipeline sorts by iz, then ix) plus its index in the chunk; both sides map
 * id ↔ (chunk, index) from here without loading a tile. Ids are only valid within one world build.
 */
export class ChunkDirectory {
  private readonly byKey = new Map<string, number>();
  /** Per kind: prefix[i] = first id of chunks[i]; prefix[n] = total. */
  private readonly prefix: Record<IdKind, Float64Array>;

  constructor(readonly chunks: readonly ChunkEntry[]) {
    const n = chunks.length;
    this.prefix = { car: new Float64Array(n + 1), bike: new Float64Array(n + 1), lamp: new Float64Array(n + 1) };
    chunks.forEach((e, i) => {
      if (e.key !== `${e.ix}_${e.iz}`) throw new Error(`chunk directory: key ${e.key} does not match ix ${e.ix}, iz ${e.iz}`);
      if (this.byKey.has(e.key)) throw new Error(`chunk directory: duplicate chunk ${e.key}`);
      this.byKey.set(e.key, i);
      for (const k of KINDS) {
        const c = count(e, k);
        if (!Number.isInteger(c) || c < 0) throw new Error(`chunk directory: chunk ${e.key} has ${c} ${k}s`);
        this.prefix[k][i + 1] = this.prefix[k][i]! + c;
      }
    });
  }

  entry(key: string): ChunkEntry | undefined {
    const i = this.byKey.get(key);
    return i === undefined ? undefined : this.chunks[i];
  }

  /** Id of the first `kind` of chunk `key`; throws for a key that is not in the directory. */
  firstId(kind: IdKind, key: string): number {
    const i = this.byKey.get(key);
    if (i === undefined) throw new Error(`chunk directory: no chunk ${key}`);
    return this.prefix[kind][i]!;
  }

  /** Chunk and index in it of `kind` number `id`; throws unless id is an integer in [0, total(kind)). */
  locate(kind: IdKind, id: number): { key: string; index: number } {
    const p = this.prefix[kind], n = this.chunks.length;
    if (!Number.isInteger(id) || id < 0 || id >= p[n]!) throw new Error(`chunk directory: no ${kind} ${id} (total ${p[n]})`);
    // last chunk i with p[i] <= id; it holds id because p[i + 1] > id (zero-count chunks before it share p[i])
    let lo = 0, hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (p[mid]! <= id) lo = mid;
      else hi = mid - 1;
    }
    return { key: this.chunks[lo]!.key, index: id - p[lo]! };
  }

  total(kind: IdKind): number {
    return this.prefix[kind][this.chunks.length]!;
  }

  /**
   * Chunks whose square is within `radius` of (x, z) (distance to the closed rectangle; 0 inside), in directory order.
   * Looks up the chunk keys of the covering box, so the cost follows the area asked for, not the size of the world.
   */
  near(x: number, z: number, radius: number): ChunkEntry[] {
    const ix0 = Math.ceil((x - radius) / CHUNK_SIZE) - 1, ix1 = Math.floor((x + radius) / CHUNK_SIZE);
    const iz0 = Math.ceil((z - radius) / CHUNK_SIZE) - 1, iz1 = Math.floor((z + radius) / CHUNK_SIZE);
    const hit: number[] = [];
    const test = (i: number): void => {
      const e = this.chunks[i]!;
      const dx = Math.max(e.ix * CHUNK_SIZE - x, 0, x - (e.ix + 1) * CHUNK_SIZE), dz = Math.max(e.iz * CHUNK_SIZE - z, 0, z - (e.iz + 1) * CHUNK_SIZE);
      if (Math.hypot(dx, dz) <= radius) hit.push(i);
    };
    if ((ix1 - ix0 + 1) * (iz1 - iz0 + 1) > this.chunks.length) {
      // the box holds more squares than the world has chunks: checking every chunk is cheaper
      for (let i = 0; i < this.chunks.length; i++) test(i);
    } else {
      for (let iz = iz0; iz <= iz1; iz++) for (let ix = ix0; ix <= ix1; ix++) {
        const i = this.byKey.get(`${ix}_${iz}`);
        if (i !== undefined) test(i);
      }
      hit.sort((a, b) => a - b);
    }
    return hit.map((i) => this.chunks[i]!);
  }
}
