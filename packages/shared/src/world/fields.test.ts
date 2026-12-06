import { describe, expect, test } from 'vitest';
import { heightAt, terrainNormal, type TerrainGrid } from '../assets/terrain';
import { RiddenBike } from '../physics/bike';
import { Character } from '../physics/character';
import { grid, NO_CITY, synthTerrain, tilesOf } from '../physics/seam.test-util';
import { Vehicle } from '../physics/vehicle';
import { createPhysicsWorld, type PhysicsWorld } from '../physics/world';
import { TerrainFields } from './fields';
import { testWorld } from '../physics/world.test-util';

/** A world with no city and the terrain t as one field per chunk (tiles cut from t with their ring). */
async function fieldsWorld(t: TerrainGrid, openings?: number[][]): Promise<{ pw: PhysicsWorld; fields: TerrainFields }> {
  const pw = await createPhysicsWorld();
  const fields = new TerrainFields(pw, { openings });
  for (const tile of tilesOf(t)) fields.add(tile.ix, tile.iz, tile.terrain);
  pw.step(); // broad phase: queries see the fields
  return { pw, fields };
}

const colliders = (pw: PhysicsWorld): number => {
  let n = 0;
  pw.world.forEachCollider(() => n++);
  return n;
};

describe('TerrainFields', () => {
  test('heightAt and normalAt over the fields equal the whole grid, on chunk lines and corners too', async () => {
    const t = synthTerrain();
    const { fields } = await fieldsWorld(t);
    const pts: [number, number][] = [];
    // chunk lines and corners (x = −200, 0, 200; z = 0, 200), exactly and a hair either side; sample points
    for (const x of [-200, 0, 200]) for (const z of [-150.5, 0, 0.25, 37, 199.999, 200, 333.3]) for (const e of [0, 1e-9, -1e-9, 0.5, -0.5]) pts.push([x + e, z], [z, x + e]);
    for (const x of [-200, 0, 200]) for (const z of [0, 200]) for (const e of [0, 1e-7, -1e-7]) pts.push([x + e, z + e], [x - e, z + e]);
    // random points, also integer ones (on samples)
    let s = 12345;
    const rnd = () => ((s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let i = 0; i < 4000; i++) pts.push([-400 + 800 * rnd(), -200 + 600 * rnd()], [Math.round(-400 + 800 * rnd()), Math.round(-200 + 600 * rnd())]);
    let dh = 0, dn = 0;
    for (const [x, z] of pts) {
      if (x < -400 || x >= 400 || z < -200 || z >= 400) continue; // (x = 400, z = 400: chunks without tiles here)
      dh = Math.max(dh, Math.abs(fields.heightAt(x, z) - heightAt(t, x, z)));
      // (the normal jumps across a triangle's diagonal; within float rounding of it either triangle is right)
      const fx = x - t.x0 - Math.floor(x - t.x0), fz = z - t.z0 - Math.floor(z - t.z0);
      if (Math.abs(fx + fz - 1) > 1e-6) {
        const a = fields.normalAt(x, z), b = terrainNormal(t, x, z);
        dn = Math.max(dn, Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.z - b.z));
      }
      expect(fields.covers(x, z)).toBe(true);
    }
    // (the same samples and cell; only x − x0 is rounded in another frame)
    expect(dh).toBeLessThan(1e-9);
    expect(dn).toBeLessThan(1e-9);
    // the cell on a chunk line belongs to the chunk it starts: x = 0 is chunk 0's
    expect(fields.gridAt(0, 10)).toBe(fields.gridAt(150, 10));
    expect(fields.gridAt(-1e-9, 10)).not.toBe(fields.gridAt(0, 10));
  });

  test('a query in a chunk that is not loaded throws, naming the chunk; covers() says so without throwing', async () => {
    const { pw, fields } = await fieldsWorld(synthTerrain());
    fields.remove(0, 1);
    expect(fields.has(0, 1)).toBe(false);
    expect(fields.covers(10, 210)).toBe(false);
    expect(() => fields.heightAt(10, 210)).toThrow(/0_1/);
    expect(() => fields.normalAt(10, 210)).toThrow(/0_1/);
    expect(() => fields.heightAt(-10, -210)).toThrow(/-1_-2/);
    expect(fields.heightAt(-10, 210)).toBeTypeOf('number'); // the neighbour still answers
    pw.world.free();
  });

  test('after remove no collider of the chunk remains; adding it again works', async () => {
    const pw = await createPhysicsWorld();
    const fields = new TerrainFields(pw);
    const start = colliders(pw);
    const tiles = tilesOf(synthTerrain());
    for (const tile of tiles) fields.add(tile.ix, tile.iz, tile.terrain);
    expect(colliders(pw)).toBe(start + tiles.length);
    pw.step();
    for (const tile of tiles) fields.remove(tile.ix, tile.iz);
    pw.step();
    expect(colliders(pw)).toBe(start);
    for (const tile of tiles) expect(fields.has(tile.ix, tile.iz)).toBe(false);
    fields.add(tiles[0]!.ix, tiles[0]!.iz, tiles[0]!.terrain);
    expect(colliders(pw)).toBe(start + 1);
    expect(() => fields.add(tiles[0]!.ix, tiles[0]!.iz, tiles[0]!.terrain)).toThrow(/already/);
    pw.world.free();
  });

  test('a point outside the owning tile’s grid (a tile clipped at the terrain’s edge) throws like a 0 × 0 tile; covers() is false there', async () => {
    // terrain x, z −50..50: chunk −1_−1's tile is clipped to −50..8, chunk 0_0's to −8..50
    const { pw, fields } = await fieldsWorld(grid(-50, -50, 101, 101, () => 1));
    for (const [x, z] of [[-50, -50], [-10, -10], [0, 0], [50, 50], [-50, 8]] as const) {
      expect(fields.covers(x, z)).toBe(true);
      expect(fields.heightAt(x, z)).toBeCloseTo(1, 5);
    }
    for (const [x, z] of [[-100, -10], [-10, -50.001], [60, 10], [10, 199], [50.001, 0]] as const) {
      expect(fields.covers(x, z), `${x}, ${z}`).toBe(false);
      expect(() => fields.heightAt(x, z), `${x}, ${z}`).toThrow(/outside|no terrain/);
      expect(() => fields.normalAt(x, z)).toThrow(/outside|no terrain/);
    }
    pw.world.free();
  });

  test('a chunk without terrain (0 × 0 grid) is loaded but has no field', async () => {
    const pw = await createPhysicsWorld();
    const fields = new TerrainFields(pw);
    const start = colliders(pw);
    fields.add(5, 5, { x0: 1000, z0: 1000, cols: 0, rows: 0, datum: 0, heights: new Float32Array(0) });
    expect(fields.has(5, 5)).toBe(true);
    expect(colliders(pw)).toBe(start);
    expect(fields.covers(1010, 1010)).toBe(false);
    expect(() => fields.heightAt(1010, 1010)).toThrow(/5_5/);
    pw.world.free();
  });

  test('a field collider that throws while a chunk is added: nothing of the chunk stays (no body), and it can be added again', async () => {
    const pw = await createPhysicsWorld();
    const fields = new TerrainFields(pw);
    const tile = tilesOf(synthTerrain())[0]!;
    const count = () => {
      let b = 0;
      pw.world.forEachRigidBody(() => b++);
      return { b, c: colliders(pw) };
    };
    const before = count();
    const create = pw.world.createCollider.bind(pw.world);
    pw.world.createCollider = (() => { throw new Error('field failed'); }) as typeof pw.world.createCollider;
    expect(() => fields.add(tile.ix, tile.iz, tile.terrain)).toThrow(/field failed/);
    pw.world.createCollider = create;
    expect(count()).toEqual(before);
    expect(fields.has(tile.ix, tile.iz)).toBe(false);
    fields.add(tile.ix, tile.iz, tile.terrain);
    expect(fields.has(tile.ix, tile.iz)).toBe(true);
    pw.world.free();
  });

  test('every field is a terrain field for the stairwell exemption: an opening straddling a chunk line drops people, bikes and cars', async () => {
    // flat ground at 0 over x −400..400, z −200..400; the opening is 8 × 8 m around (0, 50), across the chunk line x = 0
    const t = grid(-400, -200, 801, 601, () => 0);
    const { pw, fields } = await fieldsWorld(t, [[-4, 46, 4, 46, 4, 54, -4, 54]]);
    expect(pw.terrain!.isField(-1)).toBe(false);
    let n = 0;
    pw.world.forEachCollider((c) => { if (pw.terrain!.isField(c.handle)) n++; });
    expect(n).toBe(tilesOf(t).length);
    const west = new Character(pw, { x: -1.5, y: 0.05, z: 50 }), east = new Character(pw, { x: 1.5, y: 0.05, z: 50 });
    const outside = new Character(pw, { x: 12, y: 0.05, z: 50 });
    // someone walking east into the opening from the west, over the line
    const walker = new Character(pw, { x: -7, y: 0.05, z: 51 });
    const bike = new RiddenBike(pw, 'road', { x: -0.5, y: 0, z: 49, heading: 0 });
    const car = new Vehicle(pw, { x: 0.3, z: 50, heading: 0, y: 0 });
    car.setOccupied(true);
    for (let i = 0; i < 240; i++) {
      for (const c of [west, east, outside]) c.applyInput({ forward: 0, right: 0, run: false, yaw: 0 });
      walker.applyInput({ forward: 1, right: 0, run: false, yaw: Math.PI / 2 });
      bike.applyInput({ pedal: 0, steer: 0, sprint: false, hop: false });
      car.applyInput({ throttle: 0, steer: 0, brake: false });
      pw.step();
    }
    expect(west.position().y).toBeLessThan(-2);
    expect(east.position().y).toBeLessThan(-2);
    expect(walker.position().y).toBeLessThan(-2);
    expect(bike.state().y).toBeLessThan(-2);
    expect(car.pose().y).toBeLessThan(-2);
    expect(outside.position().y).toBeCloseTo(0, 1);
    expect(fields.heightAt(0, 50)).toBe(0);
  });

  test('a sleeping body resting in a neighbour field’s ring stays up when its own chunk’s field is removed (owner falls back)', async () => {
    const t = grid(-400, -200, 801, 601, () => 0);
    const { pw, fields } = await fieldsWorld(t);
    const R = pw.rapier;
    // x = 2: chunk 0, within chunk −1's ring (it reaches x = 8); a box resting on the ground, owned by chunk 0's field
    const box = pw.world.createRigidBody(R.RigidBodyDesc.dynamic().setTranslation(2, 0.5, 50));
    pw.world.createCollider(R.ColliderDesc.cuboid(0.5, 0.5, 0.5), box);
    for (let i = 0; i < 600 && !box.isSleeping(); i++) pw.step();
    expect(box.isSleeping()).toBe(true);
    const own = fields.ownerOf(box.handle);
    expect(own !== undefined && pw.terrain!.area!(own)!.x0).toBe(0);
    const y0 = box.translation().y;
    fields.remove(0, 0);
    // the next owner pass sees it asleep with its owning field gone (the removal wakes it inside that step): it gets no
    // owner, as its chunk has no field, so every field under it counts from then on. Kept, the dead handle would filter
    // out every field for it. (Rapier solves the step it wakes in with the contacts from when it fell asleep, so that one
    // step looks the same either way: the owner is what tells them apart.)
    pw.step();
    expect(box.isSleeping()).toBe(false);
    expect(fields.ownerOf(box.handle)).toBeUndefined();
    // and woken by an impulse later on, it stays up
    for (let i = 0; i < 600 && !box.isSleeping(); i++) pw.step();
    box.applyImpulse({ x: 0, y: 0.5, z: 0 }, true);
    let low = y0;
    for (let i = 0; i < 120; i++) {
      pw.step();
      low = Math.min(low, box.translation().y);
    }
    expect(y0 - low).toBeLessThan(0.02);
    expect(Math.abs(box.translation().y - y0)).toBeLessThan(0.02);
    pw.world.free();
  });

  test('adding and removing a field is cheap, and so is the owner hook with 200 cars (FIELDS_REPORT=1 prints the numbers)', async () => {
    const t = synthTerrain();
    const { pw, fields } = await fieldsWorld(t);
    const med = (a: number[]) => [...a].sort((x, y) => x - y)[a.length >> 1]!;
    // add / remove one 217 × 217 tile (chunk 0_0's), 20 times
    const tile = tilesOf(t).find((x) => x.ix === 0 && x.iz === 0)!;
    const add: number[] = [], remove: number[] = [];
    for (let i = 0; i < 20; i++) {
      let t0 = performance.now();
      fields.remove(0, 0);
      remove.push(performance.now() - t0);
      pw.step();
      t0 = performance.now();
      fields.add(0, 0, tile.terrain);
      add.push(performance.now() - t0);
      pw.step();
    }
    // 200 cars on a 20 × 10 grid over the chunk corner at the origin (every fifth one driving), settled
    const cars: Vehicle[] = [];
    for (let i = 0; i < 200; i++) {
      const x = -95 + 10 * (i % 20), z = -45 + 10 * Math.floor(i / 20);
      const v = new Vehicle(pw, { x, z, heading: 0, y: heightAt(t, x, z) });
      if (i % 5 === 0) v.setOccupied(true);
      cars.push(v);
    }
    for (let i = 0; i < 120; i++) pw.step();
    const filter = pw.contactFilter!;
    const timeSteps = (n: number) => {
      const out: number[] = [];
      for (let i = 0; i < n; i++) {
        cars.forEach((v, k) => { if (k % 5 === 0) v.applyInput({ throttle: 1, steer: 0.3, brake: false }); });
        const t0 = performance.now();
        pw.step();
        out.push(performance.now() - t0);
      }
      return med(out);
    };
    const owners: number[] = [];
    for (let i = 0; i < 60; i++) {
      const t0 = performance.now();
      filter.beforeStep();
      owners.push(performance.now() - t0);
    }
    const withHook = timeSteps(120);
    pw.contactFilter = undefined;
    const without = timeSteps(120);
    pw.contactFilter = filter;
    const withHook2 = timeSteps(120);
    if (process.env.FIELDS_REPORT) {
      process.stdout.write(`add ${med(add).toFixed(3)} ms (max ${Math.max(...add).toFixed(3)}), remove ${med(remove).toFixed(3)} ms (max ${Math.max(...remove).toFixed(3)}); `
        + `200 cars: owners ${med(owners).toFixed(3)} ms per step, step with hook ${withHook.toFixed(3)} / ${withHook2.toFixed(3)} ms, without ${without.toFixed(3)} ms\n`);
    }
    expect(med(add)).toBeLessThan(20); // generous: well under a millisecond on a desktop
    expect(med(owners)).toBeLessThan(5);
    pw.world.free();
  }, 60_000);

  test('test util (testWorld, one whole-grid heightfield; production never builds one): its one handle is marked as the terrain, as the tests on it rely on', async () => {
    const t = grid(-50, -50, 101, 101, () => 0);
    const pw = await testWorld(NO_CITY, t, { openings: [[-2, -2, 2, -2, 2, 2, -2, 2]] });
    let n = 0;
    pw.world.forEachCollider((c) => { if (pw.terrain!.isField(c.handle)) n++; });
    expect(n).toBe(1);
    expect(pw.terrain!.open(0, 0)).toBe(true);
    pw.world.free();
  });
});
