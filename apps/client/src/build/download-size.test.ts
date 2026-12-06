import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { constants, gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { estimatedGzip, measureDownload, startWorldFiles } from './download-size';

describe('startWorldFiles', () => {
  // the manifest: spawn in chunk 0_0; 1_0 is 100 m (sim) / 200 m (centre) away, 2_0 300 m / 400 m (drawn, not
  // simulated: its objects file comes for its objects, not its sim tile), 3_0 500 m / 600 m (drawn, no objects file),
  // 9_9 far
  const chunk = (ix: number, iz: number, glb: boolean, obj = true) => ({
    key: `${ix}_${iz}`, ix, iz, glb: glb ? { file: `chunk_${ix}_${iz}.glb` } : null, sim: { file: `sim_${ix}_${iz}.bin` }, obj: obj ? { file: `obj_${ix}_${iz}.bin` } : null,
  });
  const manifest = {
    chunkSize: 200,
    spawn: { x: 100, z: 100 },
    chunks: [chunk(0, 0, true), chunk(1, 0, false), chunk(2, 0, true), chunk(3, 0, true, false), chunk(9, 9, true)],
    models: [
      { chunk: '0_0', file: 'model_near.glb' },
      { chunk: '9_9', file: 'model_far.glb' },
    ],
    mapTiles: { size: 1000, tiles: [{ key: '0_0', file: 'map_0_0.json' }, { key: '1_1', file: 'map_1_1.json' }, { key: '-1_0', file: 'map_-1_0.json' }], overview: { file: 'map_overview.json' } },
  };

  it('takes the chunks near the spawn (drawn, with their objects files, and simulated, with their sim tiles), their models, the map overview and tiles around the spawn and every file not streamed by chunk', () => {
    const files = [
      'manifest.json', 'index.json', 'car_x.glb', 'chunk_0_0.glb', 'chunk_9_9.glb', 'model_near.glb', 'model_far.glb', 'chunk_2_0.glb', 'chunk_3_0.glb',
      'sim_0_0.bin', 'sim_1_0.bin', 'sim_2_0.bin', 'sim_3_0.bin', 'sim_9_9.bin', 'obj_0_0.bin', 'obj_1_0.bin', 'obj_2_0.bin', 'obj_9_9.bin',
      'map_0_0.json', 'map_1_1.json', 'map_-1_0.json', 'map_overview.json',
    ];
    expect([...startWorldFiles(manifest, files)].sort()).toEqual([
      // map tiles: those the ±400 m square around the spawn touches (0_0 and -1_0), not 1_1
      'car_x.glb', 'chunk_0_0.glb', 'chunk_2_0.glb', 'chunk_3_0.glb', 'index.json', 'manifest.json', 'map_-1_0.json', 'map_0_0.json', 'map_overview.json', 'model_near.glb',
      'obj_2_0.bin', 'sim_0_0.bin', 'sim_1_0.bin',
    ]);
  });
});

describe('measureDownload', () => {
  const gz = (b: Buffer) => Math.min(b.length, gzipSync(b, { level: constants.Z_BEST_SPEED }).length);
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'download-size-')); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  /** A tiny world (spawn in 0_0; 9_9 far away) plus a non-world file, with its index.json; returns the files' bytes. */
  async function world(): Promise<Map<string, Buffer>> {
    const chunk = (ix: number, iz: number) => ({ key: `${ix}_${iz}`, ix, iz, glb: { file: `chunk_${ix}_${iz}.glb` }, sim: { file: `sim_${ix}_${iz}.bin` }, obj: { file: `obj_${ix}_${iz}.bin` } });
    const manifest = { chunkSize: 200, spawn: { x: 100, z: 100 }, chunks: [chunk(0, 0), chunk(9, 9)], models: [], mapTiles: { size: 1000, tiles: [{ key: '0_0', file: 'map_0_0.json' }], overview: { file: 'map_overview.json' } } };
    const noise = (n: number, seed: number) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 7919 + seed * 104729) % 251));
    const files = new Map<string, Buffer>([
      ['manifest.json', Buffer.from(JSON.stringify(manifest))],
      ['chunk_0_0.glb', noise(5000, 1)], ['chunk_9_9.glb', noise(7000, 2)], ['sim_0_0.bin', Buffer.alloc(3000, 1)], ['sim_9_9.bin', Buffer.alloc(2000, 2)],
      ['obj_0_0.bin', noise(300, 3)], ['obj_9_9.bin', noise(200, 4)], ['map_0_0.json', Buffer.from('{"roads":[]}'.repeat(200))],
      ['map_overview.json', Buffer.from('{"x":1}'.repeat(100))], ['car_a.glb', noise(4000, 5)], ['roadgraph.json', Buffer.from('{"nodes":[]}'.repeat(300))],
    ]);
    await mkdir(join(root, 'world'), { recursive: true });
    await mkdir(join(root, 'audio'), { recursive: true });
    for (const [n, b] of files) await writeFile(join(root, 'world', n), b);
    const index = { version: 1, files: Object.fromEntries([...files].sort(([a], [b]) => (a < b ? -1 : 1)).map(([n, b]) => [n, { hash: '0'.repeat(32), bytes: b.length }])) };
    files.set('index.json', Buffer.from(JSON.stringify(index)));
    await writeFile(join(root, 'world', 'index.json'), files.get('index.json')!);
    await writeFile(join(root, 'audio', 'a.ogg'), noise(1000, 6));
    return files;
  }
  const START = ['manifest.json', 'index.json', 'chunk_0_0.glb', 'sim_0_0.bin', 'map_0_0.json', 'map_overview.json', 'car_a.glb', 'roadgraph.json'];

  it('a complete local world: every file measured (gzip level 1 per file, at most its size), the index changes nothing', async () => {
    const files = await world();
    const audio = gz(await readFile(join(root, 'audio', 'a.ogg')));
    let start = audio, total = audio;
    for (const [n, b] of files) {
      total += gz(b);
      if (START.includes(n)) start += gz(b);
    }
    expect(await measureDownload(root, join(root, 'cache.json'))).toEqual({ start, total });
  });

  it('a server-only folder (a bucket build): the files missing locally count with the estimate from their index size', async () => {
    const files = await world();
    const server = ['index.json', 'manifest.json', 'sim_0_0.bin', 'sim_9_9.bin'];
    for (const n of files.keys()) if (!server.includes(n)) await rm(join(root, 'world', n));
    const audio = gz(await readFile(join(root, 'audio', 'a.ogg')));
    let start = audio, total = audio;
    for (const [n, b] of files) {
      const size = server.includes(n) ? gz(b) : estimatedGzip(n, b.length);
      total += size;
      if (START.includes(n)) start += size;
    }
    expect(await measureDownload(root, join(root, 'cache.json'))).toEqual({ start, total });
    // (the estimate: the ratio measured per kind of file on the real world, never more than the file itself)
    expect(estimatedGzip('chunk_1_2.glb', 1000)).toBe(730);
    expect(estimatedGzip('map_3_4.json', 1000)).toBe(300);
    expect(estimatedGzip('something.else', 1000)).toBe(1000);
  });
});
