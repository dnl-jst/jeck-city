import { describe, expect, test } from 'vitest';
import type RAPIER from '@dimforge/rapier3d-compat';
import { createPhysicsWorld, watchBodies, WATCHED_RAW_METHODS } from './world';

/** A stand-in world whose RawRigidBodySet prototype has `names` (no-op functions). */
const fakeWorld = (names: readonly string[]): RAPIER.World => {
  const proto: Record<string, () => number> = {};
  for (const n of names) proto[n] = () => 0;
  return { bodies: { raw: Object.create(proto) } } as unknown as RAPIER.World;
};

describe('watchBodies', () => {
  test('installs on the installed rapier.js: every method it relies on is there', async () => {
    const pw = await createPhysicsWorld();
    expect(() => watchBodies(pw.world, { touched: () => {} })()).not.toThrow();
    expect([...WATCHED_RAW_METHODS]).toEqual(expect.arrayContaining(['rbSetTranslation', 'rbSetBodyType', 'rbWakeUp', 'rbSleep', 'createRigidBody', 'remove']));
  });

  test('throws at installation, naming them, when methods it relies on are missing (a rapier.js that renamed them)', () => {
    const without = WATCHED_RAW_METHODS.filter((n) => n !== 'rbWakeUp' && n !== 'remove');
    expect(() => watchBodies(fakeWorld(without), { touched: () => {} })).toThrow(/rbWakeUp.*remove|remove.*rbWakeUp/);
    expect(() => watchBodies(fakeWorld(WATCHED_RAW_METHODS), { touched: () => {} })).not.toThrow();
  });
});

describe('removeFixedBody', () => {
  test('removes a fixed body with its colliders (gone from the collider set, the others kept) without rapier.js\'s scan of every collider wrapper', async () => {
    const { removeFixedBody } = await import('./world');
    const pw = await createPhysicsWorld();
    const R = pw.rapier, w = pw.world;
    const keep = w.createRigidBody(R.RigidBodyDesc.fixed());
    for (let i = 0; i < 50; i++) w.createCollider(R.ColliderDesc.cuboid(1, 1, 1).setTranslation(i * 3, 0, 0), keep);
    const chunk = w.createRigidBody(R.RigidBodyDesc.fixed());
    const mine = Array.from({ length: 5 }, (_, i) => w.createCollider(R.ColliderDesc.cuboid(1, 1, 1).setTranslation(i * 3, 0, 50), chunk).handle);
    const count = () => { let n = 0; w.forEachCollider(() => n++); return n; };
    const before = count();
    const cs = w.colliders as unknown as { unmapRemovedColliders(): void };
    const scan = cs.unmapRemovedColliders.bind(cs);
    let scans = 0;
    cs.unmapRemovedColliders = () => { scans++; scan(); };
    removeFixedBody(pw, chunk);
    expect(scans).toBe(0);
    expect(count()).toBe(before - 5);
    for (const h of mine) expect(w.getCollider(h)).toBeFalsy();
    expect(w.getRigidBody(chunk.handle)).toBeFalsy();
    // (and a plain removal still scans: the override is gone again)
    const other = w.createRigidBody(R.RigidBodyDesc.fixed());
    w.createCollider(R.ColliderDesc.ball(1), other);
    w.removeRigidBody(other);
    expect(scans).toBe(1);
  });
});
