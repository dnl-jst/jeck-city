import { chunkKey, type ChunkDirectory, type IdKind, type WorldManifest } from '@nn/shared';

// Task 9: the views still draw lamps, trees, parked cars, bikes, racks, shop signs and tram shelters from the whole
// world's lists of the version 2 manifest.json (the sim runs on tiles). This file goes when they draw per chunk.

/**
 * The version 2 manifest with lamps, parked cars and bikes in the tiles' id order (index = the sim's id: the chunks'
 * first ids of the directory, then the manifest order within a chunk, as the pipeline cuts them), so the views and the
 * sim speak of the same object. Throws if a chunk holds other numbers than the directory says (another world).
 */
export function inTileOrder(m: WorldManifest, dir: ChunkDirectory): WorldManifest {
  const order = <T>(kind: IdKind, list: readonly T[], at: (o: T) => { x: number; z: number }): T[] => {
    if (list.length !== dir.total(kind)) throw new Error(`manifest.json: ${list.length} ${kind}s, the tiles ${dir.total(kind)}`);
    const out = new Array<T>(list.length), seen = new Map<string, number>();
    for (const o of list) {
      const p = at(o), key = chunkKey(p.x, p.z), n = seen.get(key) ?? 0;
      seen.set(key, n + 1);
      const e = dir.entry(key);
      const have = !e ? 0 : kind === 'car' ? e.cars : kind === 'bike' ? e.bikes : e.lamps;
      if (n >= have) throw new Error(`manifest.json: more ${kind}s in chunk ${key} than its tile holds (${have})`);
      out[dir.firstId(kind, key) + n] = o;
    }
    return out;
  };
  return {
    ...m,
    lamps: order('lamp', m.lamps, ([x, z]) => ({ x, z })),
    parked: order('car', m.parked, (c) => c),
    bikes: order('bike', m.bikes, (b) => b),
  };
}
