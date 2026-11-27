import type { ChunkDirectory } from './directory';
import { decodeSimTile, type SimTile } from './simtile';

/** Where sim tiles come from, by chunk key (`ix_iz`): the server reads them from disk, the client through WorldFiles. */
export interface TileSource {
  /** Chunk `key`'s tile; rejects with an Error naming the key if it is unknown or cannot be read or decoded. */
  load(key: string): Promise<SimTile>;
}

/** Tiles held in memory (tests, and tiles decoded elsewhere). */
export function memorySource(tiles: Iterable<SimTile>): TileSource {
  const byKey = new Map<string, SimTile>();
  for (const t of tiles) byKey.set(`${t.ix}_${t.iz}`, t);
  return {
    load: async (key) => {
      const t = byKey.get(key);
      if (!t) throw new Error(`sim tile ${key}: not in the source`);
      return t;
    },
  };
}

/** Tiles read as files through `read` (fetch in the browser, fs on the server) and decoded; the file name comes from `dir`. */
export function fileSource(read: (file: string) => Promise<ArrayBuffer>, dir: ChunkDirectory): TileSource {
  return {
    load: async (key) => {
      const e = dir.entry(key);
      if (!e) throw new Error(`sim tile ${key}: not in the chunk directory`);
      let t: SimTile;
      try {
        t = decodeSimTile(await read(e.sim.file), e.sim.file);
      } catch (err) {
        throw new Error(`sim tile ${key}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
      }
      if (t.ix !== e.ix || t.iz !== e.iz) throw new Error(`sim tile ${key}: ${e.sim.file} holds chunk ${t.ix}_${t.iz}`);
      return t;
    },
  };
}
