import { describe, expect, it } from 'vitest';
import { createPhysicsWorld } from '@nn/shared';
import { memoryStats, watchWasmMemory } from './memory';

describe('memory diagnostics', () => {
  it('reports the V8 heap, external memory, array buffers and the WASM memory of the instances made after watching (Rapier)', async () => {
    watchWasmMemory();
    const pw = await createPhysicsWorld();
    const m = memoryStats();
    expect(m.heapUsedMb).toBeGreaterThan(1);
    expect(m.externalMb).toBeGreaterThanOrEqual(0);
    expect(m.arrayBuffersMb).toBeGreaterThanOrEqual(0);
    expect(m.wasmMb).not.toBeNull();
    // Rapier's linear memory grows with what the world holds
    const body = pw.world.createRigidBody(pw.rapier.RigidBodyDesc.fixed());
    for (let i = 0; i < 50_000; i++) pw.world.createCollider(pw.rapier.ColliderDesc.cuboid(1, 1, 1).setTranslation(i * 3, 0, 0), body);
    expect(memoryStats().wasmMb!).toBeGreaterThan(m.wasmMb! + 5);
  });
});
