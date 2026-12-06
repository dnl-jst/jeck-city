/** Numeric cell key (|cx|, |cz| < 32768). */
const cellKey = (cx: number, cz: number): number => (cx + 32768) * 65536 + (cz + 32768);

/**
 * Ids at points in the plane, bucketed in square cells of `cell` m, for "what is near (x, z)" without a pass over every
 * id. The pools keep their objects' stored poses here (set on every change of one). near() answers in ascending id
 * order, so a caller that went over the ids in order before gets the same order (client and server alike).
 */
export class SpatialGrid<T extends number> {
  private readonly cells = new Map<number, Set<T>>();
  private readonly at = new Map<T, { x: number; z: number; key: number }>();
  /** Entries near() has looked at since construction (diagnostics, tests). */
  visited = 0;

  constructor(private readonly cell: number) {}

  /** Puts id at (x, z) (moves it there if it is in the grid). */
  set(id: T, x: number, z: number): void {
    const key = cellKey(Math.floor(x / this.cell), Math.floor(z / this.cell));
    const e = this.at.get(id);
    if (e) {
      e.x = x;
      e.z = z;
      if (e.key === key) return;
      this.leave(id, e.key);
      e.key = key;
    } else this.at.set(id, { x, z, key });
    let s = this.cells.get(key);
    if (!s) this.cells.set(key, (s = new Set()));
    s.add(id);
  }

  /** Takes id out of the grid (no-op if it is not in it). */
  delete(id: T): void {
    const e = this.at.get(id);
    if (!e) return;
    this.leave(id, e.key);
    this.at.delete(id);
  }

  /** The ids within r of (x, z) (Math.hypot of the differences ≤ r), ascending. */
  near(x: number, z: number, r: number): T[] {
    const out: T[] = [];
    const c0 = Math.floor((x - r) / this.cell), c1 = Math.floor((x + r) / this.cell);
    const r0 = Math.floor((z - r) / this.cell), r1 = Math.floor((z + r) / this.cell);
    // a point or radius not finite, or so far out that cx++ no longer counts (a body blown away): every entry, exactly
    if (!((c1 - c0 + 1) * (r1 - r0 + 1) <= this.cells.size && c0 + 1 > c0 && r0 + 1 > r0)) {
      for (const [id, e] of this.at) {
        this.visited++;
        if (Math.hypot(e.x - x, e.z - z) <= r) out.push(id);
      }
      return out.sort((a, b) => a - b);
    }
    for (let cx = c0; cx <= c1; cx++) {
      for (let cz = r0; cz <= r1; cz++) {
        const s = this.cells.get(cellKey(cx, cz));
        if (!s) continue;
        for (const id of s) {
          this.visited++;
          const e = this.at.get(id)!;
          if (Math.hypot(e.x - x, e.z - z) <= r) out.push(id);
        }
      }
    }
    return out.sort((a, b) => a - b);
  }

  private leave(id: T, key: number): void {
    const s = this.cells.get(key)!;
    s.delete(id);
    if (s.size === 0) this.cells.delete(key);
  }
}

/** A set of ids kept in ascending order (insert and delete by binary search): for small sets read in order often. */
export class SortedIds {
  private readonly ids: number[] = [];

  /** The ids, ascending. Changes in place with add and delete: copy it to go over it while changing the set. */
  get list(): readonly number[] {
    return this.ids;
  }

  has(id: number): boolean {
    const k = this.find(id);
    return this.ids[k] === id;
  }

  add(id: number): void {
    const k = this.find(id);
    if (this.ids[k] !== id) this.ids.splice(k, 0, id);
  }

  delete(id: number): void {
    const k = this.find(id);
    if (this.ids[k] === id) this.ids.splice(k, 1);
  }

  /** The first index whose id is ≥ id. */
  private find(id: number): number {
    let lo = 0, hi = this.ids.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (this.ids[m]! < id) lo = m + 1;
      else hi = m;
    }
    return lo;
  }
}
