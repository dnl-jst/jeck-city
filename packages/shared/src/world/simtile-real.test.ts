import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { parseManifestV3 } from '../assets/manifest';
import { MANIFEST_FILE } from '../assets/world-index';
import { decodeSimTile, encodeSimTile, SIM_TILE_VERSION, type SimTile } from './simtile';

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const TILE_DIR = (process.env.NN_TILE_WORLD ?? 'data/reference/world-s2').replace(/^(?!\/)/, REPO).replace(/\/?$/, '/');
const have = existsSync(TILE_DIR + MANIFEST_FILE);

/** The terrain of a stage 2 tile (version 1: float64 world base, heights Float32(base + cm/100)), read by hand. */
function stage2Terrain(buf: ArrayBuffer): SimTile['terrain'] {
  const v = new DataView(buf);
  for (let i = 0; i < v.getUint32(16, true); i++) {
    if (v.getUint32(20 + 12 * i, true) !== 1) continue;
    const o = v.getUint32(24 + 12 * i, true);
    const x0 = v.getFloat64(o, true), z0 = v.getFloat64(o + 8, true), datum = v.getFloat64(o + 16, true), base = v.getFloat64(o + 24, true);
    const cols = v.getUint32(o + 32, true), rows = v.getUint32(o + 36, true);
    const heights = new Float32Array(cols * rows);
    for (let k = 0; k < heights.length; k++) heights[k] = base + v.getUint16(o + 40 + 2 * k, true) / 100;
    return { x0, z0, cols, rows, datum, heights };
  }
  throw new Error('no terrain section');
}

const read = (file: string): ArrayBuffer => {
  const b = readFileSync(TILE_DIR + file);
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
};

test.skipIf(!have)('20 real tiles: every terrain cell decodes to the same Float32 bits as in the stage 2 tile (or, in a rebuilt world, on the centimetre lattice)', () => {
  const chunks = parseManifestV3(JSON.parse(readFileSync(TILE_DIR + MANIFEST_FILE, 'utf8'))).chunks;
  const picked = Array.from({ length: 20 }, (_, k) => chunks[Math.floor((k * chunks.length) / 20)]!);
  let cells = 0, differ = 0;
  for (const e of picked) {
    const buf = read(e.sim.file);
    const version = new DataView(buf).getUint32(4, true);
    if (version === 1) {
      // stage 2 tile: its heights re-encoded with the tile's own base decode bit for bit as before
      const terrain = stage2Terrain(buf);
      const back = decodeSimTile(encodeSimTile({ ix: e.ix, iz: e.iz, terrain, pieces: [], vertices: new Float32Array(0), objects: { lamps: [], trees: [], parked: [], bikes: [], racks: [], shops: [], tramStops: [] } })).terrain;
      const a = new Uint32Array(terrain.heights.buffer), b = new Uint32Array(back.heights.buffer);
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) differ++;
      cells += a.length;
    } else {
      expect(version).toBe(SIM_TILE_VERSION);
      // rebuilt tile: every height is Float32 of whole centimetres, and encoding it again gives the same bytes
      const t = decodeSimTile(buf, e.sim.file);
      for (const h of t.terrain.heights) if (h !== Math.fround(Math.round(h * 100) / 100)) differ++;
      cells += t.terrain.heights.length;
      expect(new Uint8Array(encodeSimTile(t))).toEqual(new Uint8Array(buf));
    }
  }
  expect(cells).toBeGreaterThan(20 * 200 * 200 * 0.5); // (most of the picked chunks have terrain)
  expect(differ).toBe(0);
  console.log(`simtile-real: ${picked.length} tiles, ${cells} cells compared, ${differ} differ`);
});
