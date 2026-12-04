import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { WORLD_INDEX_FILE, type WorldIndex } from '@nn/shared';

/** First 32 hex characters of the SHA-256 over the (uncompressed) bytes. */
export function contentHash(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex').slice(0, 32);
}

/** Hashes every file of the (flat) world folder, except index.json itself and dot files. Keys are sorted by name. */
export async function buildWorldIndex(dir: string): Promise<WorldIndex> {
  const entries = (await readdir(dir, { withFileTypes: true })).filter((e) => e.name !== WORLD_INDEX_FILE && !e.name.startsWith('.'));
  const files: WorldIndex['files'] = {};
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (!entry.isFile()) throw new Error(`world folder must be flat, found ${entry.name} (not a file)`);
    if (/\.(br|gz)$/.test(entry.name)) {
      throw new Error(`${entry.name} in ${dir}: this looks like a built dist/world (compressed copies), not the pipeline output; index apps/client/public/world`);
    }
    const data = await readFile(join(dir, entry.name));
    files[entry.name] = { hash: contentHash(data), bytes: data.byteLength };
  }
  return { version: 1, files };
}

/** Writes <dir>/index.json (compact JSON, sorted keys: the same world always gives the same bytes). */
export async function writeWorldIndex(dir: string): Promise<WorldIndex> {
  const index = await buildWorldIndex(dir);
  await writeFile(join(dir, WORLD_INDEX_FILE), JSON.stringify(index));
  return index;
}

/**
 * The files of the world format before the tiles (stage 2 of the tiled world), which earlier runs of the pipeline
 * wrote into the world folder: the whole-world collision, terrain and Stadtbahn collision, the whole map and the
 * version 3 manifest's interim name. No run writes them any more; a full run removes them (FULL_RUN_FILES).
 */
export const OLD_FORMAT_FILES = ['collision.bin', 'terrain.bin', 'transit-collision.bin', 'map.json', 'manifest3.json'] as const;

/**
 * What a full run removes before it writes: the files whose set changes with the world (the chunk, model and
 * Stadtbahn GLBs, the sim tiles and objects files, the map tiles map_<kx>_<kz>.json and map_overview.json), which it writes anew, and
 * OLD_FORMAT_FILES, which it no longer writes (left in the folder they would be listed in index.json). The manifest,
 * roadgraph.json and the vehicle and figure models are overwritten.
 */
export const FULL_RUN_FILES = /^((chunk|model|transit)_.*\.glb|(sim|obj)_-?\d+_-?\d+\.bin|map_.+\.json|collision\.bin|terrain\.bin|transit-collision\.bin|map\.json|manifest3\.json)$/;

/**
 * Before the first write into a world folder: removes its index.json (a folder without a finished run never carries
 * an index: an aborted run leaves none, and the index is written last) and the old files matching `stale` (the run
 * writes their current set, e.g. FULL_RUN_FILES). Creates the folder if needed.
 */
export async function beginWorldWrite(dir: string, stale: RegExp): Promise<void> {
  await mkdir(dir, { recursive: true });
  await rm(join(dir, WORLD_INDEX_FILE), { force: true });
  for (const file of await readdir(dir)) if (stale.test(file)) await rm(join(dir, file));
}
