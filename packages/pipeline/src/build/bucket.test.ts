import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isServerWorldFile, objectKey, parseWorldIndex, worldHash, worldObjectKey, type WorldIndex } from '@nn/shared';
import { chunkGeometries, meshSource } from '../chunks.js';
import { prepareFlat } from '../chunkdrape.js';
import { boxBuilding } from '../fixture.js';
import { publishWorld } from '../publish/publish.js';
import { memoryStore, type ObjectStore } from '../publish/store.js';
import type { Mesh } from '../streets.js';
import { assignObjects, type PlannedObjects } from '../tiles/objects.js';
import { tileCollision } from '../tiles/simtiles.js';
import { synthWorld, type SynthWorld } from '../tiles/world.test-util.js';
import { contentHash, finishWorldWrite, FULL_RUN_FILES, writeWorldIndex } from '../worldindex.js';
import { BucketOutput, finishBucketWorld, notesKey, StoreNotes } from './bucket.js';
import { buildBase } from './chunkinputs.js';
import { glbReuse, writeChunkGlbs, writeSimFiles, type ChunkRun } from './chunkfiles.js';
import { FileNotes, folderOutput, TEMP_FILE, type Notes, type WorldOutput } from './notes.js';

// The synthetic world of incremental.test.ts built into a bucket (an in-memory store): files are uploaded as they are
// finished, the notes live in the store under builds/, and only the server's files stay in the local folder.

let scratch: string;
let world: SynthWorld;
let bases: { a: string; b: string };
/** The world built the local way (folder, index.json): its index is what every bucket run must publish. */
let reference: { index: Buffer; hash: string; dir: string };

const AREA = 'synth';

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'nn-bucket-'));
  world = synthWorld(scratch, 0, 0, 2, 2);
  bases = { a: await buildBase({ code: 'code a' }), b: await buildBase({ code: 'code b' }) };
  const dir = mkdtempSync(join(scratch, 'local-'));
  const notes = await FileNotes.open(mkdtempSync(join(scratch, 'notes-')), AREA);
  const r = await buildInto({ notes, out: folderOutput(dir), base: bases.a, flushMs: 0 }, {});
  await notes.flush({ prune: true });
  await finishWorldWrite(dir, FULL_RUN_FILES, r.produced, TEMP_FILE);
  await writeWorldIndex(dir);
  const index = readFileSync(join(dir, 'index.json'));
  reference = { index, hash: await worldHash(new Uint8Array(index).buffer), dir };
}, 60_000);
afterAll(() => {
  world?.file.close();
  rmSync(scratch, { recursive: true, force: true });
});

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

type Variant = { lamp?: [number, number] };

/**
 * The world's files through `run` as main writes them: the chunk GLBs, the sim tiles and objects files, then the files
 * rebuilt every run (a model, a map tile, the manifest). `afterGlbs` runs once the GLBs are written.
 */
async function buildInto(run: ChunkRun, v: Variant, afterGlbs?: () => void | Promise<void>) {
  const area = { minX: 0, minZ: 0, maxX: 600, maxZ: 600 };
  const buildings = meshSource([boxBuilding('A', 30, 30, 60, 60, 10), boxBuilding('B', 250, 250, 280, 280, 12), boxBuilding('C', 450, 450, 470, 470, 8)]);
  const glb = await writeChunkGlbs(chunkGeometries(buildings, {}, {}, area, world.file, {}, { road: prepareFlat(road(), area) }, {}, glbReuse(run)), run);
  await afterGlbs?.();
  const objects: PlannedObjects = { ...world.objects, lamps: world.objects.lamps.map((l, i) => (i === 3 && v.lamp ? v.lamp : l)) };
  const glbs = new Map(glb.chunks.map((c) => [c.key, { file: c.file, bytes: c.bytes }]));
  const tiles = await writeSimFiles({ terrain: world.file, collision: tileCollision(world.collision).chunks, objects: assignObjects(objects).chunks, glbs }, run);
  await run.out.write('model_x.glb', Buffer.from('glTF model '.repeat(200)));
  await run.out.write('map_0_0.json', Buffer.from(JSON.stringify({ roads: [[0, 0, 600, 600]] })));
  await run.out.write('car_x.glb', Buffer.from('glTF car '.repeat(100)));
  await run.out.write('roadgraph.json', Buffer.from(JSON.stringify({ nodes: [], edges: [] })));
  await run.out.write('manifest.json', Buffer.from(JSON.stringify({ chunks: tiles.entries })));
  const produced = new Set([
    ...glb.chunks.map((c) => c.file), ...tiles.entries.flatMap((e) => [e.sim.file, ...(e.obj ? [e.obj.file] : [])]), 'model_x.glb', 'map_0_0.json',
  ]);
  return { glbBuilt: glb.built, tileBuilt: tiles.built, entries: tiles.entries, produced };
}

/** A bucket run of the world `v` into `dir` against `store` (notes in the store; `fallback`: local notes to merge). */
async function bucketBuild(dir: string, store: ObjectStore, v: Variant & { code?: 'a' | 'b' } = {}, o: { fallback?: Notes; afterGlbs?: (out: BucketOutput) => void | Promise<void> } = {}) {
  const out = await BucketOutput.open(store, dir);
  const notes = await StoreNotes.open(store, AREA, out, o.fallback);
  const r = await buildInto({ notes, out, base: v.code === 'b' ? bases.b : bases.a, flushMs: 0 }, v, () => o.afterGlbs?.(out));
  const world = await finishBucketWorld({ out, notes, dir, produced: r.produced, stale: FULL_RUN_FILES });
  return { ...r, ...world, stats: out.stats };
}

/** The store's bytes of `key`, decoded. */
async function stored(store: ObjectStore, key: string): Promise<Buffer> {
  const { body, contentEncoding } = await store.get(key);
  return Buffer.from(contentEncoding === 'br' ? brotliDecompressSync(body) : body);
}

/** A store that records every get and every put, and lets a put fail (`fail`) or vanish (`drop`: answers ok, stores nothing). */
function spy(inner: ObjectStore, o: { fail?: (key: string) => boolean; drop?: (key: string) => boolean } = {}) {
  const gets: string[] = [], puts: string[] = [];
  const store: ObjectStore = {
    list: (prefix) => inner.list(prefix),
    get: (key) => { gets.push(key); return inner.get(key); },
    put: async (key, body, meta) => {
      if (o.fail?.(key)) throw new Error(`upload of ${key} failed`);
      puts.push(key);
      if (!o.drop?.(key)) await inner.put(key, body, meta);
    },
    delete: (keys) => inner.delete(keys),
  };
  return { store, gets, puts };
}

const keys = async (store: ObjectStore, prefix: string) => (await store.list(prefix)).map((o) => o.key).sort();
const localFiles = (dir: string) => readdirSync(dir).sort();
const refIndex = (): WorldIndex => parseWorldIndex(JSON.parse(reference.index.toString('utf8')));
const keyOf = (name: string) => objectKey(name, refIndex().files[name]!.hash);
/** Every file the bucket's notes name is in the bucket. */
async function notesNameOnlyStored(store: ObjectStore) {
  if (!(await keys(store, notesKey(AREA))).length) return;
  const notes = JSON.parse((await stored(store, notesKey(AREA))).toString('utf8')).notes as Record<string, { files: { name: string; hash: string }[] }>;
  const objects = new Set(await keys(store, 'objects/'));
  const missing = Object.values(notes).flatMap((n) => n.files).filter((f) => !objects.has(objectKey(f.name, f.hash)));
  expect(missing).toEqual([]);
}
const fresh = () => mkdtempSync(join(scratch, 'out-'));

describe('building into the bucket', () => {
  it('uploads every finished file under its content hash during the run and worlds/<hash>.json last; only the server files stay local', async () => {
    const mem = memoryStore();
    const dir = fresh();
    let glbsStored: string[] = [];
    const r = await bucketBuild(dir, mem, {}, { afterGlbs: async () => { glbsStored = await keys(mem, 'objects/'); } });
    // the same world as the local build, byte for byte (index.json and its hash)
    expect(r.worldHash).toBe(reference.hash);
    expect(readFileSync(join(dir, 'index.json')).equals(reference.index)).toBe(true);
    const index = refIndex();
    // the GLBs were in the store as soon as they were written (before a tile was built)
    const glbNames = Object.keys(index.files).filter((n) => n.startsWith('chunk_'));
    expect(glbNames.length).toBeGreaterThan(0);
    for (const name of glbNames) expect(glbsStored).toContain(keyOf(name));
    for (const [name, e] of Object.entries(index.files)) expect(contentHash(await stored(mem, objectKey(name, e.hash))), name).toBe(e.hash);
    expect(mem.puts.at(-1)).toBe(worldObjectKey(r.worldHash));
    expect(mem.puts.filter((k) => k.startsWith('worlds/'))).toEqual([worldObjectKey(r.worldHash)]);
    expect((await stored(mem, worldObjectKey(r.worldHash))).equals(reference.index)).toBe(true);
    // the content types and encoding of world:publish
    expect(mem.meta.get(keyOf(glbNames[0]!))?.contentType).toBe('model/gltf-binary');
    expect(mem.meta.get(keyOf('manifest.json'))).toMatchObject({ contentType: 'application/json', cacheControl: 'public, max-age=31536000, immutable' });
    // locally: index.json, the manifest and the sim tiles, nothing else
    expect(localFiles(dir)).toEqual(Object.keys(index.files).filter(isServerWorldFile).concat('index.json').sort());
    for (const name of localFiles(dir).filter((n) => n !== 'index.json')) expect(readFileSync(join(dir, name)).equals(readFileSync(join(reference.dir, name))), name).toBe(true);
    expect(r.stats.uploaded).toBe(new Set(Object.entries(index.files).map(([n, e]) => objectKey(n, e.hash))).size);
  });

  it('into a folder holding a complete local world: afterwards only the server files and the index are there, all of the new world', async () => {
    const mem = memoryStore();
    const dir = fresh();
    cpSync(reference.dir, dir, { recursive: true });
    // an outdated local copy of a GLB and an objects file (from an older local run), and a file the pipeline never writes
    writeFileSync(join(dir, 'chunk_1_1.glb'), 'old glTF');
    writeFileSync(join(dir, 'obj_1_1.bin'), 'old');
    writeFileSync(join(dir, 'README.txt'), 'mine');
    const r = await bucketBuild(dir, mem);
    expect(r.worldHash).toBe(reference.hash);
    const index = refIndex();
    expect(localFiles(dir)).toEqual([...Object.keys(index.files).filter(isServerWorldFile), 'index.json', 'README.txt'].sort());
    for (const name of localFiles(dir).filter(isServerWorldFile).filter((n) => n !== 'index.json')) expect(contentHash(readFileSync(join(dir, name))), name).toBe(index.files[name]!.hash);
    expect(readFileSync(join(dir, 'README.txt'), 'utf8')).toBe('mine');
  });

  it('keeps its notes in the store under builds/: a second run builds nothing and uploads no object and no notes', async () => {
    const mem = memoryStore();
    const dir = fresh();
    const first = await bucketBuild(dir, mem);
    expect(await keys(mem, 'builds/')).toEqual([notesKey(AREA)]);
    const notes = JSON.parse((await stored(mem, notesKey(AREA))).toString('utf8'));
    expect(notes).toMatchObject({ format: 1, area: AREA });
    expect(Object.keys(notes.notes)).toContain('glb 1_1');
    expect(Object.keys(notes.notes)).toContain(`tile ${first.entries[0]!.key}`);
    expect(mem.meta.get(notesKey(AREA))?.cacheControl).toBe('no-cache'); // (rewritten by every run that changes something)
    await notesNameOnlyStored(mem);
    const before = mem.puts.length;
    const second = await bucketBuild(dir, mem);
    expect([second.glbBuilt, second.tileBuilt]).toEqual([[], []]);
    expect(second.worldHash).toBe(reference.hash);
    // (worlds/<hash>.json is written again, as world:publish does: it marks the world as the newest for world:prune)
    expect(mem.puts.slice(before)).toEqual([worldObjectKey(reference.hash)]);
    expect(second.stats).toMatchObject({ uploaded: 0, downloaded: 0 });
  });

  it('a second run on an empty local folder with a full store builds nothing and downloads only the server files', async () => {
    const mem = memoryStore();
    const first = fresh();
    await bucketBuild(first, mem);
    const s = spy(mem);
    const dir = fresh();
    const r = await bucketBuild(dir, s.store);
    expect([r.glbBuilt, r.tileBuilt]).toEqual([[], []]);
    expect(r.worldHash).toBe(reference.hash);
    expect(s.puts).toEqual([worldObjectKey(reference.hash)]);
    const sims = Object.keys(refIndex().files).filter((n) => /^sim_/.test(n));
    // the notes and every sim tile once (a sim tile and an objects file of the same bytes would share an object: none here)
    expect(s.gets.sort()).toEqual([notesKey(AREA), ...sims.map(keyOf)].sort());
    expect(localFiles(dir)).toEqual(localFiles(first));
    for (const name of localFiles(dir)) expect(readFileSync(join(dir, name)).equals(readFileSync(join(first, name))), name).toBe(true);
    expect(r.stats.downloaded).toBe(sims.length);
  });

  it('an upload that fails aborts the run before worlds/<hash>.json exists, and no note names the missing object', async () => {
    const mem = memoryStore();
    const failing = keyOf('chunk_1_1.glb');
    const s = spy(mem, { fail: (key) => key === failing });
    const dir = fresh();
    await expect(bucketBuild(dir, s.store)).rejects.toThrow(`upload of ${failing} failed`);
    expect(await keys(mem, 'worlds/')).toEqual([]);
    expect(await keys(mem, 'objects/')).not.toContain(failing);
    await notesNameOnlyStored(mem);
    expect(localFiles(dir)).not.toContain('index.json');
    // the last upload of the run (the manifest's) fails: the end of the run reports it, not a later write
    const last = keyOf('manifest.json');
    const s2 = spy(memoryStore(), { fail: (key) => key === last });
    await expect(bucketBuild(fresh(), s2.store)).rejects.toThrow(`upload of ${last} failed`);
    expect(s2.puts.filter((k) => k.startsWith('worlds/'))).toEqual([]);
  });

  it('a note whose object left the bucket (world:prune) is not kept: that chunk is built and uploaded again', async () => {
    const mem = memoryStore();
    await bucketBuild(fresh(), mem);
    await mem.delete([keyOf('chunk_1_1.glb'), keyOf('sim_0_0.bin')]);
    const s = spy(mem);
    const r = await bucketBuild(fresh(), s.store);
    expect([r.glbBuilt, r.tileBuilt]).toEqual([['1_1'], ['0_0']]);
    expect(r.worldHash).toBe(reference.hash);
    expect(s.puts.filter((k) => k.startsWith('objects/')).sort()).toEqual([keyOf('chunk_1_1.glb'), keyOf('sim_0_0.bin')].sort());
  });

  it('a world whose index lists a file the bucket lacks never gets its worlds/<hash>.json', async () => {
    const mem = memoryStore();
    const lost = keyOf('obj_1_1.bin');
    const s = spy(mem, { drop: (key) => key === lost }); // (the store says ok, but the object is not there)
    const dir = fresh();
    await expect(bucketBuild(dir, s.store)).rejects.toThrow(/missing from the bucket/);
    expect(await keys(mem, 'worlds/')).toEqual([]);
    expect(localFiles(dir)).not.toContain('index.json');
  });

  it('an interrupted run resumed later uploads only what is missing', async () => {
    const mem = memoryStore();
    const dir = fresh();
    // the run stops at the first upload of a sim tile (the GLBs are all up, some tiles too, maybe)
    let n = 0;
    const s1 = spy(mem, { fail: (key) => key.endsWith('.bin') && ++n === 5 });
    await expect(bucketBuild(dir, s1.store)).rejects.toThrow(/upload of .* failed/);
    const after1 = new Set(await keys(mem, 'objects/'));
    expect(after1.size).toBeGreaterThan(0);
    await notesNameOnlyStored(mem);
    const s2 = spy(mem);
    const r = await bucketBuild(dir, s2.store);
    expect(r.worldHash).toBe(reference.hash);
    expect(r.glbBuilt).toEqual([]); // (their notes were saved before the tiles began)
    const objectPuts = s2.puts.filter((k) => k.startsWith('objects/'));
    expect(objectPuts.filter((k) => after1.has(k))).toEqual([]);
    const needed = new Set(Object.entries(refIndex().files).map(([name, e]) => objectKey(name, e.hash)));
    expect(new Set(objectPuts)).toEqual(new Set([...needed].filter((k) => !after1.has(k))));
  });

  it('two runs at once into one bucket both publish the same world; the notes name only stored objects', async () => {
    const mem = memoryStore();
    const [a, b] = await Promise.all([bucketBuild(fresh(), mem), bucketBuild(fresh(), mem)]);
    expect([a.worldHash, b.worldHash]).toEqual([reference.hash, reference.hash]);
    await notesNameOnlyStored(mem);
    const r = await bucketBuild(fresh(), mem);
    expect([r.glbBuilt, r.tileBuilt]).toEqual([[], []]);
  });

  it('local notes fill in for keys the bucket has no note of: a world built locally and published is not built again', async () => {
    const mem = memoryStore();
    await publishWorld(reference.dir, mem);
    const local = mkdtempSync(join(scratch, 'notes-'));
    const notes = await FileNotes.open(local, AREA);
    await buildInto({ notes, out: folderOutput(mkdtempSync(join(scratch, 'local-'))), base: bases.a, flushMs: 0 }, {});
    await notes.flush({ prune: true });
    const before = readFileSync(join(local, `${AREA}.json`));
    const r = await bucketBuild(fresh(), mem, {}, { fallback: await FileNotes.open(local, AREA) });
    expect([r.glbBuilt, r.tileBuilt]).toEqual([[], []]);
    expect(r.stats.uploaded).toBe(0);
    expect(await keys(mem, 'builds/')).toEqual([notesKey(AREA)]); // (written to the bucket only)
    expect(readFileSync(join(local, `${AREA}.json`)).equals(before)).toBe(true);
    // but a local note whose files the bucket lacks is not kept: another code hash builds everything
    const other = await bucketBuild(fresh(), memoryStore(), { code: 'b' }, { fallback: await FileNotes.open(local, AREA) });
    expect(other.glbBuilt.length).toBeGreaterThan(0);
  });

  it('a changed lamp uploads exactly its chunk’s new sim tile and objects file', async () => {
    const mem = memoryStore();
    const dir = fresh();
    await bucketBuild(dir, mem);
    const s = spy(mem);
    const r = await bucketBuild(dir, s.store, { lamp: [256.75, 255.5] });
    expect([r.glbBuilt, r.tileBuilt]).toEqual([[], ['1_1']]);
    const index = parseWorldIndex(JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')));
    const key = (n: string) => objectKey(n, index.files[n]!.hash);
    const objectPuts = s.puts.filter((k) => k.startsWith('objects/'));
    expect(objectPuts).toContain(key('sim_1_1.bin'));
    expect(objectPuts).toContain(key('obj_1_1.bin'));
    // (and the manifest, should its bytes have changed: its entries hold only sizes and counts)
    expect(objectPuts.filter((k) => ![key('sim_1_1.bin'), key('obj_1_1.bin'), key('manifest.json')].includes(k))).toEqual([]);
    expect(s.puts.filter((k) => !k.startsWith('objects/'))).toEqual([notesKey(AREA), worldObjectKey(r.worldHash)]);
  });
});
