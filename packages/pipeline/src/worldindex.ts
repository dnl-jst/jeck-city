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
 * The files of a world folder whose set changes with the world (the chunk, model and Stadtbahn GLBs, the sim tiles and
 * objects files, the map tiles map_<kx>_<kz>.json and map_overview.json) and OLD_FORMAT_FILES, which no run writes
 * any more: after a run, finishWorldWrite removes those of them the run did not produce (left in the folder they would
 * be listed in index.json). The manifest, roadgraph.json and the vehicle and figure models are overwritten.
 */
export const FULL_RUN_FILES = /^((chunk|model|transit)_.*\.glb|(sim|obj)_-?\d+_-?\d+\.bin|map_.+\.json|collision\.bin|terrain\.bin|transit-collision\.bin|map\.json|manifest3\.json)$/;

/**
 * Every file a run of the pipeline writes into a world folder (FULL_RUN_FILES and those overwritten every run: the
 * manifest, index.json, roadgraph.json, the bike, rack, figure and car models). A bucket run leaves in the folder only
 * those of them the server reads (see removeClientFiles).
 */
export const PIPELINE_FILES = new RegExp(`${FULL_RUN_FILES.source}|^(manifest\\.json|index\\.json|roadgraph\\.json|(bike|rack|character|car)_[^/]+\\.glb)$`);

/**
 * After a bucket run, whose files the server does not read live only in the bucket: removes from `dir` itself every
 * file matching `written` (the files a run writes, exactly) for which `keep` is false (isServerWorldFile), so no
 * outdated local copy of an earlier local run stays next to the new index. Returns the names removed.
 */
export async function removeClientFiles(dir: string, written: RegExp, keep: (name: string) => boolean): Promise<string[]> {
  const removed: string[] = [];
  for (const file of (await readdir(dir)).sort()) {
    if (written.test(file) && !keep(file)) {
      await rm(join(dir, file));
      removed.push(file);
    }
  }
  return removed;
}

/**
 * Before the first write into a world folder: removes its index.json (a folder without a finished run never carries
 * an index: an aborted run leaves none, and the index is written last). Creates the folder if needed. The files of
 * the previous run stay: chunks whose inputs did not change are kept as they are (see build/notes.ts).
 */
export async function beginWorldWrite(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await rm(join(dir, WORLD_INDEX_FILE), { force: true });
}

/**
 * After a run, before its index: removes the files matching `stale` that are not in `produced` (the world's files of
 * this run, from its manifest) and the temp files matching `temp` (left by an aborted write). Only names matching
 * those exact patterns in `dir` itself are touched. Returns the names removed.
 */
export async function finishWorldWrite(dir: string, stale: RegExp, produced: ReadonlySet<string>, temp: RegExp): Promise<string[]> {
  const removed: string[] = [];
  for (const file of (await readdir(dir)).sort()) {
    if ((stale.test(file) && !produced.has(file)) || temp.test(file)) {
      await rm(join(dir, file));
      removed.push(file);
    }
  }
  return removed;
}
