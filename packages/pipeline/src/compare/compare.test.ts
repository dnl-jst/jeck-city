import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeObjTile, encodeSimTile, type SimTile, type TerrainGrid } from '@nn/shared';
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
    const m = { version: 3, chunks: [{ key: '0_0' }], spawn: { x: 1, y: 0, z: 2, heading: 0 }, models: [] };
    await worlds({ 'manifest.json': JSON.stringify(m) }, { 'manifest.json': JSON.stringify({ ...m, spawn: { x: 1, y: 0, z: 3, heading: 0 } }) });
    const r = await compareWorlds(a, b);
    expect(r.diffs).toHaveLength(1);
    expect(r.diffs[0]!.kind).toBe('different');
    expect(r.diffs[0]!.detail).toContain('spawn');
    expect(r.diffs[0]!.detail).not.toContain('chunks');
    expect(r.diffs[0]!.detail).not.toContain('models');
  });

  it('explains a sim tile difference by section: terrain heights, collision counts, object counts', async () => {
    const tile = (h: number, bikes: number, lift: number): SimTile => ({
      ix: 1, iz: -2, terrain: { ...grid([1, 2, 3, h]), x0: 192, z0: -408 },
      pieces: [{ x0: 200, z0: -400, size: 100, idx: Uint32Array.from([0, 1, 2]) }], vertices: Float32Array.from([200, 1, -400, 201, 1, -400, 200, 1 + lift, -399]),
      objects: { lamps: [], trees: [], parked: [], racks: [], shops: [], tramStops: [], bikes: Array.from({ length: bikes }, (_, i) => ({ x: 200 + i, y: 1, z: -400, heading: 0, type: 0, color: 1, down: false })) },
    });
    const sa = new Uint8Array(encodeSimTile(tile(4, 2, 0))), sb = new Uint8Array(encodeSimTile(tile(4.05, 3, 0.5)));
    await worlds({ 'sim_1_-2.bin': sa, 'manifest.json': JSON.stringify({ version: 3, chunks: [1] }) }, { 'sim_1_-2.bin': sb, 'manifest.json': JSON.stringify({ version: 3, chunks: [2] }) });
    const r = await compareWorlds(a, b);
    expect(r.diffs).toEqual([
      { name: 'manifest.json', kind: 'different', detail: 'top-level keys differ: chunks' },
      { name: 'sim_1_-2.bin', kind: 'different', detail: 'terrain: 1 heights differ, max 5 cm; collision: same counts (1 triangles, 3 vertices, 1 pieces), contents differ; bikes: A 2, B 3' },
    ]);
  });

  it('explains an objects file difference by object kind; a stage 2 tile is named as such', async () => {
    const lamp = (x: number) => ({ x, y: 1, z: -400 });
    const objs = (lamps: number[], trees: number) => ({ lamps: lamps.map(lamp), trees: Array.from({ length: trees }, (_, i) => lamp(i)), parked: [], bikes: [], racks: [], shops: [], tramStops: [] });
    const oldTile = new Uint8Array(encodeSimTile({ ix: 0, iz: 0, terrain: grid([1, 2, 3, 4]), pieces: [], vertices: new Float32Array(0), objects: objs([], 0) }));
    new DataView(oldTile.buffer).setUint32(4, 1, true);
    await worlds(
      { 'obj_1_-2.bin': new Uint8Array(encodeObjTile(1, -2, objs([200, 201], 1))), 'sim_0_0.bin': oldTile },
      { 'obj_1_-2.bin': new Uint8Array(encodeObjTile(1, -2, objs([200, 202], 3))), 'sim_0_0.bin': new Uint8Array(encodeSimTile({ ix: 0, iz: 0, terrain: grid([1, 2, 3, 5]), pieces: [], vertices: new Float32Array(0), objects: objs([], 0) })) },
    );
    const r = await compareWorlds(a, b);
    expect(r.diffs).toEqual([
      { name: 'obj_1_-2.bin', kind: 'different', detail: 'lamps: 2, contents differ; trees: A 1, B 3' },
      { name: 'sim_0_0.bin', kind: 'different', detail: '(could not compare the contents: sim_0_0.bin: sim tile format version 1; this build reads version 2 only (rebuild the world))' },
    ]);
  });
});
