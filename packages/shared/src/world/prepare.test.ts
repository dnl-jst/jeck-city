import { describe, expect, test } from 'vitest';
import { CHUNK_SIZE } from '../assets/manifest';
import { chunkPieces, prepareCollision, prepareCollisionSteps, TRIANGLE_REACH } from './prepare';
import { syntheticMesh } from './prepare.test-util';

/** A piece's triangles as corner coordinates, order-independent. */
const tris = (v: Float32Array, idx: Uint32Array): string[] =>
  Array.from({ length: idx.length / 3 }, (_, k) => [0, 1, 2].map((c) => [...v.subarray(3 * idx[3 * k + c]!, 3 * idx[3 * k + c]! + 3)].join(',')).join(' ')).sort();

describe('prepareCollision', () => {
  const m = syntheticMesh();
  const prep = prepareCollision(m.vertices, m.indices);

  test('same pieces as the stepped variant', () => {
    const g = prepareCollisionSteps(m.vertices, m.indices);
    let r = g.next();
    while (!r.done) r = g.next();
    expect(r.value.pieces.map((p) => p.idx.length / 3)).toEqual(prep.pieces.map((p) => p.idx.length / 3));
  });

  test('chunkPieces over all chunks is the pieces, nothing twice, nothing lost', () => {
    const keys = new Set(prep.pieces.map((p) => `${Math.floor(p.x0 / CHUNK_SIZE)},${Math.floor(p.z0 / CHUNK_SIZE)}`));
    expect(keys.size).toBeGreaterThan(4);
    const all: string[] = [];
    let count = 0;
    for (const k of keys) {
      const [ix, iz] = k.split(',').map(Number) as [number, number];
      const c = chunkPieces(prep, ix, iz);
      count += c.pieces.length;
      expect(c.vertices.length / 3).toBeLessThanOrEqual(c.pieces.reduce((s, p) => s + p.idx.length, 0)); // compacted
      for (const p of c.pieces) all.push(...tris(c.vertices, p.idx));
    }
    expect(count).toBe(prep.pieces.length);
    expect(all.sort()).toEqual(prep.pieces.flatMap((p) => tris(prep.vertices, p.idx)).sort());
  });

  test('a chunk without pieces is empty', () => {
    const c = chunkPieces(prep, 99, 99);
    expect(c.pieces).toEqual([]);
    expect(c.vertices.length).toBe(0);
  });

  test('a triangle whose centroid lies on a chunk line goes to one chunk', () => {
    // centroid exactly (200, 0, 50): x = 200 is the line between chunk 0 and 1
    const v = new Float32Array([190, 0, 40, 200, 0, 60, 210, 0, 50]);
    const p = prepareCollision(v, new Uint32Array([0, 1, 2]));
    const hits = [0, 1].map((ix) => chunkPieces(p, ix, 0).pieces.length);
    expect(hits).toEqual([0, 1]);
  });
});

test('TRIANGLE_REACH: no corner of a chunk\'s collision lies further out of its square; a thin triangle comes close to it', () => {
  // a sliver: one corner 21.2 m past x = 200, the other two just before it, all edges < 32 m (not subdivided)
  const sliver = [221.2, 0, 50, 189.3, 0, 50.1, 189.3, 0, 49.9];
  // and large random triangles (subdivided first), seeded
  let a = 7;
  const rnd = () => ((a = (a * 1103515245 + 12345) % 2147483648) / 2147483648);
  const big: number[] = [];
  for (let k = 0; k < 200; k++) for (let c = 0; c < 3; c++) big.push(-300 + 600 * rnd(), 10 * rnd(), -300 + 600 * rnd());
  const v = new Float32Array([...sliver, ...big]);
  const prep = prepareCollision(v, Uint32Array.from({ length: v.length / 3 }, (_, i) => i));
  let worst = 0;
  for (let ix = -2; ix <= 2; ix++) {
    for (let iz = -2; iz <= 2; iz++) {
      const c = chunkPieces(prep, ix, iz);
      for (let i = 0; i < c.vertices.length; i += 3) {
        const x = c.vertices[i]!, z = c.vertices[i + 2]!;
        const dx = Math.max(ix * CHUNK_SIZE - x, 0, x - (ix + 1) * CHUNK_SIZE), dz = Math.max(iz * CHUNK_SIZE - z, 0, z - (iz + 1) * CHUNK_SIZE);
        worst = Math.max(worst, Math.hypot(dx, dz));
      }
    }
  }
  expect(worst).toBeGreaterThan(21);
  expect(worst).toBeLessThanOrEqual(TRIANGLE_REACH + 1e-3);
});
