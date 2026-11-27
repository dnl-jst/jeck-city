import type { ChunkDirectory } from './directory';
import { decodeSimTile, type SimTile } from './simtile';

/**
 * Chunk `key` cannot be had right now: its tile is unknown, failed to download or decode, waits for its retry, or
 * could not be built (TiledWorld). The message names the key too ("sim tile <key>: …").
 */
export class ChunkUnavailable extends Error {
  constructor(readonly key: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ChunkUnavailable';
  }
}

/** `err` as a ChunkUnavailable for `key` ("sim tile <key>: …", the original as its cause), unless it is one already. */
export function chunkUnavailable(key: string, err: unknown): ChunkUnavailable {
  if (err instanceof ChunkUnavailable && err.key === key) return err;
  const msg = err instanceof Error ? err.message : String(err);
  return new ChunkUnavailable(key, msg.startsWith(`sim tile ${key}:`) ? msg : `sim tile ${key}: ${msg}`, { cause: err });
}

/** Where sim tiles come from, by chunk key (`ix_iz`): the server reads them from disk, the client through WorldFiles. */
export interface TileSource {
  /** Chunk `key`'s tile; rejects with a ChunkUnavailable for the key if it is unknown or cannot be read or decoded. */
  load(key: string): Promise<SimTile>;
  /**
   * The tile this source gave for `key` could not be built (TiledWorld.addChunk threw): a source with a retry backoff
   * counts it as a failed load (the client); optional.
   */
  unusable?(key: string, err: unknown): void;
}

/** Tiles held in memory (tests, and tiles decoded elsewhere). */
export function memorySource(tiles: Iterable<SimTile>): TileSource {
  const byKey = new Map<string, SimTile>();
  for (const t of tiles) byKey.set(`${t.ix}_${t.iz}`, t);
  return {
    load: async (key) => {
      const t = byKey.get(key);
      if (!t) throw new ChunkUnavailable(key, `sim tile ${key}: not in the source`);
      return t;
    },
  };
}

/** Tiles read as files through `read` (fetch in the browser, fs on the server) and decoded; the file name comes from `dir`. */
export function fileSource(read: (file: string) => Promise<ArrayBuffer>, dir: ChunkDirectory): TileSource {
  return {
    load: async (key) => {
      const e = dir.entry(key);
      if (!e) throw new ChunkUnavailable(key, `sim tile ${key}: not in the chunk directory`);
      let t: SimTile;
      try {
        t = decodeSimTile(await read(e.sim.file), e.sim.file);
      } catch (err) {
        throw chunkUnavailable(key, err);
      }
      if (t.ix !== e.ix || t.iz !== e.iz) throw new ChunkUnavailable(key, `sim tile ${key}: ${e.sim.file} holds chunk ${t.ix}_${t.iz}`);
      return t;
    },
  };
}
