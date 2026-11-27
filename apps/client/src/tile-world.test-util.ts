import { encodeSimTile, TILE_MANIFEST_FILE, type WorldAssets, type WorldManifestV3 } from '@nn/shared';
import { fixtureAssets, fixtureWorld, type WorldIds } from '../../../packages/shared/src/sim/fixture.test-util';

/**
 * As the shared world-sim-tiled.test's strip: flat ground x −200..1600, z −100..100 (chunks −1..7 × −1..0), spawn at the
 * origin; car 0 at (190, 0) facing +x, car 1 at (100, 20), a bike at (50, −20), lamp 0 at (60, 30) in chunk 0_0; car 2
 * (facing −x) and lamp 1 at x = 1400 (chunk 7_0).
 */
export function stripAssets(): WorldAssets {
  const a = fixtureAssets();
  const cols = 1801, rows = 201;
  a.terrain = { x0: -200, z0: -100, cols, rows, datum: 0, heights: new Float32Array(cols * rows) };
  a.manifest.boundary = [[-190, -90], [1590, -90], [1590, 90], [-190, 90]];
  a.collision = { ...a.collision, boundary: new Float32Array(a.manifest.boundary.flat()) };
  a.manifest.parked = [
    { x: 190, z: 0, heading: Math.PI / 2, color: 0xff0000 },
    { x: 100, z: 20, heading: 0, color: 0x00ff00 },
    { x: 1400, z: 0, heading: -Math.PI / 2, color: 0x0000ff },
  ];
  a.manifest.bikes = [{ x: 50, z: -20, heading: 0, type: 0, color: 0x3366cc }];
  a.manifest.lamps = [[60, 30], [1400, 30]];
  a.manifest.trees = [[70, 30]];
  return a;
}

/** A tile world as the client downloads it: the version 3 manifest and every sim tile, encoded, by file name. */
export function tileFiles(a: WorldAssets = stripAssets()): { manifest: WorldManifestV3; files: Map<string, ArrayBuffer>; ids: WorldIds } {
  const w = fixtureWorld(a);
  let base = 0;
  for (const t of w.tiles) for (const h of t.terrain.heights) base = Math.min(base, h);
  const files = new Map<string, ArrayBuffer>();
  const chunks = w.manifest.chunks.map((e, i) => {
    const b = encodeSimTile(w.tiles[i]!, base);
    files.set(e.sim.file, b);
    return { ...e, sim: { file: e.sim.file, bytes: b.byteLength } };
  });
  const manifest = { ...w.manifest, chunks };
  files.set(TILE_MANIFEST_FILE, new TextEncoder().encode(JSON.stringify(manifest)).buffer as ArrayBuffer);
  return { manifest, files, ids: w.ids };
}
