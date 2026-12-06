import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ChunkDirectory, fileSource, parseManifestV3, MANIFEST_FILE, WORLD_INDEX_FILE, type TiledWorldSource, type WorldIndex } from '@nn/shared';
import { staleWorldFiles } from './world-complete';

/** The content hash index.json records for a file: the first 32 hex digits of the SHA-256 of its bytes. */
export const fileHash = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex').slice(0, 32);

/** Tile names listed in a message before "…". */
const LIST_MAX = 5;
const list = (names: readonly string[]): string => names.slice(0, LIST_MAX).join(', ') + (names.length > LIST_MAX ? ', …' : '');

/** The error for a world directory without a tile world (a world from before the tiles, or none at all). */
export function noTilesMessage(worldDir: string): string {
  return `keine Kacheln in ${worldDir} (${MANIFEST_FILE} fehlt): 'npm run pipeline' ausführen oder NN_WORLD_DIR auf eine Welt mit Kacheln zeigen lassen`;
}

const staleMessage = (files: readonly string[], worldDir: string): string =>
  `${list(files)} passt nicht zu ${WORLD_INDEX_FILE} in ${worldDir}: 'npm run world:index' ausführen`;

/**
 * The tile world in `worldDir`, checked against `index` before anything is built: the version 3 manifest must match
 * index.json, and every tile its chunk directory names must be listed there and present. The tiles themselves are read
 * (and their hashes checked against index.json) as the simulation loads them; a tile that differs fails that load,
 * naming the file.
 */
export async function openTileWorld(worldDir: string, index: WorldIndex): Promise<TiledWorldSource> {
  if (!existsSync(join(worldDir, MANIFEST_FILE))) throw new Error(noTilesMessage(worldDir));
  const checked = (file: string, b: Buffer): ArrayBuffer => {
    const stale = staleWorldFiles(index, { [file]: fileHash(b) });
    if (stale.length > 0) throw new Error(staleMessage(stale, worldDir));
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
  };
  const read = async (file: string): Promise<ArrayBuffer> => checked(file, await readFile(join(worldDir, file)));
  // (inside a tick, for a player's need ring that the want ring did not bring in time)
  const readNow = (file: string): ArrayBuffer => checked(file, readFileSync(join(worldDir, file)));
  const manifest = parseManifestV3(JSON.parse(new TextDecoder().decode(await read(MANIFEST_FILE))));
  const dir = new ChunkDirectory(manifest.chunks);
  const files = manifest.chunks.map((e) => e.sim.file);
  const unlisted = files.filter((f) => !Object.hasOwn(index.files, f));
  if (unlisted.length > 0) throw new Error(staleMessage(unlisted, worldDir));
  const present = new Set(await readdir(worldDir));
  const missing = files.filter((f) => !present.has(f));
  if (missing.length > 0) {
    throw new Error(`${missing.length} von ${files.length} Kacheln aus ${MANIFEST_FILE} fehlen in ${worldDir} (${list(missing)}): 'npm run pipeline' ausführen`);
  }
  return { manifest, source: fileSource(read, dir, readNow) };
}
