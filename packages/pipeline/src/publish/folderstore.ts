import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import type { ObjectStore, PutMeta } from './store.js';

/**
 * DEV AND TEST ONLY: an ObjectStore in a local folder, to measure `npm run pipeline -- --bucket` without credentials
 * (NN_PIPELINE_FAKE_BUCKET=<root>, refused while S3_* variables are set: see checkRunMode). An object's bytes lie in
 * `<root>/data/<key>`, its metadata in `<root>/meta/<key>.json`; lastModified is the data file's mtime. A put writes a
 * temp file and renames it (a reader never sees half an object). Nothing outside `root` is touched.
 */
export function folderStore(root: string): ObjectStore {
  const data = (key: string) => join(root, 'data', ...key.split('/'));
  const meta = (key: string) => join(root, 'meta', ...`${key}.json`.split('/'));
  const safe = (key: string) => {
    if (!key || key.split('/').some((p) => p === '' || p === '.' || p === '..')) throw new Error(`folder store: bad key ${key}`);
    return key;
  };
  const atomic = async (path: string, body: Uint8Array | string) => {
    await mkdir(dirname(path), { recursive: true });
    const part = `${path}.${randomBytes(4).toString('hex')}.part`;
    await writeFile(part, body);
    await rename(part, path);
  };
  return {
    async list(prefix) {
      const base = join(root, 'data');
      let names: string[];
      try {
        names = (await readdir(base, { recursive: true, withFileTypes: true })).filter((e) => e.isFile() && !e.name.endsWith('.part'))
          .map((e) => relative(base, join(e.parentPath, e.name)).split(sep).join('/'));
      } catch {
        return []; // (nothing put yet)
      }
      const out: { key: string; lastModified: Date }[] = [];
      for (const key of names.filter((k) => k.startsWith(prefix)).sort()) out.push({ key, lastModified: (await stat(data(key))).mtime });
      return out;
    },
    async get(key) {
      const body = new Uint8Array(await readFile(data(safe(key))));
      const m = JSON.parse(await readFile(meta(key), 'utf8')) as PutMeta;
      return m.contentEncoding ? { body, contentEncoding: m.contentEncoding } : { body };
    },
    async put(key, body, m) {
      await atomic(meta(safe(key)), JSON.stringify(m));
      await atomic(data(key), body);
    },
    async delete(keys) {
      for (const key of keys) {
        await rm(data(safe(key)), { force: true }); // (files this store wrote, under its root)
        await rm(meta(key), { force: true });
      }
    },
  };
}
