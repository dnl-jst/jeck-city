// (the server's tsconfig has no WebAssembly types: the little used here, typed locally)
type Memory = { readonly buffer: ArrayBuffer };
type Exports = Record<string, unknown>;
type Instance = { readonly exports: Exports };
type Wasm = {
  Memory: abstract new (...a: never[]) => Memory;
  Instance: new (...a: never[]) => Instance;
  instantiate(...a: unknown[]): Promise<{ instance: Instance } | Instance>;
};
const wasm = (globalThis as unknown as { WebAssembly: Wasm }).WebAssembly;

/** Memories of the WebAssembly instances made since watchWasmMemory (Rapier's: its linear memory only grows). */
const memories: Memory[] = [];
let watching = false;

const record = (exports: Exports): void => {
  for (const v of Object.values(exports)) if (v instanceof wasm.Memory && !memories.includes(v)) memories.push(v);
};

/**
 * Records the memory of every WebAssembly instance made from now on (call it before the physics is initialised): rapier.js
 * keeps its instance to itself, so its memory is caught as it is instantiated. Idempotent.
 */
export function watchWasmMemory(): void {
  if (watching) return;
  watching = true;
  const instantiate = wasm.instantiate.bind(wasm);
  wasm.instantiate = async (...a: unknown[]) => {
    const r = await instantiate(...a);
    record('instance' in r ? r.instance.exports : r.exports);
    return r;
  };
  wasm.Instance = new Proxy(wasm.Instance, {
    construct(target, args: never[]) {
      const i = new target(...args);
      record(i.exports);
      return i;
    },
  });
}

const mb = (b: number): number => Math.round(b / 2 ** 20);

/**
 * Where the memory is (MB): the V8 heap in use, memory V8 objects hold outside it (external: buffers among it) and of
 * that the array buffers, and the WebAssembly memories seen by watchWasmMemory (null if none was seen).
 */
export function memoryStats(): { heapUsedMb: number; externalMb: number; arrayBuffersMb: number; wasmMb: number | null } {
  const m = process.memoryUsage();
  return {
    heapUsedMb: mb(m.heapUsed), externalMb: mb(m.external), arrayBuffersMb: mb(m.arrayBuffers),
    wasmMb: memories.length > 0 ? mb(memories.reduce((n, x) => n + x.buffer.byteLength, 0)) : null,
  };
}
