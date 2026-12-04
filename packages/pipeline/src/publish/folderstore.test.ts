import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { folderStore } from './folderstore.js';

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'folderstore-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const meta = { contentType: 'application/json', cacheControl: 'no-cache' };

it('folderStore keeps what is put (bytes, encoding), lists by prefix, deletes', async () => {
  const s = folderStore(join(root, 'bucket'));
  expect(await s.list('objects/')).toEqual([]);
  await s.put('objects/ab/abc.bin', new Uint8Array([1, 2, 3]), { ...meta, contentEncoding: 'br' });
  await s.put('objects/cd/cde.glb', new Uint8Array([4]), meta);
  await s.put('builds/a.json', new Uint8Array([5]), meta);
  expect((await s.list('objects/')).map((o) => o.key)).toEqual(['objects/ab/abc.bin', 'objects/cd/cde.glb']);
  expect((await s.list('')).map((o) => o.key)).toEqual(['builds/a.json', 'objects/ab/abc.bin', 'objects/cd/cde.glb']);
  expect((await s.list('objects/'))[0]!.lastModified).toBeInstanceOf(Date);
  expect(await s.get('objects/ab/abc.bin')).toEqual({ body: new Uint8Array([1, 2, 3]), contentEncoding: 'br' });
  expect(await s.get('objects/cd/cde.glb')).toEqual({ body: new Uint8Array([4]) });
  await s.put('builds/a.json', new Uint8Array([6]), meta); // (overwritten)
  expect((await s.get('builds/a.json')).body).toEqual(new Uint8Array([6]));
  await s.delete(['objects/ab/abc.bin']);
  expect((await s.list('objects/')).map((o) => o.key)).toEqual(['objects/cd/cde.glb']);
  await expect(s.get('objects/ab/abc.bin')).rejects.toThrow();
  for (const bad of ['../x', 'a//b', '', 'a/./b']) await expect(s.put(bad, new Uint8Array(), meta), bad).rejects.toThrow(/bad key/);
  expect(await readdir(root)).toEqual(['bucket']); // (nothing outside its root)
});
