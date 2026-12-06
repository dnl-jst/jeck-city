import { mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decodeCollision, encodeCollision, mergeCollision, type CollisionAsset } from '@nn/shared';
import { chunkGeometries, meshSource } from '../chunks.js';
import { prepareFlat } from '../chunkdrape.js';
import { boxBuilding } from '../fixture.js';
import type { Mesh } from '../streets.js';
import { TerrainFile, writeTerrainFile } from '../terrain/file.js';
import { assignObjects, type PlannedObjects } from '../tiles/objects.js';
import { tileCollision } from '../tiles/simtiles.js';
import { synthWorld, terrainHeight, type SynthWorld } from '../tiles/world.test-util.js';
import { buildBase } from './chunkinputs.js';
import { glbReuse, writeChunkGlbs, writeSimFiles, type ChunkRun } from './chunkfiles.js';
import { FileNotes, folderOutput, type WorldOutput } from './notes.js';

// A small world built through the real chunk and tile functions, twice or more into one folder with notes: every
// incremental build must equal a cold build (fresh folder, no notes) byte for byte, and build only what changed.

let scratch: string;
let world: SynthWorld;
let bumped: TerrainFile;
let bases: { a: string; b: string };

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'nn-incremental-'));
  world = synthWorld(scratch, 0, 0, 2, 2);
  // the same terrain with one grid point raised by 1 m at (470, 130) (chunk 2_0, more than a tile ring from any other chunk)
  const f = world.file;
  bumped = writeTerrainFile(join(scratch, 'bumped.bin'), { x0: f.x0, z0: f.z0, cols: f.cols, rows: f.rows, datum: f.datum }, (r, out) => {
    for (let c = 0; c < f.cols; c++) out[c] = terrainHeight(f.x0 + c, f.z0 + r) + (c === 470 && r === 130 ? 1 : 0);
  });
  bases = { a: await buildBase({ code: 'code a' }), b: await buildBase({ code: 'code b' }) };
}, 60_000);
afterAll(() => {
  world?.file.close();
  bumped?.close();
  rmSync(scratch, { recursive: true, force: true });
});

/** What can differ between two builds of the world. */
type Variant = { lamp?: [number, number]; heightB?: number; terrain?: 'bumped'; code?: 'a' | 'b'; deck?: number };

/** A road across all chunks (flat triangles, draped chunk by chunk), long triangles reaching over chunk lines. */
const road = (): Mesh => {
  const p: number[] = [], uv: number[] = [], idx: number[] = [];
  for (let x = 0; x < 600; x += 150) {
    const n = p.length / 3;
    p.push(x, 0.01, 300, x + 150, 0.01, 300, x + 150, 0.01, 310, x, 0.01, 310);
    uv.push(x, 0, x + 150, 0, x + 150, 1, x, 1);
    idx.push(n, n + 2, n + 1, n, n + 3, n + 2);
  }
  return { positions: new Float32Array(p), uv: new Float32Array(uv), indices: new Uint32Array(idx) };
};

/** Box B's roof, also in the city's collision (as the pipeline puts every building's triangles into it). */
function withRoofB(c: CollisionAsset, h: number): CollisionAsset {
  const y = 40 + h;
  const roof: CollisionAsset = {
    vertices: new Float32Array([250, y, 250, 280, y, 250, 280, y, 280, 250, y, 280]), indices: new Uint32Array([0, 2, 1, 0, 3, 2]), boundary: new Float32Array(),
  };
  return mergeCollision(c, decodeCollision(encodeCollision(roof)));
}

/**
 * A deck `up` m above the terrain over x 199…225, z 280…290 (two triangles, centroids at x ≈ 216.3 and 207.7): its
 * pieces belong to chunk 1_1, while a bike standing on it at (199.5, 282) belongs to chunk 0_1.
 */
function withDeck(c: CollisionAsset, up: number): CollisionAsset {
  const y = (x: number, z: number) => terrainHeight(x, z) + up;
  const deck: CollisionAsset = {
    vertices: new Float32Array([199, y(199, 280), 280, 225, y(225, 280), 280, 225, y(225, 290), 290, 199, y(199, 290), 290]),
    indices: new Uint32Array([0, 2, 1, 0, 3, 2]), boundary: new Float32Array(),
  };
  return mergeCollision(c, decodeCollision(encodeCollision(deck)));
}

/** Builds the world `v` into `out` with the notes in `notesDir`; `output` may wrap the folder (to fail a write). */
async function build(out: string, notesDir: string, v: Variant, output?: (o: WorldOutput) => WorldOutput) {
  const terrain = v.terrain === 'bumped' ? bumped : world.file;
  const notes = await FileNotes.open(notesDir, 'synth');
  const folder = folderOutput(out);
  const run: ChunkRun = { notes, out: output ? output(folder) : folder, base: v.code === 'b' ? bases.b : bases.a, flushMs: 0 };
  const area = { minX: 0, minZ: 0, maxX: 600, maxZ: 600 };
  const buildings = meshSource([boxBuilding('A', 30, 30, 60, 60, 10), boxBuilding('B', 250, 250, 280, 280, v.heightB ?? 12), boxBuilding('C', 450, 450, 470, 470, 8)]);
  const glb = await writeChunkGlbs(chunkGeometries(buildings, {}, {}, area, terrain, {}, { road: prepareFlat(road(), area) }, {}, glbReuse(run)), run);
  const objects: PlannedObjects = {
    ...world.objects, lamps: world.objects.lamps.map((l, i) => (i === 3 && v.lamp ? v.lamp : l)),
    bikes: [...world.objects.bikes, { x: 199.5, z: 282, heading: 0.4, type: 2, color: 0x445566 }],
  };
  const collision = tileCollision(withDeck(withRoofB(world.collision, v.heightB ?? 12), v.deck ?? 1)).chunks;
  const glbs = new Map(glb.chunks.map((c) => [c.key, { file: c.file, bytes: c.bytes }]));
  const tiles = await writeSimFiles({ terrain, collision, objects: assignObjects(objects).chunks, glbs }, run);
  return { glbBuilt: glb.built, glbKept: glb.kept, tileBuilt: tiles.built, tileKept: tiles.kept, entries: tiles.entries };
}

/** The folder's files (name → bytes), temp files and all. */
const files = (dir: string) => new Map(readdirSync(dir).sort().map((f) => [f, readFileSync(join(dir, f))]));
/** Names whose bytes differ between two folders (or that only one has). */
function changed(a: Map<string, Buffer>, b: Map<string, Buffer>): string[] {
  return [...new Set([...a.keys(), ...b.keys()])].filter((f) => !a.get(f) || !b.get(f) || !a.get(f)!.equals(b.get(f)!)).sort();
}
/** A fresh folder and notes folder. */
const fresh = () => ({ out: mkdtempSync(join(scratch, 'out-')), notes: mkdtempSync(join(scratch, 'notes-')) });
/** The world `v` built cold: no notes, empty folder. */
async function cold(v: Variant) {
  const f = fresh();
  await build(f.out, f.notes, v);
  return files(f.out);
}

const ALL_GLBS = ['0_0', '1_0', '2_0', '0_1', '1_1', '2_1', '0_2', '1_2', '2_2'];

describe('building only what changed', () => {
  it('a cold build builds every chunk; a second run with unchanged inputs builds none and leaves the world byte-identical', async () => {
    const f = fresh();
    const first = await build(f.out, f.notes, {});
    expect(first.glbBuilt).toEqual(ALL_GLBS);
    expect(first.tileBuilt).toEqual(first.entries.map((e) => e.key));
    const before = files(f.out);
    const second = await build(f.out, f.notes, {});
    expect([second.glbBuilt, second.tileBuilt]).toEqual([[], []]);
    // (kept: the nine GLBs and the two chunks the road's bounding boxes reach without a draped triangle, noted with no file)
    expect([second.glbKept, second.tileKept]).toEqual([11, first.entries.length]);
    expect(changed(before, files(f.out))).toEqual([]);
    expect(second.entries).toEqual(first.entries); // (the directory made from the notes equals the built one)
  });

  it('moving one lamp rebuilds exactly its chunk’s sim tile and objects file, no GLB', async () => {
    const f = fresh();
    await build(f.out, f.notes, {});
    const before = files(f.out);
    const r = await build(f.out, f.notes, { lamp: [256.75, 255.5] });
    expect([r.glbBuilt, r.tileBuilt]).toEqual([[], ['1_1']]);
    const after = files(f.out);
    expect(changed(before, after)).toEqual(['obj_1_1.bin', 'sim_1_1.bin']);
    expect(changed(after, await cold({ lamp: [256.75, 255.5] }))).toEqual([]);
  });

  it('changing a building rebuilds the chunks it touches: its GLB and the tiles of its collision (and the bikes standing near it)', async () => {
    const f = fresh();
    await build(f.out, f.notes, {});
    const r = await build(f.out, f.notes, { heightB: 15 });
    expect(r.glbBuilt).toEqual(['1_1']);
    // its roof's pieces lie in 1_1; 0_1 … 2_2 hold bikes or racks next to it (they stand on the surface below them)
    expect(r.tileBuilt).toContain('1_1');
    expect(changed(files(f.out), await cold({ heightB: 15 }))).toEqual([]);
    const tilesChanged = changed(files(f.out), (await (async () => { const g = fresh(); await build(g.out, g.notes, {}); return files(g.out); })()));
    expect(tilesChanged.filter((n) => n.startsWith('sim_') || n.startsWith('obj_')).every((n) => r.tileBuilt.includes(n.slice(4, -4)))).toBe(true);
  });

  it('a bike standing on a neighbour’s collision is rebuilt when that collision changes', async () => {
    const f = fresh();
    await build(f.out, f.notes, {});
    const before = files(f.out);
    const r = await build(f.out, f.notes, { deck: 1.25 });
    expect(r.glbBuilt).toEqual([]);
    expect(r.tileBuilt).toContain('1_1');
    expect(r.tileBuilt).toContain('0_1');
    const after = files(f.out);
    expect(changed(before, after)).toEqual(['sim_0_1.bin', 'sim_1_1.bin']); // (the bike's pose, the deck's pieces)
    expect(changed(after, await cold({ deck: 1.25 }))).toEqual([]);
  });

  it('changing the terrain rebuilds the chunks over the changed cells only', async () => {
    const f = fresh();
    await build(f.out, f.notes, {});
    const r = await build(f.out, f.notes, { terrain: 'bumped' });
    expect(r.glbBuilt).toEqual(['2_0']);
    // 1_1 has bikes and racks: they stand on the surfaces of the chunk and its neighbours, terrain fields included
    expect(r.tileBuilt).toEqual(['2_0', '1_1']);
    expect(changed(files(f.out), await cold({ terrain: 'bumped' }))).toEqual([]);
  });

  it('a change of the pipeline’s code rebuilds everything', async () => {
    const f = fresh();
    const first = await build(f.out, f.notes, {});
    const before = files(f.out);
    const r = await build(f.out, f.notes, { code: 'b' });
    expect(r.glbBuilt).toEqual(ALL_GLBS);
    expect(r.tileBuilt).toEqual(first.entries.map((e) => e.key));
    expect(changed(before, files(f.out))).toEqual([]); // (the code did not really change here: same files)
  });

  it('a note whose file is missing or has other bytes is ignored: that chunk is built again', async () => {
    const f = fresh();
    await build(f.out, f.notes, {});
    const before = files(f.out);
    unlinkSync(join(f.out, 'chunk_1_1.glb'));
    const sim = readFileSync(join(f.out, 'sim_0_0.bin'));
    sim[sim.length - 1] = sim[sim.length - 1]! ^ 1; // (same size, other bytes)
    writeFileSync(join(f.out, 'sim_0_0.bin'), sim);
    writeFileSync(join(f.out, 'obj_2_2.bin'), Buffer.concat([readFileSync(join(f.out, 'obj_2_2.bin')), Buffer.from([0])]));
    const r = await build(f.out, f.notes, {});
    expect([r.glbBuilt, r.tileBuilt]).toEqual([['1_1'], ['0_0', '2_2']]);
    expect(changed(before, files(f.out))).toEqual([]);
  });

  it('an interrupted run leaves notes only for chunks completely written; the next run builds the rest', async () => {
    const readNotes = (dir: string) => JSON.parse(readFileSync(join(dir, 'synth.json'), 'utf8')).notes as Record<string, unknown>;
    const a = fresh(), b = fresh();
    await build(a.out, a.notes, {});
    const oldNotes = readNotes(a.notes);
    const full = await build(b.out, b.notes, { code: 'b' }); // (the notes a whole run with code b leaves)
    const newNotes = readNotes(b.notes);
    // every chunk changes (another code hash); the write of obj_1_1.bin fails after 1_1's sim tile was written
    const failing = (o: WorldOutput): WorldOutput => ({
      has: (x) => o.has(x),
      write: async (name, data) => {
        if (name === 'obj_1_1.bin') throw new Error('disk full');
        return o.write(name, data);
      },
    });
    await expect(build(a.out, a.notes, { code: 'b' }, failing)).rejects.toThrow('disk full');
    const left = readNotes(a.notes);
    const tiles = full.entries.map((e) => e.key), failed = tiles.indexOf('1_1');
    const written = [...Object.keys(newNotes).filter((k) => k.startsWith('glb ')), ...tiles.slice(0, failed).map((k) => `tile ${k}`)];
    expect(Object.keys(left).filter((k) => JSON.stringify(left[k]) === JSON.stringify(newNotes[k])).sort()).toEqual(written.sort());
    // the others keep their old notes (the files they name are still there: they are of the same bytes)
    for (const k of tiles.slice(failed)) expect(left[`tile ${k}`]).toEqual(oldNotes[`tile ${k}`]);
    expect(readdirSync(a.out).filter((n) => n.startsWith('.'))).toEqual([]); // (no temp file left)
    const r = await build(a.out, a.notes, { code: 'b' });
    expect([r.glbBuilt, r.tileBuilt]).toEqual([[], tiles.slice(failed)]);
    expect(changed(files(a.out), files(b.out))).toEqual([]);
  });
});
