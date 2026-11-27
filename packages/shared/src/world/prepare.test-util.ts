/** A synthetic city mesh over several chunks (test code only): flat 25 m grid, a dense patch, a zero-area and a huge triangle. */
export function syntheticMesh(): { vertices: Float32Array; indices: Uint32Array } {
  const v: number[] = [];
  const idx: number[] = [];
  const grid = (x0: number, z0: number, n: number, cell: number) => {
    const base = v.length / 3;
    for (let i = 0; i <= n; i++) for (let j = 0; j <= n; j++) v.push(x0 + i * cell, 0, z0 + j * cell);
    const at = (i: number, j: number) => base + i * (n + 1) + j;
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) idx.push(at(i, j), at(i, j + 1), at(i + 1, j), at(i + 1, j), at(i, j + 1), at(i + 1, j + 1));
  };
  grid(-100, -100, 24, 25); // 600 m square across chunk lines at x/z = 0, 200, 400 (triangle centroids also fall on them)
  grid(210, 210, 40, 1); // dense patch: 3200 triangles in one 100 m tile, gets split
  const b = v.length / 3;
  v.push(0, 1, 0, 0, 1, 0, 5, 1, 5, 700, 2, 700, 900, 2, 700, 700, 2, 900);
  idx.push(b, b + 1, b + 2, b + 3, b + 4, b + 5); // zero-area triangle, and one huge one
  return { vertices: new Float32Array(v), indices: new Uint32Array(idx) };
}
