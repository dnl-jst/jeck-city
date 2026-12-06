import { describe, expect, test } from 'vitest';
import { ChunkDirectory, type ChunkEntry } from './directory';
import type { TileObjects } from './objtile';
import { encodeSimTile, simTileFile, type SimTile } from './simtile';
import { fileSource, memorySource } from './source';

const NONE: TileObjects = { lamps: [], trees: [], parked: [], bikes: [], racks: [], shops: [], tramStops: [] };

function tile(ix: number, iz: number, lamps = 0): SimTile {
  const objects = { ...NONE, lamps: Array.from({ length: lamps }, (_, i) => ({ x: ix * 200 + i, y: 1, z: iz * 200 })) };
  return { ix, iz, terrain: { x0: ix * 200, z0: iz * 200, cols: 0, rows: 0, datum: 0, heights: new Float32Array(0) }, pieces: [], vertices: new Float32Array(0), objects };
}

const entry = (ix: number, iz: number, lamps = 0): ChunkEntry => ({
  key: `${ix}_${iz}`, ix, iz, glb: null, sim: { file: simTileFile(ix, iz), bytes: 0 }, obj: null, cars: 0, bikes: 0, lamps,
});

describe('tile sources', () => {
  test('memorySource answers by key; an unknown key rejects naming it', async () => {
    const s = memorySource([tile(0, 0, 2), tile(-1, 3)]);
    expect((await s.load('0_0')).objects.lamps).toHaveLength(2);
    expect((await s.load('-1_3')).ix).toBe(-1);
    await expect(s.load('5_5')).rejects.toThrow(/5_5/);
  });

  test('fileSource reads the directory entry’s file and decodes it; a missing or broken file rejects naming the chunk', async () => {
    const files = new Map<string, ArrayBuffer>([[simTileFile(0, 0), encodeSimTile(tile(0, 0, 3))], [simTileFile(1, 0), new ArrayBuffer(7)]]);
    const asked: string[] = [];
    const read = async (f: string) => {
      asked.push(f);
      const b = files.get(f);
      if (!b) throw new Error(`ENOENT ${f}`);
      return b;
    };
    const s = fileSource(read, new ChunkDirectory([entry(0, 0, 3), entry(1, 0), entry(2, 0)]));
    const t = await s.load('0_0');
    expect(t.objects.lamps).toHaveLength(3);
    expect(asked).toEqual(['sim_0_0.bin']);
    await expect(s.load('1_0')).rejects.toThrow(/1_0/);
    await expect(s.load('2_0')).rejects.toThrow(/2_0.*ENOENT|ENOENT.*2_0/);
    await expect(s.load('9_9')).rejects.toThrow(/9_9/); // not in the directory: nothing is read
    expect(asked).toEqual(['sim_0_0.bin', 'sim_1_0.bin', 'sim_2_0.bin']);
  });

  test('fileSource rejects a tile whose header names another chunk', async () => {
    const s = fileSource(async () => encodeSimTile(tile(4, 4)), new ChunkDirectory([entry(0, 0)]));
    await expect(s.load('0_0')).rejects.toThrow(/0_0.*4_4/);
  });

  test('fileSource with readNow has loadNow: the same tile at once, the same errors (thrown, naming the chunk); without it none', () => {
    const files = new Map<string, ArrayBuffer>([[simTileFile(0, 0), encodeSimTile(tile(0, 0, 3))], [simTileFile(1, 0), new ArrayBuffer(7)]]);
    const readNow = (f: string) => {
      const b = files.get(f);
      if (!b) throw new Error(`ENOENT ${f}`);
      return b;
    };
    const dir = new ChunkDirectory([entry(0, 0, 3), entry(1, 0), entry(2, 0), entry(3, 0)]);
    const s = fileSource(async (f) => readNow(f), dir, readNow);
    expect(s.loadNow!('0_0').objects.lamps).toHaveLength(3);
    expect(() => s.loadNow!('1_0')).toThrow(/1_0/);
    expect(() => s.loadNow!('2_0')).toThrow(/2_0.*ENOENT/);
    expect(() => s.loadNow!('9_9')).toThrow(/9_9/);
    files.set(simTileFile(3, 0), encodeSimTile(tile(4, 4)));
    expect(() => s.loadNow!('3_0')).toThrow(/3_0.*4_4/);
    expect(fileSource(async (f) => readNow(f), dir).loadNow).toBeUndefined();
  });
});
