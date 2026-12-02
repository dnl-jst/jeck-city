import { decodeSimTile, type SimTile } from '@nn/shared';

// The decode worker's part (kept apart from sim-tiles.ts, so that the worker bundle holds only the decoder).

/** The buffers of a decoded tile's typed arrays, each once (moved to the main thread, not copied). */
export function tileTransfers(t: SimTile): ArrayBuffer[] {
  const out = new Set<ArrayBuffer>();
  const add = (a: ArrayBufferView): void => { if (a.buffer instanceof ArrayBuffer) out.add(a.buffer); };
  add(t.terrain.heights);
  add(t.vertices);
  for (const p of t.pieces) add(p.idx);
  return [...out];
}

/** A request to the decode worker, and its answer. */
export type DecodeRequest = { id: number; file: string; buf: ArrayBuffer };
export type DecodeReply = { id: number; tile: SimTile } | { id: number; error: string };

/** The worker's side (sim-tiles.worker.ts): decodes a request; the answer goes back with its buffers transferred. */
export function answerDecode(r: DecodeRequest): { reply: DecodeReply; transfer: ArrayBuffer[] } {
  try {
    const tile = decodeSimTile(r.buf, r.file);
    return { reply: { id: r.id, tile }, transfer: tileTransfers(tile) };
  } catch (err) {
    return { reply: { id: r.id, error: err instanceof Error ? err.message : String(err) }, transfer: [] };
  }
}

