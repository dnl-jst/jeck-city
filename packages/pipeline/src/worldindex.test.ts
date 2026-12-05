import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TEMP_FILE } from './build/notes.js';
import { isServerWorldFile } from '@nn/shared';
import { beginWorldWrite, buildWorldIndex, contentHash, finishWorldWrite, FULL_RUN_FILES, OLD_FORMAT_FILES, PIPELINE_FILES, removeClientFiles, writeWorldIndex } from './worldindex.js';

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

describe('beginWorldWrite and finishWorldWrite', () => {
  it('beginWorldWrite removes only index.json (the files of the previous run stay) and creates a missing folder', async () => {
    for (const f of ['index.json', 'manifest.json', 'sim_0_0.bin', 'chunk_0_0.glb', 'model_dom.glb', 'transit_1_2.glb', 'bike_1.glb']) await writeFile(join(dir, f), 'x');
    await beginWorldWrite(dir);
    expect((await readdir(dir)).sort()).toEqual(['bike_1.glb', 'chunk_0_0.glb', 'manifest.json', 'model_dom.glb', 'sim_0_0.bin', 'transit_1_2.glb']);
    // a folder without an index (or not there at all) is fine
    await beginWorldWrite(dir);
    await beginWorldWrite(join(dir, 'new', 'world'));
    expect(await readdir(join(dir, 'new', 'world'))).toEqual([]);
  });

  it('finishWorldWrite removes the chunk, model, map files the run did not produce, every file of the old format and the temp files', async () => {
    const files = ['manifest.json', 'map_0_-1.json', 'map_1_-1.json', 'map_overview.json', 'sim_0_0.bin', 'sim_-3_12.bin', 'obj_0_0.bin', 'obj_-3_12.bin', 'chunk_-1_2.glb', 'chunk_0_0.glb',
      'model_dom.glb', 'model_old.glb', 'transit_1_2.glb', 'bike_1.glb', 'car_heli.glb', 'rack_hoop.glb', 'character_man.glb', 'roadgraph.json', 'notes.txt', '.chunk_0_0.glb.0a1b2c3d.part',
      '.keep.part', ...OLD_FORMAT_FILES];
    for (const f of files) await writeFile(join(dir, f), 'x');
    const produced = new Set(['map_0_-1.json', 'map_overview.json', 'sim_0_0.bin', 'obj_0_0.bin', 'chunk_0_0.glb', 'model_dom.glb', 'transit_1_2.glb']);
    const removed = await finishWorldWrite(dir, FULL_RUN_FILES, produced, TEMP_FILE);
    expect((await readdir(dir)).sort()).toEqual(['.keep.part', 'bike_1.glb', 'car_heli.glb', 'character_man.glb', 'chunk_0_0.glb', 'manifest.json', 'map_0_-1.json', 'map_overview.json',
      'model_dom.glb', 'notes.txt', 'obj_0_0.bin', 'rack_hoop.glb', 'roadgraph.json', 'sim_0_0.bin', 'transit_1_2.glb']);
    expect(removed).toEqual(['.chunk_0_0.glb.0a1b2c3d.part', 'chunk_-1_2.glb', 'collision.bin', 'manifest3.json', 'map.json', 'map_1_-1.json', 'model_old.glb', 'obj_-3_12.bin', 'sim_-3_12.bin', 'terrain.bin', 'transit-collision.bin']);
    expect([...OLD_FORMAT_FILES].sort()).toEqual(['collision.bin', 'manifest3.json', 'map.json', 'terrain.bin', 'transit-collision.bin']);
    // (exact names only: a file that merely contains one is kept)
    for (const f of ['old-terrain.bin', 'collision.bin.bak', 'xmap.json', 'obj_0_0.bin.bak', 'xobj_0_0.bin', 'obj_a_0.bin', 'obj_0_0_0.bin']) expect(FULL_RUN_FILES.test(f), f).toBe(false);
    for (const f of ['chunk_0_0.glb.0a1b2c3d.part', '.chunk_0_0.glb.0a1b2c3.part', '.x.0A1B2C3D.part', '.keep.part']) expect(TEMP_FILE.test(f), f).toBe(false);
  });
});

describe('removeClientFiles (after a bucket run)', () => {
  it('keeps index.json, the manifest and the sim tiles, removes every other file a run writes, and nothing else', async () => {
    const server = ['index.json', 'manifest.json', 'sim_0_0.bin', 'sim_-3_12.bin'];
    const client = ['chunk_0_0.glb', 'obj_0_0.bin', 'model_dom.glb', 'transit_1_2.glb', 'map_0_0.json', 'map_overview.json', 'roadgraph.json',
      'bike_cargo.glb', 'rack_hoop.glb', 'character_a.glb', 'car_taxi.glb', 'car_taxi_lod.glb', 'terrain.bin'];
    const other = ['README.txt', 'manifest.json.bak', '.chunk_0_0.glb.0badcafe.part', 'sim_0_0.bin.br'];
    for (const n of [...server, ...client, ...other]) await writeFile(join(dir, n), n);
    expect(await removeClientFiles(dir, PIPELINE_FILES, isServerWorldFile)).toEqual([...client].sort());
    expect((await readdir(dir)).sort()).toEqual([...server, ...other].sort());
  });
});
