import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { beginWorldWrite, buildWorldIndex, contentHash, FULL_RUN_FILES, OLD_FORMAT_FILES, writeWorldIndex } from './worldindex.js';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'worldindex-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe('world index', () => {
  it('lists every file except index.json, sorted by name, with size and hash', async () => {
    await writeFile(join(dir, 'b.glb'), 'bb');
    await writeFile(join(dir, 'a.bin'), 'a');
    await writeFile(join(dir, 'index.json'), 'old');
    await writeFile(join(dir, '.DS_Store'), 'x');
    const index = await buildWorldIndex(dir);
    expect(Object.keys(index.files)).toEqual(['a.bin', 'b.glb']);
    expect(index.files['a.bin']).toEqual({ hash: contentHash(Buffer.from('a')), bytes: 1 });
    expect(contentHash(Buffer.from('a'))).toMatch(/^[0-9a-f]{32}$/);
  });

  it('writeWorldIndex is byte-identical for the same content and changes when one file changes at the same size', async () => {
    await writeFile(join(dir, 'b.glb'), 'bb');
    await writeFile(join(dir, 'a.bin'), 'a');
    await writeWorldIndex(dir);
    const first = await readFile(join(dir, 'index.json'));
    await writeWorldIndex(dir);
    expect((await readFile(join(dir, 'index.json'))).equals(first)).toBe(true);
    await writeFile(join(dir, 'b.glb'), 'bc');
    await writeWorldIndex(dir);
    expect((await readFile(join(dir, 'index.json'))).equals(first)).toBe(false);
  });

  it('rejects sub-directories', async () => {
    await mkdir(join(dir, 'sub'));
    await expect(buildWorldIndex(dir)).rejects.toThrow(/flat/);
  });

  it.each(['manifest.json.br', 'manifest.json.gz'])('rejects a built dist/world (%s)', async (name) => {
    await writeFile(join(dir, 'manifest.json'), '{}');
    await writeFile(join(dir, name), 'x');
    await expect(buildWorldIndex(dir)).rejects.toThrow(/dist\/world/);
  });
});

describe('beginWorldWrite', () => {
  it('removes index.json and the files matching the pattern, keeps everything else, and creates a missing folder', async () => {
    for (const f of ['index.json', 'manifest.json', 'sim_0_0.bin', 'chunk_0_0.glb', 'model_dom.glb', 'transit_1_2.glb', 'bike_1.glb']) await writeFile(join(dir, f), 'x');
    await beginWorldWrite(dir, /^(chunk|model|transit)_.*\.glb$/);
    expect((await readdir(dir)).sort()).toEqual(['bike_1.glb', 'manifest.json', 'sim_0_0.bin']);
    // a folder without an index (or not there at all) is fine
    await beginWorldWrite(dir, /^transit_.*\.glb$/);
    await beginWorldWrite(join(dir, 'new', 'world'), /^transit_.*\.glb$/);
    expect(await readdir(join(dir, 'new', 'world'))).toEqual([]);
  });

  it('the full run removes the sim tiles, objects files, map tiles and GLBs (their set changes with the world) and every file of the old format', async () => {
    const files = ['index.json', 'manifest.json', 'map_0_-1.json', 'map_overview.json', 'sim_0_0.bin', 'sim_-3_12.bin', 'obj_0_0.bin', 'obj_-3_12.bin', 'chunk_-1_2.glb', 'model_dom.glb', 'transit_1_2.glb',
      'bike_1.glb', 'car_heli.glb', 'rack_hoop.glb', 'character_man.glb', 'roadgraph.json', 'notes.txt', ...OLD_FORMAT_FILES];
    for (const f of files) await writeFile(join(dir, f), 'x');
    await beginWorldWrite(dir, FULL_RUN_FILES);
    expect((await readdir(dir)).sort()).toEqual(['bike_1.glb', 'car_heli.glb', 'character_man.glb', 'manifest.json', 'notes.txt', 'rack_hoop.glb', 'roadgraph.json']);
    expect([...OLD_FORMAT_FILES].sort()).toEqual(['collision.bin', 'manifest3.json', 'map.json', 'terrain.bin', 'transit-collision.bin']);
    // (exact names only: a file that merely contains one is kept)
    for (const f of ['old-terrain.bin', 'collision.bin.bak', 'xmap.json', 'obj_0_0.bin.bak', 'xobj_0_0.bin', 'obj_a_0.bin', 'obj_0_0_0.bin']) expect(FULL_RUN_FILES.test(f), f).toBe(false);
  });
});
