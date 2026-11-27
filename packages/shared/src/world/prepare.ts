import { CHUNK_SIZE } from '../assets/manifest';
import { TUNING } from '../physics/tuning';

/** Side (m) of the square tiles the city's collision mesh is split into: one trimesh collider per tile. */
export const COLLISION_TILE = 100;

/**
 * Most triangles one collider of the city gets: a denser tile is split into quadrants (recursively). Building a trimesh
 * costs ~2 µs per triangle on a desktop (several times that on a phone) and cannot be split across frames, so this
 * bounds the hitch of streaming one piece in.
 */
export const MAX_PIECE_TRIANGLES = 1500;
/** Smallest piece side (m): a denser square stays one piece. */
const MIN_PIECE = COLLISION_TILE / 64;

/** A square of the city (x0, z0, side `size`) and the indices of the triangles whose centroid lies in it. */
export type Piece = { x0: number; z0: number; size: number; idx: Uint32Array };

/** Tiles (side `size`) as pieces, those with more than maxTris triangles split into quadrants until they fit. */
export function splitDenseTiles(v: Float32Array, tiles: readonly Tile[], size: number, maxTris: number): Piece[] {
  const out: Piece[] = [];
  const split = (p: Piece): void => {
    if (p.idx.length / 3 <= maxTris || p.size / 2 < MIN_PIECE) {
      out.push(p);
      return;
    }
    const h = p.size / 2;
    const quads: number[][] = [[], [], [], []];
    for (let t = 0; t < p.idx.length; t += 3) {
      const a = 3 * p.idx[t]!, b = 3 * p.idx[t + 1]!, c = 3 * p.idx[t + 2]!;
      const qx = (v[a]! + v[b]! + v[c]!) / 3 >= p.x0 + h ? 1 : 0;
      const qz = (v[a + 2]! + v[b + 2]! + v[c + 2]!) / 3 >= p.z0 + h ? 1 : 0;
      quads[2 * qz + qx]!.push(p.idx[t]!, p.idx[t + 1]!, p.idx[t + 2]!);
    }
    quads.forEach((q, k) => {
      if (q.length) split({ x0: p.x0 + (k % 2) * h, z0: p.z0 + Math.floor(k / 2) * h, size: h, idx: new Uint32Array(q) });
    });
  };
  for (const t of tiles) split({ x0: t.tx * size, z0: t.tz * size, size, idx: t.idx });
  return out;
}

/**
 * Groups the triangles by the tile (side `size`, x/z) their centroid lies in; per tile its triangles' indices
 * (into `v`), tiles in row order so every build makes the same colliders in the same order. Empty tiles are left out.
 */
export function tileTriangles(v: Float32Array, idx: Uint32Array, size: number): Uint32Array[] {
  const steps = tileSteps(v, idx, size);
  for (;;) {
    const r = steps.next();
    if (r.done) return r.value.map((t) => t.idx);
  }
}

/** One tile of the city mesh: its grid cell (tx, tz: x/z divided by the tile size, floored) and its triangles' indices. */
export type Tile = { tx: number; tz: number; idx: Uint32Array };

/** Triangles per pause point of tileSteps. */
const TILE_BATCH = 65_536;

/** tileTriangles as a generator that pauses (yields) every TILE_BATCH triangles, for time-sliced building. */
export function* tileSteps(v: Float32Array, idx: Uint32Array, size: number): Generator<void, Tile[]> {
  const tris = idx.length / 3;
  if (tris === 0) return [];
  const cx = new Int32Array(tris), cz = new Int32Array(tris);
  let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
  for (let t = 0; t < tris; t++) {
    if (t % TILE_BATCH === TILE_BATCH - 1) yield;
    const a = 3 * idx[3 * t]!, b = 3 * idx[3 * t + 1]!, c = 3 * idx[3 * t + 2]!;
    const tx = (cx[t] = Math.floor((v[a]! + v[b]! + v[c]!) / (3 * size)));
    const tz = (cz[t] = Math.floor((v[a + 2]! + v[b + 2]! + v[c + 2]!) / (3 * size)));
    if (tx < x0) x0 = tx;
    if (tx > x1) x1 = tx;
    if (tz < z0) z0 = tz;
    if (tz > z1) z1 = tz;
  }
  const w = x1 - x0 + 1;
  const cell = new Int32Array(tris);
  const counts = new Int32Array(w * (z1 - z0 + 1));
  for (let t = 0; t < tris; t++) {
    if (t % TILE_BATCH === TILE_BATCH - 1) yield;
    counts[(cell[t] = (cz[t]! - z0) * w + (cx[t]! - x0))]!++;
  }
  const out: (Uint32Array | null)[] = Array.from(counts, (n) => (n > 0 ? new Uint32Array(3 * n) : null));
  const fill = new Int32Array(counts.length);
  for (let t = 0; t < tris; t++) {
    if (t % TILE_BATCH === TILE_BATCH - 1) yield;
    const k = cell[t]!;
    out[k]!.set(idx.subarray(3 * t, 3 * t + 3), fill[k]!);
    fill[k]! += 3;
  }
  const tiles: Tile[] = [];
  out.forEach((t, k) => {
    if (t) tiles.push({ tx: x0 + (k % w), tz: z0 + Math.floor(k / w), idx: t });
  });
  return tiles;
}

/**
 * The vertices `idx` uses, and `idx` renumbered into them (first use order). `scratch`: a reusable remap buffer of
 * v.length / 3 entries, all -1 (left that way again on return).
 */
export function compactMesh(v: Float32Array, idx: Uint32Array, scratch = new Int32Array(v.length / 3).fill(-1)): { vertices: Float32Array; indices: Uint32Array } {
  const indices = new Uint32Array(idx.length);
  const used: number[] = [];
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k]!;
    let j = scratch[i]!;
    if (j < 0) {
      j = scratch[i] = used.length;
      used.push(i);
    }
    indices[k] = j;
  }
  const vertices = new Float32Array(3 * used.length);
  used.forEach((i, j) => {
    vertices[3 * j] = v[3 * i]!;
    vertices[3 * j + 1] = v[3 * i + 1]!;
    vertices[3 * j + 2] = v[3 * i + 2]!;
    scratch[i] = -1;
  });
  return { vertices, indices };
}

/** Indices without the triangles of zero area (coincident or collinear corners); the same array if there are none. */
export function dropZeroAreaTriangles(v: Float32Array, idx: Uint32Array): Uint32Array {
  const out = new Uint32Array(idx.length);
  let n = 0;
  for (let t = 0; t < idx.length; t += 3) {
    const ia = idx[t]!, ib = idx[t + 1]!, ic = idx[t + 2]!;
    const a = 3 * ia, b = 3 * ib, c = 3 * ic;
    const ux = v[b]! - v[a]!, uy = v[b + 1]! - v[a + 1]!, uz = v[b + 2]! - v[a + 2]!;
    const wx = v[c]! - v[a]!, wy = v[c + 1]! - v[a + 1]!, wz = v[c + 2]! - v[a + 2]!;
    if (uy * wz - uz * wy !== 0 || uz * wx - ux * wz !== 0 || ux * wy - uy * wx !== 0) {
      out[n++] = ia; out[n++] = ib; out[n++] = ic;
    }
  }
  return n === idx.length ? idx : out.slice(0, n);
}

/**
 * Splits every triangle with an edge longer than maxEdge into an n×n grid of smaller ones
 * (n = ceil(longest edge / maxEdge)). Rapier's capsule-vs-triangle contacts lose precision on
 * huge triangles (the ~2.5 km ground rectangle let the character sink 0.15–0.3 m into it).
 */
export function subdivideLargeTriangles(v: Float32Array, idx: Uint32Array, maxEdge: number): { vertices: Float32Array; indices: Uint32Array } {
  const outV: number[] = [];
  const outI: number[] = [];
  let next = v.length / 3;
  const keep = new Uint32Array(idx.length);
  let kept = 0;
  const max2 = maxEdge * maxEdge;
  for (let t = 0; t < idx.length; t += 3) {
    const ia = idx[t]!, ib = idx[t + 1]!, ic = idx[t + 2]!;
    // most triangles are small: compare squared edge lengths before building anything
    if (edge2(v, ia, ib) <= max2 && edge2(v, ib, ic) <= max2 && edge2(v, ic, ia) <= max2) {
      keep[kept++] = ia; keep[kept++] = ib; keep[kept++] = ic;
      continue;
    }
    const a = [v[3 * ia]!, v[3 * ia + 1]!, v[3 * ia + 2]!];
    const b = [v[3 * ib]!, v[3 * ib + 1]!, v[3 * ib + 2]!];
    const c = [v[3 * ic]!, v[3 * ic + 1]!, v[3 * ic + 2]!];
    const d = (p: number[], q: number[]) => Math.hypot(p[0]! - q[0]!, p[1]! - q[1]!, p[2]! - q[2]!);
    const n = Math.ceil(Math.max(d(a, b), d(b, c), d(c, a)) / maxEdge);
    if (n <= 1) {
      keep[kept++] = ia; keep[kept++] = ib; keep[kept++] = ic;
      continue;
    }
    // Grid point (i, j) = a + (b − a)·i/n + (c − a)·j/n, for i + j ≤ n.
    const row: number[][] = [];
    for (let i = 0; i <= n; i++) {
      row.push([]);
      for (let j = 0; j <= n - i; j++) {
        for (let k = 0; k < 3; k++) outV.push(a[k]! + ((b[k]! - a[k]!) * i) / n + ((c[k]! - a[k]!) * j) / n);
        row[i]!.push(next++);
      }
    }
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n - i; j++) {
        outI.push(row[i]![j]!, row[i + 1]![j]!, row[i]![j + 1]!); // same winding as (a, b, c)
        if (j < n - i - 1) outI.push(row[i + 1]![j]!, row[i + 1]![j + 1]!, row[i]![j + 1]!);
      }
    }
  }
  if (outI.length === 0) return { vertices: v, indices: idx };
  const vertices = new Float32Array(v.length + outV.length);
  vertices.set(v);
  vertices.set(outV, v.length);
  const indices = new Uint32Array(kept + outI.length);
  indices.set(keep.subarray(0, kept));
  indices.set(outI, kept);
  return { vertices, indices };
}

/** Squared distance between vertices p and q of v. */
function edge2(v: Float32Array, p: number, q: number): number {
  const dx = v[3 * p]! - v[3 * q]!, dy = v[3 * p + 1]! - v[3 * q + 1]!, dz = v[3 * p + 2]! - v[3 * q + 2]!;
  return dx * dx + dy * dy + dz * dz;
}

/**
 * m: how far a collision triangle can reach beyond the square of the piece (and so of the chunk) that holds it.
 * Triangles go by their centroid (tileTriangles), and after subdivideLargeTriangles no edge is longer than
 * maxTriangleEdge (L): a corner lies two thirds of a median from the centroid, and a median is at most L
 * (m_a = ½√(2b² + 2c² − a²) ≤ ½√(4L²)), so 2L/3 (21.3 m; the equilateral triangle's L/√3 = 18.5 m is not the worst).
 */
export const TRIANGLE_REACH = (2 * TUNING.world.maxTriangleEdge) / 3;

/** The city's collision mesh prepared for colliders: vertices (after subdivision) and the pieces indexing them. */
export type Prepared = { vertices: Float32Array; pieces: Piece[] };

/**
 * prepareCollision as a generator that pauses (yields) between its stages and every few 10k triangles while tiling, for
 * time-sliced building (the client). 1 cm quantisation leaves ~900 zero-area triangles (coincident or collinear
 * corners); they make contact normals undefined, so they go. Large triangles are split before tiling, so every piece
 * lands in the tile it lies in.
 */
export function* prepareCollisionSteps(vertices: Float32Array, indices: Uint32Array): Generator<void, Prepared> {
  const fine = subdivideLargeTriangles(vertices, dropZeroAreaTriangles(vertices, indices), TUNING.world.maxTriangleEdge);
  yield;
  const tiles = yield* tileSteps(fine.vertices, fine.indices, COLLISION_TILE);
  return { vertices: fine.vertices, pieces: splitDenseTiles(fine.vertices, tiles, COLLISION_TILE, MAX_PIECE_TRIANGLES) };
}

/** The collision preparation in one go: exactly what createPhysicsWorld builds its colliders from. */
export function prepareCollision(vertices: Float32Array, indices: Uint32Array): Prepared {
  const steps = prepareCollisionSteps(vertices, indices);
  for (;;) {
    const r = steps.next();
    if (r.done) return r.value;
  }
}

/**
 * The pieces whose 100 m tile lies in chunk (ix, iz) (CHUNK_SIZE squares, a chunk holds whole tiles; a piece is a
 * sub-square of its tile, so its x0/z0 decide), with the vertices compacted to those they use and idx renumbered.
 * Every piece belongs to exactly one chunk.
 */
export function chunkPieces(prepared: Prepared, ix: number, iz: number): Prepared {
  const mine = prepared.pieces.filter((p) => Math.floor(p.x0 / CHUNK_SIZE) === ix && Math.floor(p.z0 / CHUNK_SIZE) === iz);
  const scratch = new Int32Array(prepared.vertices.length / 3).fill(-1);
  const used: number[] = [];
  const pieces = mine.map((p): Piece => {
    const idx = new Uint32Array(p.idx.length);
    for (let k = 0; k < idx.length; k++) {
      const i = p.idx[k]!;
      let j = scratch[i]!;
      if (j < 0) {
        j = scratch[i] = used.length;
        used.push(i);
      }
      idx[k] = j;
    }
    return { x0: p.x0, z0: p.z0, size: p.size, idx };
  });
  const vertices = new Float32Array(3 * used.length);
  used.forEach((i, j) => vertices.set(prepared.vertices.subarray(3 * i, 3 * i + 3), 3 * j));
  return { vertices, pieces };
}
