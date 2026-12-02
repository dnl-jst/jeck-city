import { fixturePlan, type FixturePlan } from './fixture.test-util';

/**
 * A strip of flat ground x −200..2800, z −100..100 (chunks −1..13 × −1..0), spawn at the origin: the helicopter at
 * (20, 60) facing +x, car 1 at (100, 20), a bike at (50, −20) and lamp 0 at (60, 30) near the spawn; car 2 (facing −x)
 * and lamp 1 at x = 1400 (chunk 7_0).
 */
export function longStrip(): FixturePlan {
  const a = fixturePlan();
  const cols = 3001, rows = 201;
  a.terrain = { x0: -200, z0: -100, cols, rows, datum: 0, heights: new Float32Array(cols * rows) };
  a.boundary = [[-190, -90], [2790, -90], [2790, 90], [-190, 90]];
  a.parked = [
    { x: 20, z: 60, heading: Math.PI / 2, color: 0xff0000, type: 4 },
    { x: 100, z: 20, heading: 0, color: 0x00ff00 },
    { x: 1400, z: 0, heading: -Math.PI / 2, color: 0x0000ff },
  ];
  a.bikes = [{ x: 50, z: -20, heading: 0, type: 0, color: 0x3366cc }];
  a.lamps = [[60, 30], [1400, 30]];
  a.trees = [[70, 30]];
  return a;
}

