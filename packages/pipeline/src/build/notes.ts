import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { contentHash } from '../worldindex.js';

/** One output file as a note records it: name in the world folder, contentHash of its bytes, size. */
export type NoteFile = { name: string; hash: string; bytes: number };
/** What a chunk's file kind was last built from (`input`, a hash of its inputs) and the files that build wrote. */
export type Note = { input: string; files: NoteFile[] };

/**
 * The notes of one world area: key (a file kind and a chunk, e.g. `glb 3_-2`) → its note. `set` replaces a key's note;
 * `flush` makes everything set so far durable (a note is set only once its files are completely written, so whatever
 * a flush saved describes files that existed); `prune`: the final flush may drop the keys this run never set (chunks
 * that no longer exist; a kept chunk's note is set again). FileNotes keeps them in a file, StoreNotes in the bucket.
 */
export interface Notes {
  get(key: string): Note | undefined;
  set(key: string, note: Note): void;
  flush(o?: { prune?: boolean }): Promise<void>;
}

/** Where a world's files go: whether a noted file is there with its bytes, and writing one (atomically) with its note entry. */
export interface WorldOutput {
  has(f: NoteFile): Promise<boolean>;
  write(name: string, data: Uint8Array): Promise<NoteFile>;
}

const NOTES_FORMAT = 1;

/** The temp files folderOutput writes in a world folder (`.<name>.<8 hex>.part`), exactly. */
export const TEMP_FILE = /^\.[^/]+\.[0-9a-f]{8}\.part$/;

/** The key of a world area's notes: a hash over its boundary (the area definition: the OSM boundary of the play area). */
export function areaKey(boundary: readonly { x: number; z: number }[]): string {
  const h = createHash('sha256');
  h.update(new Uint8Array(Float64Array.from(boundary.flatMap((p) => [p.x, p.z])).buffer));
  return h.digest('hex').slice(0, 32);
}

/** A flushed notes file's temp file older than this is left from an aborted run (a flush takes milliseconds). */
const STALE_PART_MS = 3600_000;

const isNote = (n: unknown): n is Note => {
  const o = n as Note;
  return typeof o === 'object' && o !== null && typeof o.input === 'string' && Array.isArray(o.files) &&
    o.files.every((f) => typeof f === 'object' && f !== null && typeof f.name === 'string' && typeof f.hash === 'string' && Number.isInteger(f.bytes));
};

/** The notes of `area` in a notes file's text (`{ format, area, notes }`); a malformed, foreign or other-format text gives none. */
export function parseNotes(text: string, area: string): Map<string, Note> {
  const notes = new Map<string, Note>();
  try {
    const j = JSON.parse(text) as { format?: unknown; area?: unknown; notes?: Record<string, unknown> };
    if (j.format === NOTES_FORMAT && j.area === area && j.notes && typeof j.notes === 'object')
      for (const [k, n] of Object.entries(j.notes)) if (isNote(n)) notes.set(k, n);
  } catch { /* unreadable: no notes */ }
  return notes;
}

/** A notes file's text: `{ format, area, notes }` with the keys sorted (the same notes give the same bytes). */
export function notesText(area: string, notes: ReadonlyMap<string, Note>): string {
  const sorted: Record<string, Note> = {};
  for (const k of [...notes.keys()].sort()) sorted[k] = notes.get(k)!;
  return JSON.stringify({ format: NOTES_FORMAT, area, notes: sorted });
}

/** A copy of `note` with only its fields (no stray properties of the caller's objects). */
export const copyNote = (note: Note): Note => ({ input: note.input, files: note.files.map((f) => ({ name: f.name, hash: f.hash, bytes: f.bytes })) });

/**
 * Notes in one JSON file per area: `<dir>/<area>.json`, `{ format, area, notes: { key: Note } }` with sorted keys.
 * A missing, unreadable or foreign file counts as no notes (everything is built). flush writes a temp file of its own
 * and renames it into place (atomic: a reader sees the old or the new file, never half of one). `open` removes the
 * temp files of this area's notes that an aborted flush left (older than an hour: a running flush is never touched).
 */
export class FileNotes implements Notes {
  private seen = new Set<string>();
  private constructor(readonly path: string, private readonly area: string, private notes: Map<string, Note>) {}

  static async open(dir: string, area: string): Promise<FileNotes> {
    const path = join(dir, `${area}.json`);
    await removeStaleParts(dir, area);
    let text = '';
    try {
      text = await readFile(path, 'utf8');
    } catch { /* none yet: no notes */ }
    return new FileNotes(path, area, parseNotes(text, area));
  }

  get size(): number {
    return this.notes.size;
  }

  get(key: string): Note | undefined {
    return this.notes.get(key);
  }

  set(key: string, note: Note): void {
    this.notes.set(key, copyNote(note));
    this.seen.add(key);
  }

  async flush(o?: { prune?: boolean }): Promise<void> {
    if (o?.prune) for (const k of [...this.notes.keys()]) if (!this.seen.has(k)) this.notes.delete(k);
    await mkdir(join(this.path, '..'), { recursive: true });
    const part = `${this.path}.${process.pid}.${randomBytes(4).toString('hex')}.part`;
    try {
      await writeFile(part, notesText(this.area, this.notes));
      await rename(part, this.path);
    } catch (err) {
      await rm(part, { force: true }); // (the temp file this call wrote)
      throw err;
    }
  }
}

/** The temp files FileNotes.flush writes for `area` (`<area>.json.<pid>.<8 hex>.part`), exactly. */
const notesPart = (area: string) => new RegExp(`^${area.replace(/[^0-9A-Za-z_-]/g, (c) => `\\${c}`)}\\.json\\.\\d+\\.[0-9a-f]{8}\\.part$`);

/** Removes the notes temp files of `area` in `dir` older than STALE_PART_MS (left by a flush that was cut off). */
async function removeStaleParts(dir: string, area: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return; // (no folder yet)
  }
  const part = notesPart(area);
  for (const name of names.filter((n) => part.test(n))) {
    try {
      if (Date.now() - (await stat(join(dir, name))).mtimeMs > STALE_PART_MS) await rm(join(dir, name), { force: true }); // (a temp file of FileNotes.flush)
    } catch { /* gone meanwhile */ }
  }
}

/**
 * A world folder as a WorldOutput: `has` reads the file and compares size and contentHash; `write` writes a temp file
 * next to it (TEMP_FILE) and renames it into place (an interrupted write leaves no half file under the name).
 */
export function folderOutput(dir: string): WorldOutput {
  return {
    async has(f) {
      const path = join(dir, f.name);
      try {
        if ((await stat(path)).size !== f.bytes) return false;
        return contentHash(await readFile(path)) === f.hash;
      } catch {
        return false;
      }
    },
    async write(name, data) {
      const path = join(dir, name);
      // (a dot file: never listed in index.json; one left by an aborted run is removed by finishWorldWrite)
      const part = join(dir, `.${name}.${randomBytes(4).toString('hex')}.part`);
      try {
        await writeFile(part, data);
        await rename(part, path);
      } catch (err) {
        await rm(part, { force: true }); // (the temp file this call wrote)
        throw err;
      }
      return { name, hash: contentHash(data), bytes: data.byteLength };
    },
  };
}

/** The note of `key` if it was built from `input` and every file it names is in `out` with its noted bytes, else undefined. */
export async function reusable(notes: Notes, out: WorldOutput, key: string, input: string): Promise<Note | undefined> {
  const n = notes.get(key);
  if (!n || n.input !== input) return undefined;
  for (const f of n.files) if (!(await out.has(f))) return undefined;
  return n;
}
