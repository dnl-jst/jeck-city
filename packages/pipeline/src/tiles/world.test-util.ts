import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeCollision, decodeTerrain, encodeCollision, type CollisionAsset, type TerrainGrid } from '@nn/shared';
import { TerrainFile, writeTerrainFile } from '../terrain/file.js';
import { heightAt } from '../terrain/height.js';
import type { PlannedObjects } from './objects.js';

// A small synthetic world for the tile tests (test code only, outside the code hash).

/**
 * Smooth terrain as a function of the world position, with a pit (30 m) at (300, 300) and a deeper one (12.34 m) at
 * (−150, −150): only a world that reaches beyond chunks 0..2 holds the deeper one, so its terrain's minimum is lower.
 */
export const terrainHeight = (x: number, z: number): number =>
  x === 300 && z === 300 ? 30 : x === -150 && z === -150 ? 12.34 : 40 + 3 * Math.sin(x / 37) * Math.cos(z / 23) + 0.004 * x - 0.003 * z;

export type SynthWorld = {
  file: TerrainFile;
  /** The whole terrain, decoded (the reference the tiles' windows are compared with). */
  grid: TerrainGrid;
  /** The city's collision on the 1 cm lattice (as the pipeline hands it to tileCollision). */
  collision: CollisionAsset;
  objects: PlannedObjects;
  glbs: Map<string, { file: string; bytes: number }>;
};

/** Mesh builder: triangles as vertex triples. */
class MeshBuilder {
  v: number[] = [];
  i: number[] = [];
  tri(a: number[], b: number[], c: number[]): void {
    const n = this.v.length / 3;
    this.v.push(...a, ...b, ...c);
    this.i.push(n, n + 1, n + 2);
  }
  /** A quad (two triangles) of corners a, b, c, d (counter-clockwise from above). */
  quad(a: number[], b: number[], c: number[], d: number[]): void {
    this.tri(a, c, b);
    this.tri(a, d, c);
  }
}

/**
 * Terrain over chunks [cx0, cx1] × [cz0, cz1] (one 1 m grid, written to `dir`), the city's collision and objects. The
 * content of chunks 0..2 × 0..2 is the same for every extent that covers them: a sidewalk 12 cm above the terrain
 * (2 m cells) along z = 250…262, a deck 1 m above the ground and one 5 m above it, a 90 m triangle across the chunk
 * line x = 400 (subdivided), a dense patch (split into pieces), objects on all of them and on a chunk line. Chunks
 * outside 0..2 get extra collision and objects of their own (so a larger world differs only there).
 */
export function synthWorld(dir: string, cx0: number, cz0: number, cx1: number, cz1: number): SynthWorld {
  const x0 = cx0 * 200, z0 = cz0 * 200, cols = (cx1 - cx0 + 1) * 200 + 1, rows = (cz1 - cz0 + 1) * 200 + 1;
  const path = join(dir, `t_${cx0}_${cz0}_${cx1}_${cz1}.bin`);
  const file = writeTerrainFile(path, { x0, z0, cols, rows, datum: 42 }, (r, out) => {
    for (let c = 0; c < cols; c++) out[c] = terrainHeight(x0 + c, z0 + r);
  });
  const buf = readFileSync(path);
  const grid = decodeTerrain(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
  const h = (x: number, z: number) => heightAt(grid, x, z); // (a plain grid: @nn/shared heightAt on it)

  const m = new MeshBuilder();
  // sidewalk following the terrain, 12 cm above it, across the chunk line x = 200
  for (let x = 150; x < 260; x += 2)
    for (let z = 250; z < 262; z += 2)
      m.quad([x, h(x, z) + 0.12, z], [x + 2, h(x + 2, z) + 0.12, z], [x + 2, h(x + 2, z + 2) + 0.12, z + 2], [x, h(x, z + 2) + 0.12, z + 2]);
  // a deck 1 m above the ground (bikes under 1.5 m above the terrain land on it) and one 5 m above it (out of reach)
  const low = h(330, 330) + 1, high = h(360, 360) + 5;
  m.quad([320, low, 320], [340, low, 320], [340, low, 340], [320, low, 340]);
  m.quad([350, high, 350], [370, high, 350], [370, high, 370], [350, high, 370]);
  // a large triangle across x = 400 (split into ≤ 32 m triangles by the preparation), 30 m up
  m.tri([360, 70, 100], [450, 70, 100], [400, 70, 170]);
  // a dense patch: 2 × 40 × 40 triangles of 1 m in one 100 m tile (split into pieces)
  for (let x = 110; x < 150; x++) for (let z = 410; z < 450; z++) m.quad([x, h(x, z), z], [x + 1, h(x + 1, z), z], [x + 1, h(x + 1, z + 1), z + 1], [x, h(x, z + 1), z + 1]);
  // outside chunks 0..2: a box roof in each extra chunk
  for (let ix = cx0; ix <= cx1; ix++)
    for (let iz = cz0; iz <= cz1; iz++) {
      if (ix >= 0 && ix <= 2 && iz >= 0 && iz <= 2) continue;
      const bx = ix * 200 + 90, bz = iz * 200 + 90, y = h(bx, bz) + 8;
      m.quad([bx, y, bz], [bx + 20, y, bz], [bx + 20, y, bz + 20], [bx, y, bz + 20]);
    }
  const raw: CollisionAsset = { vertices: new Float32Array(m.v), indices: new Uint32Array(m.i), boundary: new Float32Array() };
  const collision = decodeCollision(encodeCollision(raw));

  const objects: PlannedObjects = {
    lamps: [[200, 100], [199.99, 100], [123.45, 67.89], [255.5, 255.5], [330.3, 329.9], [599.99, 599.99]],
    trees: [[10.01, 20.02], [400, 400], [210.37, 590.11]],
    tramStops: [{ name: 'Mitte', x: 310.5, z: 290.25, heading: 1.234 }],
    shops: [{ x: 205.5, z: 251.25, label: 'Laden', type: 'bakery', buildingId: 'B1', sign: { x: 205.5, y: 44.1, z: 250.5, heading: 3.1, width: 2.4 } }, { x: 50, z: 50, label: 'Kiosk', type: 'kiosk' }],
    bikeRacks: [{ x: 201.25, z: 255.5, heading: 0.5, kind: 0 }, { x: 330.5, z: 330.5, heading: 0, kind: 1 }],
    bikes: [
      { x: 199.5, z: 256.25, heading: 0.3, type: 3, color: 0x2f5d3a }, // on the sidewalk (the spawn bike)
      { x: 331.25, z: 325.75, heading: 1.1, type: 0, color: 0xff0000 }, // on the low deck
      { x: 360.5, z: 361.5, heading: -2.2, type: 1, color: 0x00ff00 }, // under the high deck: on the terrain
      { x: 100.25, z: 500.75, heading: 2.9, type: 6, color: 0x0000ff, down: true }, // on bare terrain
      { x: 400.5, z: 120.25, heading: 0.1, type: 2, color: 0x123456 }, // under the large triangle (30 m up): terrain
    ],
    parked: [
      { x: 120.5, z: 130.25, heading: 0.75, color: 0xaabbcc, type: 1 },
      { x: 400, z: 210.5, heading: -1.5, color: 0x334455 }, // on the chunk line x = 400
      { x: 590.25, z: 10.75, heading: 3, color: 0x667788, type: 4 },
    ],
  };
  // outside chunks 0..2: one of each counted kind per extra chunk
  for (let ix = cx0; ix <= cx1; ix++)
    for (let iz = cz0; iz <= cz1; iz++) {
      if (ix >= 0 && ix <= 2 && iz >= 0 && iz <= 2) continue;
      const bx = ix * 200 + 50, bz = iz * 200 + 50;
      objects.lamps.push([bx, bz]);
      objects.parked.push({ x: bx + 10, z: bz, heading: 0, color: 1, type: 0 });
      objects.bikes.push({ x: bx + 45, z: bz + 45, heading: 0, type: 0, color: 2 }); // on the box roof's footprint, 8 m below it
    }

  const glbs = new Map<string, { file: string; bytes: number }>();
  for (let ix = cx0; ix <= cx1; ix++)
    for (let iz = cz0; iz <= cz1; iz++) if (!(ix === 2 && iz === 0)) glbs.set(`${ix}_${iz}`, { file: `chunk_${ix}_${iz}.glb`, bytes: 1000 + ix * 7 + iz });
  return { file, grid, collision, objects, glbs };
}
