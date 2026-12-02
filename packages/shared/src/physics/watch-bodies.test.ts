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
