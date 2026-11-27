import { expect, test } from 'vitest';
import { BoxGeometry, Group, InstancedMesh, Matrix4, Mesh, MeshStandardMaterial, Scene, Vector3 } from 'three';
import type { BikeType } from '@nn/shared';
import { BIKE_REBUILD_MOVE, BikeView, FALL_S, fallFraction, RACK_RENDER_RADIUS, type BikeSource } from './parked';

const model = () => {
  const g = new Group();
  const frame = new Mesh(new BoxGeometry(0.1, 0.1, 1), new MeshStandardMaterial({ name: 'paint' }));
  frame.name = 'frame';
  const wheel = new Mesh(new BoxGeometry(0.05, 0.7, 0.7), new MeshStandardMaterial({ name: 'tyre' }));
  wheel.name = 'wheel_rear';
  frame.add(wheel);
  g.add(frame);
  return g;
};

/** Four bikes; rider: who rides each (null: parked), changed by the tests. */
function source(rider: (number | null)[] = [null, null, null, null]): BikeSource {
  const poses = [{ x: 0, y: 0, z: 0, heading: 0 }, { x: 5, y: 0, z: 0, heading: 0 }, { x: 500, y: 0, z: 0, heading: 0 }, { x: 3, y: 0, z: 0, heading: 0 }];
  const types = ['dutch', 'dutch', 'dutch', 'road'] as BikeType[], colors = [0xff0000, 0x00ff00, 0x0000ff, 0xffffff];
  return {
    ids: () => [0, 1, 2, 3], pose: (i) => poses[i], typeOf: (i) => types[i], colorOf: (i) => colors[i],
    riddenIds: () => rider.flatMap((r, i) => (r === null ? [] : [i])),
    activeIds: () => [],
  };
}

const counts = (scene: Scene) => scene.children.filter((c): c is InstancedMesh => (c as InstancedMesh).isInstancedMesh).map((m) => [m.name, m.count]);

test('draws the bikes near the camera per type, not the ridden one, racks near the camera', () => {
  const scene = new Scene();
  const rider: (number | null)[] = [null, null, null, null];
  const src = source(rider);
  const models = new Map<BikeType, Group>([['dutch', model()], ['road', model()]]);
  const racks = [{ x: 1, y: 0.12, z: 1, heading: 0, kind: 0 }, { x: RACK_RENDER_RADIUS + 50, y: 0, z: 0, heading: 0, kind: 0 }];
  const view = new BikeView(scene, models, new Map([[0, model()]]), src, () => racks);
  view.update(0, 0);
  expect(counts(scene)).toEqual(expect.arrayContaining([['bike_dutch_frame', 2], ['bike_dutch_wheel_rear', 2], ['bike_road_frame', 1], ['rack_0_frame', 1]]));
  rider[0] = 3;
  view.update(0, 0);
  expect(counts(scene)).toEqual(expect.arrayContaining([['bike_dutch_frame', 1]]));
  view.update(RACK_RENDER_RADIUS + 50, 0); // moved to the far rack: only it is drawn
  expect(counts(scene)).toEqual(expect.arrayContaining([['rack_0_frame', 1]]));
});

test('a bike lying when first drawn just lies; one that falls while drawn falls over once', () => {
  const scene = new Scene();
  const side = [1, 0, 0, 0];
  const src: BikeSource = { ...source(), activeIds: () => [1], fallSide: (i) => side[i]! };
  const view = new BikeView(scene, new Map<BikeType, Group>([['dutch', model()], ['road', model()]]), new Map(), src, () => []);
  expect(view.update(0, 0, 0.016)).toEqual([]);
  side[1] = -1;
  expect(view.update(0, 0, 0.016)).toEqual([{ x: 5, z: 0 }]);
  const frame = scene.getObjectByName('bike_dutch_frame') as InstancedMesh;
  const up = () => {
    const m = new Matrix4();
    frame.getMatrixAt(1, m);
    return new Vector3(0, 1, 0).transformDirection(m).y;
  };
  view.update(0, 0, FALL_S / 2);
  const half = up();
  for (let k = 0; k < 60; k++) expect(view.update(0, 0, 0.016)).toEqual([]);
  expect(half).toBeGreaterThan(0.5); // still on its way down
  expect(up()).toBeLessThan(0.3); // lying
  expect(fallFraction(FALL_S / 2)).toBeCloseTo(0.25);
  expect(fallFraction(10)).toBe(1);
});

test('a tiled world: only the bikes here are drawn (ids with gaps); racks of the drawn chunks at their tiles\' heights', () => {
  const scene = new Scene();
  const poses = new Map([[10, { x: 0, y: 0, z: 0, heading: 0 }], [42, { x: 4, y: 0, z: 0, heading: 0 }]]);
  const src: BikeSource = {
    ids: () => [...poses.keys()], pose: (i) => poses.get(i), typeOf: (i) => (poses.has(i) ? 'dutch' : undefined),
    colorOf: (i) => (poses.has(i) ? 0xff0000 : undefined), riddenIds: () => [], activeIds: () => [],
  };
  let racks: { x: number; y: number; z: number; heading: number; kind: number }[] = [];
  const asked: number[] = [];
  const view = new BikeView(scene, new Map<BikeType, Group>([['dutch', model()]]), new Map([[0, model()]]), src, (_x, _z, r) => { asked.push(r); return racks; });
  view.update(0, 0);
  expect(counts(scene)).toEqual(expect.arrayContaining([['bike_dutch_frame', 2], ['rack_0_frame', 0]]));
  expect(asked).toEqual([RACK_RENDER_RADIUS]);
  racks = [{ x: 1, y: 0.5, z: 1, heading: 0, kind: 0 }]; // (its chunk is drawn now)
  view.invalidate();
  view.update(0, 0);
  expect(counts(scene)).toEqual(expect.arrayContaining([['rack_0_frame', 1]]));
  const m = new Matrix4();
  (scene.getObjectByName('rack_0_frame') as InstancedMesh).getMatrixAt(0, m);
  expect(new Vector3().setFromMatrixPosition(m).y).toBeCloseTo(0.5, 5);
  view.update(BIKE_REBUILD_MOVE + 1, 0); // (a rebuild: still drawn)
  expect(counts(scene)).toEqual(expect.arrayContaining([['rack_0_frame', 1]]));
});

test('bike and rack buffers: sized by the 9 loaded chunks of a 1000-chunk world, released when they unload', () => {
  const scene = new Scene();
  // the pool holds 9 chunks × 40 bikes (the world: 1000 × 40); ids start at the chunks' first ids
  const loaded = new Map<number, { x: number; y: number; z: number; heading: number }>();
  for (let c = 0; c < 9; c++) for (let k = 0; k < 40; k++) loaded.set(5000 + c * 40 + k, { x: (c % 3) * 30 + k, y: 0, z: Math.floor(c / 3) * 30, heading: 0 });
  const src: BikeSource = {
    ids: () => [...loaded.keys()], pose: (i) => loaded.get(i), typeOf: (i) => (loaded.has(i) ? 'dutch' : undefined),
    colorOf: () => 0xff0000, riddenIds: () => [], activeIds: () => [],
  };
  let racks = Array.from({ length: 9 * 12 }, (_, k) => ({ x: k % 90, y: 0, z: 10, heading: 0, kind: 0 }));
  const view = new BikeView(scene, new Map<BikeType, Group>([['dutch', model()]]), new Map([[0, model()]]), src, () => racks);
  view.update(0, 0);
  let s = view.stats();
  expect(s.bikes).toBe(360);
  expect(s.bikeCapacity).toBeGreaterThanOrEqual(360);
  expect(s.bikeCapacity).toBeLessThanOrEqual(720); // (the world has 40 000)
  expect(s.racks).toBe(108);
  expect(s.rackCapacity).toBeLessThanOrEqual(216);
  // all but one chunk unload
  for (const i of [...loaded.keys()]) if (i >= 5040) loaded.delete(i);
  racks = racks.slice(0, 12);
  view.invalidate();
  view.update(0, 0);
  s = view.stats();
  expect([s.bikes, s.racks]).toEqual([40, 12]);
  expect(s.bikeCapacity).toBeLessThanOrEqual(160);
  expect(s.rackCapacity).toBeLessThanOrEqual(48);
});

test('a chunk the simulation drops takes its bikes out of the view on the next update (no rebuild of the drawn chunks needed)', () => {
  const scene = new Scene();
  const poses = new Map([[10, { x: 0, y: 0, z: 0, heading: 0 }], [42, { x: 4, y: 0, z: 0, heading: 0 }]]);
  const side = new Map([[10, 0], [42, 0]]);
  const src: BikeSource = {
    ids: () => [...poses.keys()], pose: (i) => poses.get(i), typeOf: (i) => (poses.has(i) ? 'dutch' : undefined),
    colorOf: (i) => (poses.has(i) ? 0xff0000 : undefined), riddenIds: () => [], activeIds: () => [...poses.keys()], fallSide: (i) => side.get(i) ?? 0,
  };
  const view = new BikeView(scene, new Map<BikeType, Group>([['dutch', model()]]), new Map(), src, () => []);
  view.update(0, 0, 0.016);
  side.set(42, 1);
  expect(view.update(0, 0, 0.016)).toEqual([{ x: 4, z: 0 }]); // (42 falls over: re-placed every update)
  poses.delete(42); // its chunk unloads in the simulation
  expect(() => view.update(0, 0, 0.016)).not.toThrow();
  expect(counts(scene)).toEqual(expect.arrayContaining([['bike_dutch_frame', 1]]));
});
