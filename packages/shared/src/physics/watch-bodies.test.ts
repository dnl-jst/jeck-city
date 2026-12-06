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

describe('removeBody', () => {
  test('removes a fixed body with its colliders (gone from the collider set, the others kept) without rapier.js\'s scan of every collider wrapper', async () => {
    const { removeBody } = await import('./world');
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
    removeBody(pw, chunk);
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

  test('removes a dynamic body with its colliders and a joint (a car, a bike, a lamp) without the scan; every wrapper left is one rapier still has', async () => {
    const { removeBody } = await import('./world');
    const pw = await createPhysicsWorld();
    const R = pw.rapier, w = pw.world;
    const ground = w.createRigidBody(R.RigidBodyDesc.fixed());
    w.createCollider(R.ColliderDesc.cuboid(50, 0.5, 50).setTranslation(0, -0.5, 0), ground);
    const other = w.createRigidBody(R.RigidBodyDesc.dynamic().setTranslation(10, 1, 0));
    const kept = w.createCollider(R.ColliderDesc.cuboid(0.5, 0.5, 0.5), other);
    const car = w.createRigidBody(R.RigidBodyDesc.dynamic().setTranslation(0, 1, 0));
    const mine = [w.createCollider(R.ColliderDesc.cuboid(1, 0.5, 2), car).handle, w.createCollider(R.ColliderDesc.ball(0.3).setTranslation(0, 1, 0), car).handle];
    const joint = w.createImpulseJoint(R.JointData.fixed({ x: 0, y: 0, z: 0 }, { w: 1, x: 0, y: 0, z: 0 }, { x: -10, y: 0, z: 0 }, { w: 1, x: 0, y: 0, z: 0 }), car, other, true);
    for (let i = 0; i < 10; i++) w.step();
    const cs = w.colliders as unknown as { unmapRemovedColliders(): void };
    const scan = cs.unmapRemovedColliders.bind(cs);
    let scans = 0;
    cs.unmapRemovedColliders = () => { scans++; scan(); };
    removeBody(pw, car);
    expect(scans).toBe(0);
    for (const h of mine) expect(w.getCollider(h)).toBeFalsy();
    expect(w.getRigidBody(car.handle)).toBeFalsy();
    expect(w.getImpulseJoint(joint.handle)).toBeFalsy();
    expect(w.getCollider(kept.handle)).toBe(kept);
    // the wrappers are exactly the colliders rapier holds: the scan would have found nothing
    const raw = w.colliders as unknown as { raw: { contains(h: number): boolean }; map: { getAll(): { handle: number }[] } };
    expect(raw.map.getAll().every((c) => raw.raw.contains(c.handle))).toBe(true);
    expect(raw.map.getAll().length).toBe(2);
    for (let i = 0; i < 10; i++) w.step();
    expect(other.translation().y).toBeGreaterThan(0);
  });

  test('a character, a ridden bike and a car leave without the scan (their dispose)', async () => {
    const { Character } = await import('./character');
    const { RiddenBike } = await import('./bike');
    const { Vehicle } = await import('./vehicle');
    const { countColliderScans, testWorld } = await import('./world.test-util');
    const pw = await testWorld();
    const people = [new Character(pw, { x: 0, y: 1, z: 0 }), new RiddenBike(pw, 'dutch', { x: 5, y: 0, z: 0, heading: 0 }), new Vehicle(pw, { x: 10, z: 0, heading: 0 })];
    pw.step();
    const scans = countColliderScans(pw);
    for (const p of people) p.dispose();
    expect(scans.n).toBe(0);
    let n = 0;
    pw.world.forEachRigidBody(() => n++);
    expect(n).toBe(1); // (the test world's ground)
  });
});
