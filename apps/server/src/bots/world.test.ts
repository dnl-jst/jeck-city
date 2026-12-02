import { describe, expect, it } from 'vitest';
import { CAR_TYPES } from '@nn/shared';
import { fixturePlan, fixtureWorld } from '../../../../packages/shared/src/sim/fixture.test-util';
import { helicopters, vehiclesNear } from './world';

describe('vehiclesNear', () => {
  it('lists the parked cars and bikes within the radius of the spawn from the tiles, with their ids', async () => {
    const w = fixtureWorld(); // spawn (0, 0); cars at (5, 0), (5, 20), (-20, 0), (0, 40); a bike at (-6, -30)
    const near = await vehiclesNear(w.manifest, w.source, 25);
    expect(near.cars.map((c) => c.id).sort()).toEqual([w.ids.car(0), w.ids.car(1), w.ids.car(2)].sort());
    const c2 = near.cars.find((c) => c.id === w.ids.car(2))!;
    expect(c2).toMatchObject({ x: -20, z: 0 });
    expect(c2.heading).toBeCloseTo(Math.PI / 2, 6);
    expect(near.bikes).toEqual([]);
    const wider = await vehiclesNear(w.manifest, w.source, 45);
    expect(wider.bikes).toEqual([{ id: w.ids.bike(0), x: -6, z: -30, heading: 0 }]);
    expect(wider.cars).toHaveLength(4);
    // in id order
    expect(wider.cars.map((c) => c.id)).toEqual([...wider.cars.map((c) => c.id)].sort((a, b) => a - b));
  });

  it('around another centre: the vehicles within the radius of that point', async () => {
    const w = fixtureWorld();
    const near = await vehiclesNear(w.manifest, w.source, 15, { x: 0, z: 40 });
    expect(near.cars.map((c) => c.id)).toEqual([w.ids.car(3)]);
  });
});

describe('helicopters', () => {
  it('lists the parked helicopters of the whole world with their ids, and nothing else', async () => {
    const a = fixturePlan();
    a.parked.push({ x: 100, z: -100, heading: 0.6, color: 0xe69e0d, type: CAR_TYPES.indexOf('heli') });
    const w = fixtureWorld(a);
    expect(await helicopters(w.manifest, w.source)).toEqual([{ id: w.ids.car(4), x: 100, z: -100, heading: expect.closeTo(0.6, 6) }]);
    expect(await helicopters(fixtureWorld().manifest, fixtureWorld().source)).toEqual([]);
  });
});
