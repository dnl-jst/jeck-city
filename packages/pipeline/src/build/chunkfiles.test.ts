import { expect, it } from 'vitest';
import type { ChunkGeometry } from '../chunks.js';
import { writeChunkGlbs } from './chunkfiles.js';
import type { Note, Notes, WorldOutput } from './notes.js';

/** Notes whose every flush fails (a full disk, a bucket that is down). */
function failingNotes(): Notes & { flushes: number } {
  const m = new Map<string, Note>();
  return {
    flushes: 0,
    get: (k) => m.get(k),
    set: (k, n) => void m.set(k, n),
    async flush() {
      this.flushes++;
      throw new Error('flush failed');
    },
  };
}

const out: WorldOutput = { has: async () => false, write: async (name, data) => ({ name, hash: '0'.repeat(32), bytes: data.byteLength }) };

it('writeChunkGlbs: the notes are saved after a failure too, but the failure is what the caller sees, not a failing save', async () => {
  const notes = failingNotes();
  async function* geoms(): AsyncIterable<ChunkGeometry> {
    yield { key: '0_0', ix: 0, iz: 0, input: 'i', kept: [], streets: {} } as unknown as ChunkGeometry;
    throw new Error('chunk 1_0: out of memory');
  }
  await expect(writeChunkGlbs(geoms(), { notes, out, base: 'b', flushMs: 60_000 })).rejects.toThrow('chunk 1_0: out of memory');
  expect(notes.flushes).toBe(1);
  // without a failure of its own, the failing save is reported
  async function* none(): AsyncIterable<ChunkGeometry> {}
  await expect(writeChunkGlbs(none(), { notes, out, base: 'b', flushMs: 60_000 })).rejects.toThrow('flush failed');
});
