import { describe, expect, it } from 'vitest';
import { startWorldFiles } from './download-size';

describe('startWorldFiles', () => {
  // version 3 manifest: spawn in chunk 0_0; 1_0 is 100 m (sim) / 200 m (centre) away, 2_0 300 m / 400 m (drawn, not
  // simulated: its tile still comes for its objects), 9_9 far
  const chunk = (ix: number, iz: number, glb: boolean) => ({
    key: `${ix}_${iz}`, ix, iz, glb: glb ? { file: `chunk_${ix}_${iz}.glb` } : null, sim: { file: `sim_${ix}_${iz}.bin` },
  });
  const manifest = {
    chunkSize: 200,
    spawn: { x: 100, z: 100 },
    chunks: [chunk(0, 0, true), chunk(1, 0, false), chunk(2, 0, true), chunk(9, 9, true)],
    models: [
      { chunk: '0_0', file: 'model_near.glb' },
      { chunk: '9_9', file: 'model_far.glb' },
    ],
    mapTiles: { size: 1000, tiles: [{ key: '0_0', file: 'map_0_0.json' }, { key: '1_1', file: 'map_1_1.json' }, { key: '-1_0', file: 'map_-1_0.json' }], overview: { file: 'map_overview.json' } },
  };

  it('takes the chunks near the spawn (drawn, with their sim tiles, and simulated), their models, the map overview and tiles around the spawn and every file not streamed by chunk', () => {
    const files = [
      'manifest.json', 'manifest3.json', 'map.json', 'car_x.glb', 'chunk_0_0.glb', 'chunk_9_9.glb', 'model_near.glb', 'model_far.glb',
      'chunk_2_0.glb', 'sim_0_0.bin', 'sim_1_0.bin', 'sim_2_0.bin', 'sim_9_9.bin', 'map_0_0.json', 'map_1_1.json', 'map_-1_0.json', 'map_overview.json',
    ];
    expect([...startWorldFiles(manifest, files)].sort()).toEqual([
      // map tiles: those the ±400 m square around the spawn touches (0_0 and -1_0), not 1_1
      'car_x.glb', 'chunk_0_0.glb', 'chunk_2_0.glb', 'manifest3.json', 'map_-1_0.json', 'map_0_0.json', 'map_overview.json', 'model_near.glb',
      'sim_0_0.bin', 'sim_1_0.bin', 'sim_2_0.bin',
    ]);
  });

  it('leaves out the whole-world files the client no longer downloads', () => {
    const files = ['collision.bin', 'terrain.bin', 'transit-collision.bin', 'manifest.json', 'map.json', 'index.json'];
    expect([...startWorldFiles(manifest, files)]).toEqual(['index.json']);
  });
});
