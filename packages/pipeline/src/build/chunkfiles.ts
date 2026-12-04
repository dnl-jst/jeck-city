import type { ChunkEntry } from '@nn/shared';
import { encodeChunkGlb, type ChunkGeometry, type ChunkReuse } from '../chunks.js';
import { buildSimTiles, type TileInput, type TileReuse, type TileStats } from '../tiles/simtiles.js';
import { reusable, type Notes, type WorldOutput } from './notes.js';

/**
 * One run's incremental build: the notes, where the files go, and the base of every input hash (buildBase).
 * `flushMs`: how often the notes are saved while chunks are written (default 15 s; 0: after every chunk).
 */
export type ChunkRun = { notes: Notes; out: WorldOutput; base: string; flushMs?: number };

/** A chunk GLB in the world (for the directory). */
export type ChunkGlb = { key: string; file: string; bytes: number };

/** Saves the notes when `flushMs` has passed since the last save. */
function flusher(run: ChunkRun): () => Promise<void> {
  let last = performance.now();
  return async () => {
    if (performance.now() - last < (run.flushMs ?? 15_000)) return;
    await run.notes.flush();
    last = performance.now();
  };
}

/** The ChunkReuse for chunkGeometries: a chunk is kept when the note `glb <key>` matches (see reusable). */
export function glbReuse(run: ChunkRun, extra?: (key: string) => string): ChunkReuse {
  return { base: run.base, ...(extra ? { extra } : {}), keep: async (key, input) => (await reusable(run.notes, run.out, `glb ${key}`, input))?.files };
}

/** The TileReuse for buildSimTiles: a tile is kept when the note `tile <key>` matches (see reusable). */
export function tileReuse(run: ChunkRun): TileReuse {
  return { base: run.base, keep: async (key, input) => (await reusable(run.notes, run.out, `tile ${key}`, input))?.files };
}

/**
 * Writes the GLBs of the chunks `geoms` yields (chunkGeometries with glbReuse(run)): a built chunk is passed through
 * `finish` (e.g. the openings punched in), encoded and written, and only then noted under `glb <key>`; a kept chunk is
 * noted again as it was; an empty one is noted with no files. The notes are saved now and then and at the end, also
 * when a write fails (they only ever name files completely written). Returns the GLBs of the world in chunk order and
 * the keys of the chunks built (the others were kept; empty ones are in neither).
 */
export async function writeChunkGlbs(geoms: AsyncIterable<ChunkGeometry>, run: ChunkRun, finish: (c: ChunkGeometry) => ChunkGeometry = (c) => c):
  Promise<{ chunks: ChunkGlb[]; built: string[]; kept: number; buildMs: number; encodeMs: number }> {
  const chunks: ChunkGlb[] = [], built: string[] = [];
  let kept = 0, buildMs = 0, encodeMs = 0;
  const flush = flusher(run);
  try {
    let t = performance.now();
    for await (const c of geoms) {
      if (c.input === undefined) throw new Error(`chunk ${c.key}: no input hash (chunkGeometries without reuse)`);
      if (c.kept) {
        kept++;
        run.notes.set(`glb ${c.key}`, { input: c.input, files: [...c.kept] });
        for (const f of c.kept) chunks.push({ key: c.key, file: f.name, bytes: f.bytes });
      } else if (c.empty) {
        run.notes.set(`glb ${c.key}`, { input: c.input, files: [] });
      } else {
        built.push(c.key);
        const t1 = performance.now();
        buildMs += t1 - t;
        const glb = await encodeChunkGlb(finish(c));
        const f = await run.out.write(`chunk_${c.key}.glb`, glb);
        encodeMs += performance.now() - t1;
        run.notes.set(`glb ${c.key}`, { input: c.input, files: [f] });
        chunks.push({ key: c.key, file: f.name, bytes: f.bytes });
      }
      await flush();
      t = performance.now();
    }
  } finally {
    await run.notes.flush();
  }
  return { chunks, built, kept, buildMs, encodeMs };
}

/**
 * Writes the sim tiles and objects files of `input` (buildSimTiles with tileReuse(run)): a built tile's files are
 * written, then noted under `tile <key>`; a kept tile is noted again as it was. The notes are saved as in
 * writeChunkGlbs. Returns the chunk directory's entries in directory order and the keys of the tiles built.
 */
export async function writeSimFiles(input: TileInput, run: ChunkRun, stats?: TileStats): Promise<{ entries: ChunkEntry[]; built: string[]; kept: number }> {
  const entries: ChunkEntry[] = [], built: string[] = [];
  let kept = 0;
  const flush = flusher(run);
  try {
    for await (const { entry, data, obj, input: tileIn } of buildSimTiles(input, stats, tileReuse(run))) {
      const key = `tile ${entry.key}`;
      if (!data) {
        kept++;
        run.notes.set(key, { input: tileIn!, files: run.notes.get(key)!.files });
      } else {
        built.push(entry.key);
        const files = [await run.out.write(entry.sim.file, new Uint8Array(data))];
        if (entry.obj && obj) files.push(await run.out.write(entry.obj.file, new Uint8Array(obj)));
        run.notes.set(key, { input: tileIn!, files });
      }
      entries.push(entry);
      await flush();
    }
  } finally {
    await run.notes.flush();
  }
  return { entries, built, kept };
}
