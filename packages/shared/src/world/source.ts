import type { ChunkDirectory, ChunkEntry } from './directory';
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
  /**
   * Chunk `key`'s tile at once, read and decoded in this call (the server's disk: a player's surroundings that a tick
   * needs now, see TiledWorld's Pace); throws a ChunkUnavailable for the key. Optional: without it such a chunk waits
   * for load.
   */
  loadNow?(key: string): SimTile;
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

/**
 * Tiles read as files through `read` (fetch in the browser, fs on the server) and decoded; the file name comes from
 * `dir`. readNow: the same read, synchronous (the server's disk), which gives the source loadNow.
 */
export function fileSource(read: (file: string) => Promise<ArrayBuffer>, dir: ChunkDirectory, readNow?: (file: string) => ArrayBuffer): TileSource {
  const entry = (key: string) => {
    const e = dir.entry(key);
    if (!e) throw new ChunkUnavailable(key, `sim tile ${key}: not in the chunk directory`);
    return e;
  };
  const decode = (key: string, e: ChunkEntry, buf: () => ArrayBuffer): SimTile => {
    let t: SimTile;
    try {
      t = decodeSimTile(buf(), e.sim.file);
    } catch (err) {
      throw chunkUnavailable(key, err);
    }
    if (t.ix !== e.ix || t.iz !== e.iz) throw new ChunkUnavailable(key, `sim tile ${key}: ${e.sim.file} holds chunk ${t.ix}_${t.iz}`);
    return t;
  };
  const src: TileSource = {
    load: async (key) => {
      const e = entry(key);
      let b: ArrayBuffer;
      try {
        b = await read(e.sim.file);
      } catch (err) {
        throw chunkUnavailable(key, err);
      }
      return decode(key, e, () => b);
    },
  };
  if (readNow) src.loadNow = (key) => { const e = entry(key); return decode(key, e, () => readNow(e.sim.file)); };
  return src;
}
