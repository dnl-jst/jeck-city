/**
 * Build time (Node, imported by vite.config.ts): how much the game downloads, for the warning on the intro screen.
 *
 * Sizes are compressed estimates (gzip level 1 per file; the server sends Brotli 11, which is a little smaller), so the
 * intro's numbers are honest upper bounds. Compressed sizes are cached by file name, size and mtime: the world is
 * ≈ 1 GB and only changes when the pipeline runs. A world built into the bucket (`--bucket`) leaves only the server's
 * files in the folder: a file its index.json lists but the folder lacks counts with estimatedGzip of its size there.
 */
import { createReadStream } from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { createGzip, constants } from 'node:zlib';
import { MANIFEST_FILE, parseWorldIndex, WORLD_INDEX_FILE } from '../../../../packages/shared/src/assets/world-index';

export interface DownloadSize {
  /** Bytes until the game is playable and the city around the spawn has streamed in. */
  start: number;
  /** Bytes when the whole city has been explored. */
  total: number;
}

/** Same as LOAD_RADIUS in loader.ts (not imported: that module pulls in three.js): chunks streamed around the player. */
const START_RADIUS = 600;
/** Same as ACTIVE_DISTANCES.want (shared world/active.ts): the sim tiles fetched around the spawn at the start. */
const SIM_START_RADIUS = 260;
/** Same as MAP_WANT_M (map/tiles.ts) and its road margin: the map tiles asked for around the spawn (a square, m). */
const MAP_START_HALF = 400 + 12;
/** What startWorldFiles reads of the manifest. */
interface ManifestLike {
  chunkSize: number;
  spawn: { x: number; z: number };
  chunks: { key: string; ix: number; iz: number; glb: { file: string } | null; sim: { file: string }; obj: { file: string } | null }[];
  models: { chunk: string; file: string }[];
  mapTiles?: { size: number; tiles: { key: string; file: string }[]; overview: { file: string } };
}

/**
 * Which world files are downloaded at the start: everything that is not streamed by chunk (manifests, the map overview,
 * vehicles, figures), plus the drawn chunks within START_RADIUS of the spawn, their models and, beyond the simulated
 * ones, their objects files (the objects drawn there), the sim tiles within SIM_START_RADIUS and the map tiles the square
 * ±MAP_START_HALF around the spawn touches. Streamed: chunk GLBs, building models, sim tiles, objects files, map tiles.
 */
export function startWorldFiles(manifest: ManifestLike, files: readonly string[]): Set<string> {
  const size = manifest.chunkSize, { x, z } = manifest.spawn;
  const centre = (c: ManifestLike['chunks'][number]) => Math.hypot((c.ix + 0.5) * size - x, (c.iz + 0.5) * size - z);
  const square = (c: ManifestLike['chunks'][number]) =>
    Math.hypot(Math.max(c.ix * size - x, 0, x - (c.ix + 1) * size), Math.max(c.iz * size - z, 0, z - (c.iz + 1) * size));
  const near = new Set(manifest.chunks.filter((c) => centre(c) <= START_RADIUS).map((c) => c.key));
  const streamed = new Set([
    ...manifest.chunks.flatMap((c) => [c.sim.file, ...(c.glb ? [c.glb.file] : []), ...(c.obj ? [c.obj.file] : [])]),
    ...manifest.models.map((m) => m.file),
    ...(manifest.mapTiles?.tiles.map((t) => t.file) ?? []),
  ]);
  const wanted = new Set([
    ...manifest.chunks.filter((c) => near.has(c.key) && c.glb).map((c) => c.glb!.file),
    ...manifest.models.filter((m) => near.has(m.chunk)).map((m) => m.file),
    ...manifest.chunks.filter((c) => square(c) <= SIM_START_RADIUS).map((c) => c.sim.file),
    ...manifest.chunks.filter((c) => near.has(c.key) && square(c) > SIM_START_RADIUS && c.obj).map((c) => c.obj!.file),
    ...(manifest.mapTiles?.tiles.filter((t) => {
      const [kx, kz] = t.key.split('_').map(Number) as [number, number];
      const s = manifest.mapTiles!.size, h = MAP_START_HALF;
      return kx >= Math.floor((x - h) / s) && kx <= Math.floor((x + h) / s) && kz >= Math.floor((z - h) / s) && kz <= Math.floor((z + h) / s);
    }).map((t) => t.file) ?? []),
  ]);
  return new Set(files.filter((f) => !streamed.has(f) || wanted.has(f)));
}

/**
 * gzip level 1 size over raw size, per kind of world file, measured on the real world (stage 3, 1015 chunks; the
 * ratios below round them up a little, so the estimate stays an upper bound for the whole world): chunk GLBs 0.722, Stadtbahn GLBs 0.392, building models 0.689, other GLBs (vehicles, figures,
 * bikes, racks) 0.742, objects files 0.715, map tiles 0.287, roadgraph 0.179, sim tiles 0.349. Any other file counts
 * whole.
 */
const GZIP_RATIO: [RegExp, number][] = [
  [/^chunk_.*\.glb$/, 0.73], [/^transit_.*\.glb$/, 0.4], [/^model_.*\.glb$/, 0.7], [/\.glb$/, 0.75],
  [/^obj_.*\.bin$/, 0.72], [/^sim_.*\.bin$/, 0.35], [/^map_.*\.json$/, 0.3], [/^roadgraph\.json$/, 0.2],
];

/** The estimated gzip size of the world file `name` of `bytes` raw bytes that is not in the folder (see GZIP_RATIO). */
export function estimatedGzip(name: string, bytes: number): number {
  const ratio = GZIP_RATIO.find(([re]) => re.test(name))?.[1] ?? 1;
  return Math.round(bytes * ratio);
}

async function* walk(dir: string): AsyncGenerator<string> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    // a linked world (e.g. in a second checkout) counts like a real folder
    const s = e.isSymbolicLink() ? await stat(p) : e;
    if (s.isDirectory()) yield* walk(p);
    else if (s.isFile() && !/\.(br|gz)$/.test(e.name)) yield p;
  }
}

function gzipSize(file: string): Promise<number> {
  return new Promise((resolve, reject) => {
    let n = 0;
    const z = createGzip({ level: constants.Z_BEST_SPEED });
    z.on('data', (c: Buffer) => { n += c.length; });
    z.on('end', () => resolve(n));
    z.on('error', reject);
    createReadStream(file).on('error', reject).pipe(z);
  });
}

type Cache = Record<string, { size: number; mtime: number; gz: number }>;

/**
 * The download size of the files under `publicDir` (world/, audio/, portraits/ …); null without a generated world
 * (the intro then shows the warning without numbers).
 */
export async function measureDownload(publicDir: string, cacheFile: string): Promise<DownloadSize | null> {
  const worldDir = join(publicDir, 'world');
  let manifest: ManifestLike;
  try {
    manifest = JSON.parse(await readFile(join(worldDir, MANIFEST_FILE), 'utf8')) as ManifestLike;
  } catch {
    return null;
  }
  const cache: Cache = await readFile(cacheFile, 'utf8').then((s) => JSON.parse(s) as Cache, () => ({}));
  const next: Cache = {};
  const files: { rel: string; abs: string }[] = [];
  for await (const abs of walk(publicDir)) files.push({ abs, rel: relative(publicDir, abs).split('\\').join('/') });
  const sizes = new Map<string, number>();
  // a few at a time: zlib streams run on libuv's thread pool
  const queue = [...files];
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let f = queue.shift(); f; f = queue.shift()) {
      const s = await stat(f.abs);
      const hit = cache[f.rel];
      const gz = hit && hit.size === s.size && hit.mtime === s.mtimeMs ? hit.gz : Math.min(s.size, await gzipSize(f.abs));
      next[f.rel] = { size: s.size, mtime: s.mtimeMs, gz };
      sizes.set(f.rel, gz);
    }
  }));
  await mkdir(dirname(cacheFile), { recursive: true });
  await writeFile(cacheFile, JSON.stringify(next));
  const worldFiles = files.filter((f) => f.rel.startsWith('world/')).map((f) => f.rel.slice('world/'.length));
  // the files only in the bucket (a world built with --bucket): their size from the index, estimated as compressed
  const present = new Set(worldFiles);
  try {
    const index = parseWorldIndex(JSON.parse(await readFile(join(worldDir, WORLD_INDEX_FILE), 'utf8')));
    for (const [name, e] of Object.entries(index.files)) {
      if (present.has(name)) continue;
      sizes.set(`world/${name}`, estimatedGzip(name, e.bytes));
      worldFiles.push(name);
    }
  } catch { /* no index (a world folder before world:index): only what is there */ }
  const atStart = startWorldFiles(manifest, worldFiles);
  let start = 0, total = 0;
  for (const [rel, gz] of sizes) {
    total += gz;
    if (!rel.startsWith('world/') || atStart.has(rel.slice('world/'.length))) start += gz;
  }
  return { start, total };
}
