// Reads the tiled world for the check scripts: the version 3 manifest and the sim tiles it needs, over HTTP from a
// running dev server (or from a folder on disk), decoded with the shared codec. The world is cut into 200 m chunks, so
// a script asks for the objects around a point (or searches outward from one) instead of reading whole-world lists.
//
//   const w = await openWorld('http://localhost:5173/');
//   w.manifest                                  // manifest3.json (spawn, spawnBike, transit, chunks, …)
//   await w.objectsNear(x, z, 300)              // { parked, bikes, lamps, trees, racks, shops, tramStops } of the chunks
//                                               // within 300 m; parked cars and bikes carry their sim id (`id`)
//   await w.find('car', (c) => c.type === 4)    // the first match, searching outward from the spawn ring by ring
//   await w.bike(id)                            // one bike by its sim id (e.g. manifest.spawnBike)
//
// The shared TypeScript (packages/shared) is bundled once with esbuild (a dependency of Vite) and imported from memory.
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const CHUNK = 200;

/** decodeSimTile and ChunkDirectory from packages/shared, bundled (cached per process). */
let shared = null;
async function sharedCode() {
  if (shared) return shared;
  const src = join(root, 'packages/shared/src/world');
  const out = await build({
    stdin: { contents: `export { decodeSimTile } from './simtile'; export { ChunkDirectory } from './directory';`, resolveDir: src, loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent',
  });
  shared = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
  return shared;
}

/**
 * The tiled world at `base`: a dev server's URL (files under /world/) or a folder holding manifest3.json and the tiles.
 * Tiles are read once each and kept.
 */
export async function openWorld(base) {
  const { decodeSimTile, ChunkDirectory } = await sharedCode();
  const http = /^https?:/.test(base);
  const read = async (file) => {
    if (!http) return readFile(join(base, file));
    const r = await fetch(new URL(`/world/${file}`, base));
    if (!r.ok) throw new Error(`${file}: HTTP ${r.status}`);
    return r;
  };
  const manifest = http ? await (await read('manifest3.json')).json() : JSON.parse(await read('manifest3.json'));
  if (manifest.version !== 3) throw new Error(`manifest3.json: version ${manifest.version}`);
  const dir = new ChunkDirectory(manifest.chunks);
  const tiles = new Map();
  const tile = (key) => {
    let t = tiles.get(key);
    if (!t) {
      const e = dir.entry(key);
      t = (async () => {
        const body = await read(e.sim.file);
        const buf = http ? await body.arrayBuffer() : body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
        return decodeSimTile(buf, e.sim.file);
      })();
      tiles.set(key, t);
    }
    return t;
  };
  /** The objects of the given chunk entries; cars and bikes with their sim ids. */
  const objectsOf = async (entries) => {
    const out = { parked: [], bikes: [], lamps: [], trees: [], racks: [], shops: [], tramStops: [] };
    const all = await Promise.all(entries.map(async (e) => ({ e, t: await tile(e.key) })));
    for (const { e, t } of all) {
      const o = t.objects;
      const car0 = dir.firstId('car', e.key), bike0 = dir.firstId('bike', e.key), lamp0 = dir.firstId('lamp', e.key);
      o.parked.forEach((c, k) => out.parked.push({ ...c, id: car0 + k }));
      o.bikes.forEach((b, k) => out.bikes.push({ ...b, id: bike0 + k }));
      o.lamps.forEach((l, k) => out.lamps.push({ ...l, id: lamp0 + k }));
      for (const kind of ['trees', 'racks', 'shops', 'tramStops']) out[kind].push(...o[kind]);
    }
    return out;
  };
  return {
    manifest,
    dir,
    /** Every object of the chunks within `radius` m of (x, z) (their 200 m squares: some lie a little farther). */
    objectsNear: (x, z, radius) => objectsOf(dir.near(x, z, radius)),
    /**
     * The first object of `kind` ('car' | 'bike') matching `pred`, searching outward from (x, z) (default: the spawn)
     * ring by ring of 400 m up to `maxRadius`; with every object of the rings read so far as `near` (e.g. to check the
     * neighbours of a candidate: those within `margin` m of it are all there). null if none matches.
     */
    async find(kind, pred, { x = manifest.spawn.x, z = manifest.spawn.z, maxRadius = 20_000, margin = 50 } = {}) {
      for (let r = 400; r <= maxRadius; r += 400) {
        const entries = dir.near(x, z, r);
        const near = await objectsOf(entries); // (tiles read before are kept)
        const all = entries.length === manifest.chunks.length;
        // (a match farther than r − margin may have a nearer one, or neighbours, in the next ring: taken from there)
        const list = (kind === 'car' ? near.parked : near.bikes).map((o) => ({ ...o, d: Math.hypot(o.x - x, o.z - z) }))
          .filter((o) => (all || o.d <= r - margin) && pred(o, near)).sort((a, b) => a.d - b.d);
        const hit = list[0];
        if (hit) return hit;
        if (all) break;
      }
      return null;
    },
    /**
     * The parked car nearest the spawn that a check can drive off in: no bike within 8 m (with a bike in reach, E enters
     * the one the figure faces) and no other parked car in the 45 m ahead of it (driving W straight on must not end
     * behind a bumper).
     */
    clearCar() {
      const clearAhead = (c, parked) => parked.every((o) => {
        if (o.id === c.id) return true;
        const dx = o.x - c.x, dz = o.z - c.z;
        const along = dx * Math.sin(c.heading) + dz * Math.cos(c.heading), side = dx * Math.cos(c.heading) - dz * Math.sin(c.heading);
        return !(along > -3 && along < 45 && Math.abs(side) < 3);
      });
      return this.find('car', (c, near) => near.bikes.every((k) => Math.hypot(k.x - c.x, k.z - c.z) > 8) && clearAhead(c, near.parked));
    },
    /** Bike `id` (sim id) as its tile has it. */
    async bike(id) {
      const { key, index } = dir.locate('bike', id);
      return { ...(await tile(key)).objects.bikes[index], id };
    },
    /** The world's extent in x and z (from the chunk keys). */
    bounds() {
      const xs = manifest.chunks.map((c) => c.ix * CHUNK), zs = manifest.chunks.map((c) => c.iz * CHUNK);
      return { x0: Math.min(...xs), x1: Math.max(...xs) + CHUNK, z0: Math.min(...zs), z1: Math.max(...zs) + CHUNK };
    },
  };
}
