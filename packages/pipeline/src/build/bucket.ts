import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { brotliDecompress } from 'node:zlib';
import { isServerWorldFile, objectKey, WORLD_INDEX_FILE, type WorldIndex } from '@nn/shared';
import { encode, listWorld, putObject } from '../publish/publish.js';
import type { ObjectStore } from '../publish/store.js';
import { contentHash, finishWorldWrite, PIPELINE_FILES, removeClientFiles } from '../worldindex.js';
import { copyNote, folderOutput, notesText, parseNotes, TEMP_FILE, type Note, type NoteFile, type Notes, type WorldOutput } from './notes.js';

// Building straight into the bucket (`npm run pipeline -- --bucket`): every finished file is uploaded under its content
// key while the run goes on, the notes live in the bucket (builds/<area>.json), and only the files the server reads
// stay in the local folder. The order that keeps the bucket consistent at every moment:
//   1. an object is put only after its body was checked to decode to bytes of its hash (putObject);
//   2. a note is written to the bucket only when every file it names is confirmed there (listed when the run began, or
//      put by this run: StoreNotes.flush waits for the uploads in flight first and drops a note naming any other);
//   3. worlds/<hash>.json is written last, after one more listing finds every object of the index (listWorld).
// A run that stops anywhere leaves objects (harmless: content-addressed; world:prune removes orphans) and notes that
// name only stored objects; the next run keeps what its notes and the listing confirm and uploads only what is missing.

const decompress = promisify(brotliDecompress);

/** How many uploads run at once while the pipeline goes on building. */
const UPLOADS_IN_FLIGHT = 8;

/** The bucket key of an area's notes. */
export const notesKey = (area: string) => `builds/${area}.json`;

/** What a bucket run moved: objects put (and their stored bytes), writes whose object was there already, server files fetched. */
export type BucketStats = { uploaded: number; uploadedBytes: number; present: number; downloaded: number; downloadedBytes: number };

/**
 * The bucket as a WorldOutput. `write` uploads the file under objectKey(name, its hash) unless the bucket has that
 * object (a listing at open, plus this run's uploads), up to UPLOADS_IN_FLIGHT at a time in the background: `write`
 * returns once the upload has started (the bytes must not change afterwards). A server file (isServerWorldFile) is also
 * written into the local folder `dir`. After a failed upload every further `write` throws that error.
 * `has` is true when the bucket holds the file's object; a server file missing locally (or with other bytes) is then
 * fetched from the bucket, checked against its hash and written locally (only those are ever downloaded).
 * `files` records every file written or found (`has`), by name: the index of the world is made from them.
 */
export class BucketOutput implements WorldOutput {
  readonly stats: BucketStats = { uploaded: 0, uploadedBytes: 0, present: 0, downloaded: 0, downloadedBytes: 0 };
  readonly files = new Map<string, NoteFile>();
  private readonly inFlight = new Map<string, Promise<void>>();
  private failure: { error: unknown } | null = null;

  private constructor(readonly store: ObjectStore, readonly dir: string, private readonly objects: Set<string>, private readonly local: WorldOutput) {}

  static async open(store: ObjectStore, dir: string): Promise<BucketOutput> {
    await mkdir(dir, { recursive: true });
    const objects = new Set((await store.list('objects/')).map((o) => o.key));
    return new BucketOutput(store, dir, objects, folderOutput(dir));
  }

  /** Whether the bucket holds `f`'s object: listed at open or uploaded by this run (an upload in flight is not yet). */
  confirmed(f: NoteFile): boolean {
    return this.objects.has(objectKey(f.name, f.hash));
  }

  async has(f: NoteFile): Promise<boolean> {
    if (!this.confirmed(f)) return false;
    if (isServerWorldFile(f.name) && !(await this.local.has(f))) {
      const { body, contentEncoding } = await this.store.get(objectKey(f.name, f.hash));
      const raw = contentEncoding === 'br' ? await decompress(body) : body;
      if (raw.byteLength !== f.bytes || contentHash(raw) !== f.hash) return false; // (never put so by this code: built again)
      await this.local.write(f.name, raw);
      this.stats.downloaded++;
      this.stats.downloadedBytes += body.byteLength;
    }
    this.files.set(f.name, { name: f.name, hash: f.hash, bytes: f.bytes });
    return true;
  }

  async write(name: string, data: Uint8Array): Promise<NoteFile> {
    this.throwIfFailed();
    const f = isServerWorldFile(name) ? await this.local.write(name, data) : { name, hash: contentHash(data), bytes: data.byteLength };
    this.files.set(name, f);
    const key = objectKey(name, f.hash);
    if (this.objects.has(key) || this.inFlight.has(key)) {
      this.stats.present++;
      return f;
    }
    while (this.inFlight.size >= UPLOADS_IN_FLIGHT) await Promise.race(this.inFlight.values());
    this.throwIfFailed();
    const upload = putObject(this.store, name, data, f.hash).then(
      ({ storedBytes }) => {
        this.objects.add(key);
        this.stats.uploaded++;
        this.stats.uploadedBytes += storedBytes;
      },
      (error: unknown) => { this.failure ??= { error }; },
    ).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, upload);
    return f;
  }

  /** Waits until no upload is in flight (it never throws: a failure is kept for throwIfFailed). */
  async settle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.all(this.inFlight.values());
  }

  /** Throws the first failed upload's error, if there was one. */
  throwIfFailed(): void {
    if (this.failure) throw this.failure.error;
  }
}

/**
 * Notes of one area in the bucket (notesKey(area), the format of FileNotes). The bucket's notes are the shared truth;
 * `fallback` (the local notes file, read only) answers for keys the bucket has no note of. Either is only a claim:
 * `reusable` keeps a chunk only when the bucket holds every file named. `flush` waits for the uploads in flight, then
 * writes every note whose files are all confirmed in the bucket (others are dropped: the chunk is built again next
 * time), unless the text equals what the bucket already holds. Two runs at once: the last flush wins, and either
 * text names only stored objects (see the top of this file).
 */
export class StoreNotes implements Notes {
  private seen = new Set<string>();
  private constructor(
    private readonly store: ObjectStore, private readonly area: string, private readonly out: BucketOutput,
    private notes: Map<string, Note>, private written: string | null, private readonly fallback?: Pick<Notes, 'get'>,
  ) {}

  static async open(store: ObjectStore, area: string, out: BucketOutput, fallback?: Pick<Notes, 'get'>): Promise<StoreNotes> {
    const key = notesKey(area);
    // (listed first: "no notes yet" is told apart from a failing get, which aborts the run)
    if (!(await store.list(key)).some((o) => o.key === key)) return new StoreNotes(store, area, out, new Map(), null, fallback);
    const { body, contentEncoding } = await store.get(key);
    const text = Buffer.from(contentEncoding === 'br' ? await decompress(body) : body).toString('utf8');
    return new StoreNotes(store, area, out, parseNotes(text, area), text, fallback);
  }

  /** How many notes the bucket held for this area. */
  get size(): number {
    return this.notes.size;
  }

  get(key: string): Note | undefined {
    return this.notes.get(key) ?? this.fallback?.get(key);
  }

  set(key: string, note: Note): void {
    this.notes.set(key, copyNote(note));
    this.seen.add(key);
  }

  async flush(o?: { prune?: boolean }): Promise<void> {
    await this.out.settle();
    const keep = new Map<string, Note>();
    for (const [k, n] of this.notes) {
      if (o?.prune && !this.seen.has(k)) continue;
      if (n.files.every((f) => this.out.confirmed(f))) keep.set(k, n);
    }
    const text = notesText(this.area, keep);
    if (text === this.written) return;
    const { body, meta } = await encode(Buffer.from(text), notesKey(this.area));
    // (rewritten as the notes change: never cached as immutable like the objects)
    await this.store.put(notesKey(this.area), body, { ...meta, cacheControl: 'no-cache' });
    this.written = text;
  }
}

/**
 * The end of a bucket run, after the manifest was written through `out`: waits for the uploads (throws the first
 * failure), saves the notes (dropping chunks no longer in the world), makes the index of the files written or kept
 * (those matching `stale` only if in `produced`, as finishWorldWrite decides for a folder), removes the local files of
 * the last run this one did not produce (finishWorldWrite), lists the world in the bucket (listWorld: worlds/<hash>.json
 * last), removes every local world file the server does not read (removeClientFiles: what is left of an earlier local
 * run) and only then writes the local index.json: the folder ends with exactly index.json and the server's files.
 */
export async function finishBucketWorld(o: { out: BucketOutput; notes: StoreNotes; dir: string; produced: ReadonlySet<string>; stale: RegExp }):
  Promise<{ worldHash: string; index: WorldIndex; removed: string[] }> {
  await o.out.settle();
  o.out.throwIfFailed();
  await o.notes.flush({ prune: true });
  const files: WorldIndex['files'] = {};
  const names = [...o.out.files.keys()].filter((n) => n !== WORLD_INDEX_FILE && !n.startsWith('.') && (!o.stale.test(n) || o.produced.has(n)));
  for (const name of names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const f = o.out.files.get(name)!;
    files[name] = { hash: f.hash, bytes: f.bytes };
  }
  const index: WorldIndex = { version: 1, files };
  const bytes = Buffer.from(JSON.stringify(index));
  const removed = await finishWorldWrite(o.dir, o.stale, o.produced, TEMP_FILE);
  const worldHash = await listWorld(o.out.store, index, bytes);
  // the folder keeps only the server's files: a client file of an earlier local run would not match this index
  removed.push(...await removeClientFiles(o.dir, PIPELINE_FILES, isServerWorldFile));
  await writeFile(join(o.dir, WORLD_INDEX_FILE), bytes); // (last: a local index.json means the world is in the bucket)
  return { worldHash, index, removed };
}
