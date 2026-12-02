// Reads the tiled world for the check scripts: the version 3 manifest and the sim tiles it needs, over HTTP from a
// running dev server (or from a folder on disk), decoded with the shared codec. The world is cut into 200 m chunks, so
// a script asks for the objects around a point (or searches outward from one) instead of reading whole-world lists.
//
//   const w = await openWorld('http://localhost:5173/');
//   w.manifest                                  // manifest.json (spawn, spawnBike, transit, chunks, …)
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
/** The manifest's file name (MANIFEST_FILE in packages/shared). */
const MANIFEST = 'manifest.json';

/** decodeSimTile and ChunkDirectory from packages/shared, bundled (cached per process). */
let shared = null;
async function sharedCode() {
  if (shared) return shared;
  const src = join(root, 'packages/shared/src/world');
  const out = await build({
    stdin: {
      contents: `export { decodeSimTile } from './simtile'; export { ChunkDirectory } from './directory'; export { heightAt } from '../assets/terrain';`,
      resolveDir: src, loader: 'ts',
    },
    bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent',
  });
  shared = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
  return shared;
}

/**
 * The tiled world at `base`: a dev server's URL (files under /world/) or a folder holding manifest.json (version 3) and the tiles.
 * Tiles are read once each and kept.
 */
export async function openWorld(base) {
  const { decodeSimTile, ChunkDirectory, heightAt } = await sharedCode();
  const http = /^https?:/.test(base);
  const read = async (file) => {
    if (!http) return readFile(join(base, file));
    const r = await fetch(new URL(`/world/${file}`, base));
    if (!r.ok) throw new Error(`${file}: HTTP ${r.status}`);
    return r;
  };
  const manifest = http ? await (await read(MANIFEST)).json() : JSON.parse(await read(MANIFEST));
  if (manifest.version !== 3) throw new Error(`${MANIFEST}: version ${manifest.version}`);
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
  /** The objects of the given chunk entries; cars and bikes with their sim ids; `tiles`: the decoded tiles by chunk key. */
  const objectsOf = async (entries) => {
    const out = { parked: [], bikes: [], lamps: [], trees: [], racks: [], shops: [], tramStops: [], tiles: new Map() };
    const all = await Promise.all(entries.map(async (e) => ({ e, t: await tile(e.key) })));
    for (const { e, t } of all) {
      out.tiles.set(e.key, t);
      const o = t.objects;
      const car0 = dir.firstId('car', e.key), bike0 = dir.firstId('bike', e.key), lamp0 = dir.firstId('lamp', e.key);
      o.parked.forEach((c, k) => out.parked.push({ ...c, id: car0 + k }));
      o.bikes.forEach((b, k) => out.bikes.push({ ...b, id: bike0 + k }));
      o.lamps.forEach((l, k) => out.lamps.push({ ...l, id: lamp0 + k }));
      for (const kind of ['trees', 'racks', 'shops', 'tramStops']) out[kind].push(...o[kind]);
    }
    return out;
  };
  /**
   * Whether the corridor a car drives straight through from (c.x, c.z) along c.heading holds no collision triangle of
   * the tiles: 2–45 m ahead, |side| < 1.5 m (half a car and a margin), 0.3–2 m above the terrain (above kerbs and
   * pavement, below decks). Triangles are sampled at their corners, along their edges and inside every ≤ 0.5 m; only
   * the pieces whose square comes near the corridor are looked at. `tiles`: the decoded tiles by chunk key (all within
   * CLEAR_SCAN m of the car must be there).
   */
  /** m: a collision triangle reaches at most this far beyond its piece's square (its edges are ≤ 32 m; 2/3 of that suffices, see TRIANGLE_REACH). */
  const REACH = 32;
  /** m: the chunks clearOfCollision reads around a car: the corridor (45 m ahead, 2 m of slack) and REACH beyond it. */
  const CLEAR_SCAN = 45 + 2 + REACH;
  const clearOfCollision = (c, tiles) => {
    const sx = Math.sin(c.heading), cz = Math.cos(c.heading);
    const ex = c.x + 45 * sx, ez = c.z + 45 * cz;
    const lo = { x: Math.min(c.x, ex) - 2, z: Math.min(c.z, ez) - 2 }, hi = { x: Math.max(c.x, ex) + 2, z: Math.max(c.z, ez) + 2 };
    const ground = (x, z) => {
      const t = tiles.get(`${Math.floor(x / CHUNK)}_${Math.floor(z / CHUNK)}`);
      return t && t.terrain.cols >= 2 ? heightAt(t.terrain, x, z) : null;
    };
    const blocked = (x, y, z) => {
      const dx = x - c.x, dz = z - c.z, along = dx * sx + dz * cz, side = dx * cz - dz * sx;
      if (!(along > 2 && along < 45 && Math.abs(side) < 1.5)) return false;
      const g = ground(x, z);
      return g !== null && y > g + 0.3 && y < g + 2;
    };
    for (const e of dir.near(c.x, c.z, CLEAR_SCAN)) {
      const t = tiles.get(e.key);
      if (!t) throw new Error(`clearCar: tile ${e.key} near (${c.x}, ${c.z}) not read`);
      const v = t.vertices;
      for (const p of t.pieces) {
        if (p.x0 + p.size + REACH < lo.x || p.x0 - REACH > hi.x || p.z0 + p.size + REACH < lo.z || p.z0 - REACH > hi.z) continue;
        for (let k = 0; k < p.idx.length; k += 3) {
          const a = 3 * p.idx[k], b = 3 * p.idx[k + 1], d = 3 * p.idx[k + 2];
          const xs = [v[a], v[b], v[d]], zs = [v[a + 2], v[b + 2], v[d + 2]];
          if (Math.max(...xs) < lo.x || Math.min(...xs) > hi.x || Math.max(...zs) < lo.z || Math.min(...zs) > hi.z) continue;
          const len = Math.max(Math.hypot(v[b] - v[a], v[b + 1] - v[a + 1], v[b + 2] - v[a + 2]), Math.hypot(v[d] - v[a], v[d + 1] - v[a + 1], v[d + 2] - v[a + 2]),
            Math.hypot(v[d] - v[b], v[d + 1] - v[b + 1], v[d + 2] - v[b + 2]));
          const n = Math.max(1, Math.ceil(len / 0.5));
          for (let i = 0; i <= n; i++) {
            for (let j = 0; i + j <= n; j++) {
              const u = i / n, w = j / n, s = 1 - u - w;
              if (blocked(s * v[a] + u * v[b] + w * v[d], s * v[a + 1] + u * v[b + 1] + w * v[d + 1], s * v[a + 2] + u * v[b + 2] + w * v[d + 2])) return false;
            }
          }
        }
      }
    }
    return true;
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
          .filter((o) => all || o.d <= r - margin).sort((a, b) => a.d - b.d);
        const hit = list.find((o) => pred(o, near)); // (nearest first: pred may be costly)
        if (hit) return hit;
        if (all) break;
      }
      return null;
    },
    /**
     * The parked car nearest the spawn that a check can drive off in: no bike within 8 m (with a bike in reach, E enters
     * the one the figure faces), no other parked car in the 45 m ahead of it (driving W straight on must not end
     * behind a bumper), and no static collision in that corridor either (clearOfCollision: a wall, a building corner).
     */
    clearCar() {
      const clearAhead = (c, parked) => parked.every((o) => {
        if (o.id === c.id) return true;
        const dx = o.x - c.x, dz = o.z - c.z;
        const along = dx * Math.sin(c.heading) + dz * Math.cos(c.heading), side = dx * Math.cos(c.heading) - dz * Math.sin(c.heading);
        return !(along > -3 && along < 45 && Math.abs(side) < 3);
      });
      return this.find('car', (c, near) => near.bikes.every((k) => Math.hypot(k.x - c.x, k.z - c.z) > 8) && clearAhead(c, near.parked)
        && clearOfCollision(c, near.tiles), { margin: CLEAR_SCAN }); // (every tile clearOfCollision reads is there)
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
