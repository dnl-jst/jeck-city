import { describe, expect, test } from 'vitest';
import { createPhysicsWorld, restAt, unrest } from './world';

describe('bodies at rest (restAt)', () => {
  test('a mover wakes a resting body only when its own box, grown by its step, reaches it: a long flat body 8 m below does not', async () => {
    const pw = await createPhysicsWorld();
    const R = pw.rapier, w = pw.world;
    const rest = w.createRigidBody(R.RigidBodyDesc.dynamic().setTranslation(0, 1, 0).lockTranslations().lockRotations());
    w.createCollider(R.ColliderDesc.cuboid(0.3, 0.5, 1), rest);
    let woken = 0;
    restAt(pw, rest.handle, () => { woken++; unrest(pw, rest.handle); }, { x: 0, z: 0 });
    // a train section 20 m long and 0.2 m thick, moving under it, 8 m down
    const train = w.createRigidBody(R.RigidBodyDesc.kinematicVelocityBased().setTranslation(-30, -7, 0).setLinvel(15, 0, 0));
    w.createCollider(R.ColliderDesc.cuboid(10, 0.1, 1.5), train);
    for (let i = 0; i < 240; i++) pw.step();
    expect(woken).toBe(0);
    // a ball rolling towards it on its level
    const ball = w.createRigidBody(R.RigidBodyDesc.kinematicVelocityBased().setTranslation(-6, 1, 0).setLinvel(4, 0, 0));
    w.createCollider(R.ColliderDesc.ball(0.4), ball);
    let at = Infinity;
    for (let i = 0; i < 120 && woken === 0; i++) {
      pw.step();
      at = ball.translation().x;
    }
    expect(woken).toBe(1);
    expect(at).toBeLessThan(-0.3 - 0.4 + 0.1); // (woken before the ball touched it)
  });
});
