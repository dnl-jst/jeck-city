import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { contentHash } from '../worldindex.js';
import { areaKey, FileNotes, folderOutput, reusable } from './notes.js';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'notes-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const note = (input: string, ...files: [string, string][]) => ({ input, files: files.map(([name, body]) => ({ name, hash: contentHash(Buffer.from(body)), bytes: Buffer.byteLength(body) })) });

describe('FileNotes', () => {
  it('a flushed note comes back in the next run; one file per area, written by rename (no temp file left)', async () => {
    const a = await FileNotes.open(join(dir, 'builds'), 'area1');
    expect(a.get('glb 0_0')).toBeUndefined();
    a.set('glb 0_0', note('i1', ['chunk_0_0.glb', 'x']));
    await a.flush();
    expect(await readdir(join(dir, 'builds'))).toEqual(['area1.json']);
    const b = await FileNotes.open(join(dir, 'builds'), 'area1');
    expect(b.get('glb 0_0')).toEqual(note('i1', ['chunk_0_0.glb', 'x']));
    expect((await FileNotes.open(join(dir, 'builds'), 'area2')).get('glb 0_0')).toBeUndefined();
  });

  it('a note set but not flushed is not there for the next run', async () => {
    const a = await FileNotes.open(dir, 'a');
    a.set('glb 0_0', note('i1'));
    await a.flush();
    a.set('glb 1_0', note('i2'));
    expect((await FileNotes.open(dir, 'a')).get('glb 1_0')).toBeUndefined();
  });

  it('an unreadable, foreign or malformed file counts as no notes', async () => {
    await writeFile(join(dir, 'a.json'), '{ not json');
    expect((await FileNotes.open(dir, 'a')).size).toBe(0);
    await writeFile(join(dir, 'a.json'), JSON.stringify({ format: 1, area: 'b', notes: { k: note('i') } }));
    expect((await FileNotes.open(dir, 'a')).size).toBe(0);
    await writeFile(join(dir, 'a.json'), JSON.stringify({ format: 1, area: 'a', notes: { k: { input: 'i', files: [{ name: 'x' }] }, j: note('i') } }));
    const n = await FileNotes.open(dir, 'a');
    expect([n.get('k'), n.get('j')]).toEqual([undefined, note('i')]);
  });

  it('prune drops the keys this run did not set', async () => {
    const a = await FileNotes.open(dir, 'a');
    for (const k of ['x', 'y', 'z']) a.set(k, note(k));
    await a.flush();
    const b = await FileNotes.open(dir, 'a');
    b.set('x', b.get('x')!);
    b.set('y', note('y2'));
    await b.flush({ prune: true });
    const c = await FileNotes.open(dir, 'a');
    expect([c.get('x'), c.get('y'), c.get('z')]).toEqual([note('x'), note('y2'), undefined]);
  });

  it('open removes the temp files an aborted flush of this area left (older than an hour), nothing else', async () => {
    const old = ['a.json.123.0badcafe.part', 'a.json.9.00000000.part'];
    const keep = ['a.json.124.deadbeef.part' /* (recent: a flush may be writing it) */, 'b.json.1.0badcafe.part', 'a.json.x.0badcafe.part', 'a.json', 'xa.json.1.0badcafe.part'];
    for (const n of [...old, ...keep]) await writeFile(join(dir, n), n === 'a.json' ? JSON.stringify({ format: 1, area: 'a', notes: { k: note('i') } }) : '{}');
    const hourAgo = new Date(Date.now() - 3600_000 - 60_000);
    for (const n of [...old, ...keep.slice(1)]) await utimes(join(dir, n), hourAgo, hourAgo);
    const n = await FileNotes.open(dir, 'a');
    expect(n.get('k')).toEqual(note('i'));
    expect((await readdir(dir)).sort()).toEqual([...keep].sort());
  });

  it('areaKey depends on every boundary point', () => {
    const b = [{ x: 0, z: 0 }, { x: 10, z: 0 }, { x: 10, z: 10 }];
    expect(areaKey(b)).toMatch(/^[0-9a-f]{32}$/);
    expect(areaKey(b)).toBe(areaKey(b.map((p) => ({ ...p }))));
    expect(areaKey([...b.slice(0, 2), { x: 10, z: 10.01 }])).not.toBe(areaKey(b));
  });
});

describe('folderOutput and reusable', () => {
  it('write puts the bytes under the name (no temp file left) and returns the note entry', async () => {
    const out = folderOutput(dir);
    const f = await out.write('sim_0_0.bin', Buffer.from('abc'));
    expect(f).toEqual({ name: 'sim_0_0.bin', hash: contentHash(Buffer.from('abc')), bytes: 3 });
    expect(await readdir(dir)).toEqual(['sim_0_0.bin']);
    expect(await readFile(join(dir, 'sim_0_0.bin'), 'utf8')).toBe('abc');
    expect(await out.has(f)).toBe(true);
  });

  it('a note is reusable only with the same input and every file there with its noted bytes', async () => {
    const out = folderOutput(dir);
    const notes = await FileNotes.open(dir, 'a');
    const sim = await out.write('sim_0_0.bin', Buffer.from('abc'));
    const obj = await out.write('obj_0_0.bin', Buffer.from('de'));
    notes.set('tile 0_0', { input: 'i1', files: [sim, obj] });
    expect(await reusable(notes, out, 'tile 0_0', 'i1')).toEqual({ input: 'i1', files: [sim, obj] });
    expect(await reusable(notes, out, 'tile 0_0', 'i2')).toBeUndefined(); // other input
    expect(await reusable(notes, out, 'tile 1_0', 'i1')).toBeUndefined(); // no note
    await writeFile(join(dir, 'obj_0_0.bin'), 'dx'); // same size, other bytes
    expect(await reusable(notes, out, 'tile 0_0', 'i1')).toBeUndefined();
    await writeFile(join(dir, 'obj_0_0.bin'), 'de');
    expect(await reusable(notes, out, 'tile 0_0', 'i1')).toBeDefined();
    await rm(join(dir, 'sim_0_0.bin')); // missing
    expect(await reusable(notes, out, 'tile 0_0', 'i1')).toBeUndefined();
  });

  it('a note without files (a chunk that turned out empty) is reusable', async () => {
    const notes = await FileNotes.open(dir, 'a');
    notes.set('glb 4_4', { input: 'i', files: [] });
    expect(await reusable(notes, folderOutput(dir), 'glb 4_4', 'i')).toEqual({ input: 'i', files: [] });
  });
});
