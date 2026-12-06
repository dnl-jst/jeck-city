import type { CollisionAsset } from '../assets/collision';
import { heightAt, type TerrainGrid } from '../assets/terrain';
import { openingTest } from '../transit';
import { compactMesh, prepareCollision } from '../world/prepare';
import { TUNING } from './tuning';
import { boundaryWall, createPhysicsWorld, terrainCollider, type PhysicsWorld } from './world';

/** No city mesh, no boundary walls. */
export const NO_CITY: CollisionAsset = { vertices: new Float32Array(0), indices: new Uint32Array(0), boundary: new Float32Array(0) };

/**
 * A physics world for tests of the physics and the simulation's rules on a small scene: `c`'s triangles as fixed
 * trimeshes (prepared as the sim tiles' collision is: prepareCollision, one collider per piece), with `terrain` one
 * heightfield over the whole grid (pw.terrain set when `openings` are given), and a wall along every edge of the ring
 * `c.boundary` (x, z pairs; from 1 m below the lowest terrain along it up boundarySkyHeight above the highest). The game
 * builds its worlds from sim tiles only (TiledWorld: a field per chunk); this one-grid world is the reference the seam
 * test compares the chunked fields with, and the plain stage the other tests stand their bodies on.
 */
export async function testWorld(c: CollisionAsset = NO_CITY, terrain?: TerrainGrid, opts: { openings?: readonly (readonly number[])[] } = {}): Promise<PhysicsWorld> {
  const pw = await createPhysicsWorld();
  const { rapier: R, world } = pw;
  const body = world.createRigidBody(R.RigidBodyDesc.fixed());
  const prep = prepareCollision(c.vertices, c.indices);
  const scratch = new Int32Array(prep.vertices.length / 3).fill(-1);
  for (const p of prep.pieces) {
    const m = compactMesh(prep.vertices, p.idx, scratch);
    world.createCollider(R.ColliderDesc.trimesh(m.vertices, m.indices, R.TriMeshFlags.DELETE_DEGENERATE_TRIANGLES), body);
  }
  const field = terrain ? world.createCollider(terrainCollider(terrain), body).handle : null;
  const b = c.boundary, n = b.length / 2;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n; // (a closed ring)
    const x0 = b[2 * i]!, z0 = b[2 * i + 1]!, x1 = b[2 * j]!, z1 = b[2 * j + 1]!;
    const len = Math.hypot(x1 - x0, z1 - z0);
    if (len < 1e-6) continue;
    let bottom = 0, height = TUNING.world.boundarySkyHeight;
    if (terrain) {
      let lo = Infinity, hi = -Infinity;
      for (let k = 0, steps = Math.ceil(len); k <= steps; k++) {
        const y = heightAt(terrain, x0 + ((x1 - x0) * k) / steps, z0 + ((z1 - z0) * k) / steps);
        lo = Math.min(lo, y);
        hi = Math.max(hi, y);
      }
      bottom = lo - 1;
      height += hi - lo + 1;
    }
    world.createCollider(boundaryWall(x0, z0, x1, z1, bottom, height), body);
  }
  if (field !== null && opts.openings?.length) pw.terrain = { isField: (h) => h === field, open: openingTest(opts.openings) };
  world.step(); // (scene queries see the colliders)
  return pw;
}

/**
 * Counts rapier.js's scans of every collider wrapper (ColliderSet.unmapRemovedColliders, which a plain removeRigidBody
 * ends with; removeBody skips it). n: scans since the call.
 */
export function countColliderScans(pw: PhysicsWorld): { readonly n: number } {
  const cs = pw.world.colliders as unknown as { unmapRemovedColliders(): void };
  const scan = cs.unmapRemovedColliders.bind(cs);
  const c = { n: 0 };
  cs.unmapRemovedColliders = () => { c.n++; scan(); };
  return c;
}
