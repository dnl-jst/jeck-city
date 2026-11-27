import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeSimTile, encodeTerrain, type SimTile, type TerrainGrid } from '@nn/shared';
import { writeWorldIndex } from '../worldindex.js';
import { compareWorlds } from './compare.js';

let a: string;
let b: string;
beforeEach(async () => {
  a = await mkdtemp(join(tmpdir(), 'compare-a-'));
  b = await mkdtemp(join(tmpdir(), 'compare-b-'));
});
afterEach(async () => {
  await rm(a, { recursive: true, force: true });
  await rm(b, { recursive: true, force: true });
});

/** Writes the same files into both folders, then `changes` into b only, and indexes both. */
async function worlds(files: Record<string, string | Uint8Array>, changes: Record<string, string | Uint8Array | null> = {}): Promise<void> {
  for (const [name, data] of Object.entries(files)) {
    await writeFile(join(a, name), data);
    if (!(name in changes)) await writeFile(join(b, name), data);
  }
  for (const [name, data] of Object.entries(changes)) if (data !== null) await writeFile(join(b, name), data);
  await writeWorldIndex(a);
  await writeWorldIndex(b);
}

const grid = (heights: number[]): TerrainGrid => ({ x0: -1, z0: -2, cols: 2, rows: 2, datum: 40, heights: Float32Array.from(heights) });

describe('compareWorlds', () => {
  it('two folders with identical files are the same and share the world hash', async () => {
    await worlds({ 'a.bin': 'a', 'chunk_0_0.glb': 'glb' });
    const r = await compareWorlds(a, b);
    expect(r.same).toBe(true);
    expect(r.diffs).toEqual([]);
    expect(r.worldHashA).toMatch(/^[0-9a-f]{12}$/);
    expect(r.worldHashB).toBe(r.worldHashA);
  });

  it('reports a file present on one side only', async () => {
    await worlds({ 'a.bin': 'a', 'only-a.bin': 'x' }, { 'only-a.bin': null, 'only-b.bin': 'y' });
    const r = await compareWorlds(a, b);
    expect(r.same).toBe(false);
    expect(r.worldHashA).not.toBe(r.worldHashB);
    expect(r.diffs).toEqual([
      { name: 'only-a.bin', kind: 'missing-b' },
      { name: 'only-b.bin', kind: 'missing-a' },
    ]);
  });

  it('reports a changed file as different', async () => {
    await worlds({ 'a.bin': 'a', 'b.bin': 'bb' }, { 'b.bin': 'bc' });
    const r = await compareWorlds(a, b);
    expect(r.same).toBe(false);
    expect(r.diffs.map((d) => [d.name, d.kind])).toEqual([['b.bin', 'different']]);
  });

  it('explains a terrain.bin difference: one height 3 cm off → "1 heights differ, max 3 cm"', async () => {
    const ta = new Uint8Array(encodeTerrain(grid([1, 2, 3, 4])));
    const tb = new Uint8Array(encodeTerrain(grid([1, 2, 3.03, 4])));
    await worlds({ 'terrain.bin': ta }, { 'terrain.bin': tb });
    const r = await compareWorlds(a, b);
    expect(r.diffs).toEqual([{ name: 'terrain.bin', kind: 'different', detail: '1 heights differ, max 3 cm' }]);
  });

  it('hashes the files on disk: a file changed after index.json was written is different', async () => {
    await worlds({ 'a.bin': 'a', 'b.bin': 'bb' });
    await writeFile(join(b, 'b.bin'), 'bc'); // index.json of b still lists the old hash
    const r = await compareWorlds(a, b);
    expect(r.same).toBe(false);
    expect(r.worldHashA).toBe(r.worldHashB); // the stored indexes are still equal
    expect(r.diffs).toContainEqual({ name: 'b.bin', kind: 'different' });
    expect(r.diffs).toContainEqual({ name: 'index.json', kind: 'different', detail: 'stored index.json does not match the files on disk (side B)' });
  });

  it('sees a file on disk that the stored index does not list', async () => {
    await worlds({ 'a.bin': 'a' });
    await writeFile(join(a, 'extra.bin'), 'x');
    const r = await compareWorlds(a, b);
    expect(r.same).toBe(false);
    expect(r.diffs).toContainEqual({ name: 'extra.bin', kind: 'missing-b' });
    expect(r.diffs).toContainEqual({ name: 'index.json', kind: 'different', detail: 'stored index.json does not match the files on disk (side A)' });
  });

  it('a folder without index.json (an aborted run) is a difference, not an exception', async () => {
    await worlds({ 'a.bin': 'a' });
    await rm(join(b, 'index.json'));
    const r = await compareWorlds(a, b);
    expect(r.same).toBe(false);
    expect(r.worldHashB).toBe('none');
    expect(r.diffs).toEqual([{ name: 'index.json', kind: 'missing-b', detail: 'no index.json on side B (aborted run?)' }]);
  });

  it('explains a manifest.json difference by top-level key', async () => {
    const m = { chunks: [{ key: '0_0' }], lamps: [{ x: 1, z: 2 }], shops: [] };
    await worlds({ 'manifest.json': JSON.stringify(m) }, { 'manifest.json': JSON.stringify({ ...m, lamps: [{ x: 1, z: 3 }] }) });
    const r = await compareWorlds(a, b);
    expect(r.diffs).toHaveLength(1);
    expect(r.diffs[0]!.kind).toBe('different');
    expect(r.diffs[0]!.detail).toContain('lamps');
    expect(r.diffs[0]!.detail).not.toContain('chunks');
    expect(r.diffs[0]!.detail).not.toContain('shops');
  });

  it('explains a sim tile difference by section: terrain heights, collision counts, object counts', async () => {
    const tile = (h: number, bikes: number, lift: number): SimTile => ({
      ix: 1, iz: -2, terrain: { ...grid([1, 2, 3, h]), x0: 192, z0: -408 },
      pieces: [{ x0: 200, z0: -400, size: 100, idx: Uint32Array.from([0, 1, 2]) }], vertices: Float32Array.from([200, 1, -400, 201, 1, -400, 200, 1 + lift, -399]),
      objects: { lamps: [], trees: [], parked: [], racks: [], shops: [], tramStops: [], bikes: Array.from({ length: bikes }, (_, i) => ({ x: 200 + i, y: 1, z: -400, heading: 0, type: 0, color: 1, down: false })) },
    });
    const sa = new Uint8Array(encodeSimTile(tile(4, 2, 0), 1)), sb = new Uint8Array(encodeSimTile(tile(4.05, 3, 0.5), 1));
    await worlds({ 'sim_1_-2.bin': sa, 'manifest3.json': JSON.stringify({ version: 3, chunks: [1] }) }, { 'sim_1_-2.bin': sb, 'manifest3.json': JSON.stringify({ version: 3, chunks: [2] }) });
    const r = await compareWorlds(a, b);
    expect(r.diffs).toEqual([
      { name: 'manifest3.json', kind: 'different', detail: 'top-level keys differ: chunks' },
      { name: 'sim_1_-2.bin', kind: 'different', detail: 'terrain: 1 heights differ, max 5 cm; collision: same counts (1 triangles, 3 vertices, 1 pieces), contents differ; bikes: A 2, B 3' },
    ]);
  });
});
