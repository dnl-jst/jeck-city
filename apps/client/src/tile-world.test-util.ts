import { drawnObjects, encodeObjTile, encodeSimTile, MANIFEST_FILE, objTileFile, type WorldManifestV3 } from '@nn/shared';
import { fixturePlan, fixtureWorld, type FixturePlan, type WorldIds } from '../../../packages/shared/src/sim/fixture.test-util';

/**
 * As the shared world-sim-tiled.test's strip: flat ground x −200..1600, z −100..100 (chunks −1..7 × −1..0), spawn at the
 * origin; car 0 at (190, 0) facing +x, car 1 at (100, 20), a bike at (50, −20), lamp 0 at (60, 30) in chunk 0_0; car 2
 * (facing −x) and lamp 1 at x = 1400 (chunk 7_0).
 */
export function stripPlan(): FixturePlan {
  const a = fixturePlan();
  const cols = 1801, rows = 201;
  a.terrain = { x0: -200, z0: -100, cols, rows, datum: 0, heights: new Float32Array(cols * rows) };
  a.boundary = [[-190, -90], [1590, -90], [1590, 90], [-190, 90]];
  a.parked = [
    { x: 190, z: 0, heading: Math.PI / 2, color: 0xff0000 },
    { x: 100, z: 20, heading: 0, color: 0x00ff00 },
    { x: 1400, z: 0, heading: -Math.PI / 2, color: 0x0000ff },
  ];
  a.bikes = [{ x: 50, z: -20, heading: 0, type: 0, color: 0x3366cc }];
  a.lamps = [[60, 30], [1400, 30]];
  a.trees = [[70, 30]];
  return a;
}

/** A tile world as the client downloads it: the version 3 manifest, every sim tile and objects file, encoded, by file name. */
export function tileFiles(a: FixturePlan = stripPlan()): { manifest: WorldManifestV3; files: Map<string, ArrayBuffer>; ids: WorldIds } {
  const w = fixtureWorld(a);
  const files = new Map<string, ArrayBuffer>();
  const chunks = w.manifest.chunks.map((e, i) => {
    const t = w.tiles[i]!, b = encodeSimTile(t), drawn = drawnObjects(t.objects);
    files.set(e.sim.file, b);
    const o = drawn && encodeObjTile(t.ix, t.iz, drawn);
    if (o) files.set(objTileFile(t.ix, t.iz), o);
    return { ...e, sim: { file: e.sim.file, bytes: b.byteLength }, obj: o ? { file: objTileFile(t.ix, t.iz), bytes: o.byteLength } : null };
  });
  const manifest = { ...w.manifest, chunks };
  files.set(MANIFEST_FILE, new TextEncoder().encode(JSON.stringify(manifest)).buffer as ArrayBuffer);
  return { manifest, files, ids: w.ids };
}
