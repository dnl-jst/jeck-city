import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { BoxGeometry, InstancedMesh, Matrix4, MeshStandardMaterial, Scene, Vector3, type Texture } from 'three';
import { ChunkDirectory, type ChunkEntry, type TileObjects } from '@nn/shared';
import { LAMP_LIGHT_Y, lampMatrix, LYING_LIFT, needsTreeRebuild, Props, signCorners, TREE_REBUILD_MOVE, TREE_RENDER_RADIUS, TREE_SHADOW_RADIUS, treeMatrix, treeSets } from './props';
import { nearestLamps, LAMP_SEARCH } from './lighting';
import type { TreeVariant } from './trees';
import { fakeCanvas } from './canvas.test-util';

beforeEach(() => vi.stubGlobal('document', { createElement: () => fakeCanvas() }));
afterEach(() => vi.unstubAllGlobals());

test('lamps and trees stand at their tile\'s spot (y from the tile)', () => {
  const m = new Matrix4();
  const light = lampMatrix({ x: 20, y: 2, z: 30 }, m);
  expect(light.y).toBeCloseTo(2 + LAMP_LIGHT_Y, 5);
  expect([m.elements[12], m.elements[13], m.elements[14]]).toEqual([20, 2, 30]);
  treeMatrix({ x: 55, y: 5.5, z: 10 }, m);
  expect(m.elements[13]).toBeCloseTo(5.5, 5);
});

test('sign uses sign.y', () => {
  const corners = signCorners({ x: 10, y: 47.5, z: 3, heading: 0.7, width: 4 }, 2, 0.6);
  const ys = corners.map((c) => c[1]);
  expect(Math.min(...ys)).toBeCloseTo(47.2);
  expect(Math.max(...ys)).toBeCloseTo(47.8);
  expect(ys.reduce((a, b) => a + b) / 4).toBeCloseTo(47.5);
});

test('treeSets: trees within 80 m cast shadows, 80–250 m are drawn without, beyond not at all', () => {
  expect([TREE_RENDER_RADIUS, TREE_SHADOW_RADIUS]).toEqual([250, 80]);
  const t = (x: number, z: number) => ({ x, y: 0, z });
  const a = [t(0, 0), t(80, 0), t(0, -80.5)], b = [t(176, 176), t(177, 178), t(-50, 10)];
  expect(treeSets([a, b], 0, 0)).toEqual({ near: [a[0], a[1], b[2]], far: [a[2], b[0]] });
  expect(treeSets([a, b], 0, 0, 60, 100)).toEqual({ near: [a[0], b[2]], far: [a[1], a[2]] });
});

test('needsTreeRebuild: never built, or the camera moved more than 20 m since', () => {
  expect(TREE_REBUILD_MOVE).toBe(20);
  expect(needsTreeRebuild(null, 0, 0)).toBe(true);
  expect(needsTreeRebuild({ x: 0, z: 0 }, 12, 16)).toBe(false);
  expect(needsTreeRebuild({ x: 0, z: 0 }, 12, 16.1)).toBe(true);
});

/**
 * A 1000-chunk directory (40 × 25) where every chunk holds 30 lamps, 40 trees, 4 signed shops and one tram stop: the
 * whole world has 30 000 lamps and 40 000 trees.
 */
function world(): { dir: ChunkDirectory; objects: (key: string) => TileObjects; counted: { near: number }; index: ChunkDirectory } {
  const chunks: ChunkEntry[] = [];
  for (let iz = 0; iz < 25; iz++) {
    for (let ix = 0; ix < 40; ix++) {
      chunks.push({ key: `${ix}_${iz}`, ix, iz, glb: null, sim: { file: `sim_${ix}_${iz}.bin`, bytes: 1 }, obj: null, cars: 0, bikes: 0, lamps: 30 });
    }
  }
  const dir = new ChunkDirectory(chunks);
  const counted = { near: 0 };
  // (a stub over the directory: counts what its grid lookups hand out; a scan of `chunks` would throw)
  const index = {
    near: (x: number, z: number, r: number) => { const o = dir.near(x, z, r); counted.near += o.length; return o; },
    entry: (k: string) => dir.entry(k), firstId: dir.firstId.bind(dir), locate: dir.locate.bind(dir),
    get chunks(): never { throw new Error('scanned every chunk'); },
  } as unknown as ChunkDirectory;
  const objects = (key: string): TileObjects => {
    const [ix, iz] = key.split('_').map(Number) as [number, number];
    const at = (k: number, n: number) => ({ x: ix * 200 + 5 + (k * 190) / n, y: 1, z: iz * 200 + 5 + ((k * 37) % 190) });
    return {
      lamps: Array.from({ length: 30 }, (_, k) => at(k, 30)), trees: Array.from({ length: 40 }, (_, k) => at(k, 40)),
      parked: [], bikes: [], racks: [],
      shops: Array.from({ length: 4 }, (_, k) => ({ x: ix * 200 + 50, z: iz * 200 + 50 + k, label: `Laden ${key} ${k}`, type: 'shop', sign: { x: ix * 200 + 50, y: 4, z: iz * 200 + 50 + k, heading: 0, width: 3 } })),
      tramStops: [{ name: `Halt ${key}`, x: ix * 200 + 100, y: 1, z: iz * 200 + 100, heading: 0 }],
    };
  };
  return { dir, objects, counted, index };
}

const variant = (): TreeVariant => {
  const g = new BoxGeometry(), mat = new MeshStandardMaterial();
  return { near: { bark: g, leaves: g }, far: { bark: g, leaves: g }, barkMat: mat, leafMat: mat };
};
const ims = (scene: Scene) => scene.children.filter((c): c is InstancedMesh => (c as InstancedMesh).isInstancedMesh);

test('lamps, trees, signs and stops exist exactly for the drawn chunks; buffers sized by them, not by the world, and freed on unload', () => {
  const { objects, index } = world();
  const scene = new Scene();
  const props = new Props(scene, [variant()], index);
  // 9 chunks around (2100, 1300): 3 × 3 of the 1000
  const drawn = new Map<string, TileObjects>();
  for (let ix = 9; ix <= 11; ix++) for (let iz = 5; iz <= 7; iz++) drawn.set(`${ix}_${iz}`, objects(`${ix}_${iz}`));
  props.rebuild(drawn);
  props.updateTrees(2100, 1300);
  let s = props.stats();
  expect(s.chunks).toBe(9);
  expect(s.lamps).toBe(9 * 30);
  expect(s.lampCapacity).toBeGreaterThanOrEqual(270);
  expect(s.lampCapacity).toBeLessThanOrEqual(2 * 270); // (doubling: 512 for 270 — the world has 30 000)
  expect(s.trees).toBeGreaterThan(0);
  expect(s.trees).toBeLessThanOrEqual(9 * 40);
  expect(s.treeCapacity).toBeLessThanOrEqual(2 * 2 * 9 * 40);
  expect(s.signTextures).toBe(9); // one atlas per chunk
  expect(s.stops).toBe(9);
  expect(scene.getObjectByName('shopSigns:10_6')).toBeDefined();
  expect(ims(scene).every((m) => m.instanceMatrix.count <= 1024)).toBe(true);
  // the atlas of a chunk is freed with it
  const sign = scene.getObjectByName('shopSigns:10_6') as unknown as { material: { map: Texture } };
  let freed = 0;
  sign.material.map.addEventListener('dispose', () => freed++);
  // all but one chunk unload
  props.rebuild(new Map([['9_5', drawn.get('9_5')!]]));
  s = props.stats();
  expect([s.chunks, s.lamps, s.signTextures, s.stops]).toEqual([1, 30, 1, 1]);
  expect(freed).toBe(1);
  expect(scene.getObjectByName('shopSigns:10_6')).toBeUndefined();
  expect(s.lampCapacity).toBeLessThanOrEqual(64); // shrunk again
  props.rebuild(new Map());
  expect(props.stats()).toMatchObject({ chunks: 0, lamps: 0, signTextures: 0, stops: 0 });
});

test('the light pool asks the chunks around the camera only: no lookup hands out more than the neighbourhood', () => {
  const { dir, objects, counted, index } = world();
  const props = new Props(new Scene(), [], index);
  const drawn = new Map<string, TileObjects>();
  for (let ix = 0; ix < 40; ix++) for (let iz = 0; iz < 25; iz++) drawn.set(`${ix}_${iz}`, objects(`${ix}_${iz}`)); // everything drawn
  props.rebuild(drawn);
  counted.near = 0;
  const near = nearestLamps((x, z, r) => props.lampsNear(x, z, r), 2100, 1300, 8);
  expect(near).toHaveLength(8);
  // the chunks within LAMP_SEARCH of the point: a 3 × 3 block at most
  expect(counted.near).toBe(dir.near(2100, 1300, LAMP_SEARCH).length);
  expect(counted.near).toBeLessThanOrEqual(9);
  const d = near.map((l) => Math.hypot(l.x - 2100, l.z - 1300));
  expect(d).toEqual([...d].sort((a, b) => a - b));
  // ids are the sim's: the directory's first id of the chunk + the index in the tile
  expect(near.every((l) => dir.locate('lamp', l.id).key === `${Math.floor(l.x / 200)}_${Math.floor(l.z / 200)}`)).toBe(true);
  // a knocked-down lamp gives no light
  const first = near[0]!;
  expect(nearestLamps((x, z, r) => props.lampsNear(x, z, r), 2100, 1300, 8, new Set([first.id]))[0]!.id).not.toBe(first.id);
  props.knockDown(first.id);
  expect(props.lampsNear(2100, 1300, LAMP_SEARCH).some((l) => l.id === first.id)).toBe(false);
});

test('a lamp reported fallen whose chunk is not drawn is remembered, and drawn fallen when the chunk arrives', () => {
  const { dir, objects, index } = world();
  const scene = new Scene();
  const props = new Props(scene, [], index);
  const id = dir.firstId('lamp', '12_3') + 4;
  props.knockDown(id);
  expect(props.fallenLamps()).toEqual([id]);
  expect(props.drawnFallen()).toEqual([]); // (nothing to draw: its chunk is not here)
  expect(scene.getObjectByName(`fallenLamp:${id}`)).toBeUndefined();
  const o = objects('12_3');
  props.rebuild(new Map([['12_3', o]]));
  expect(props.drawnFallen()).toEqual([id]);
  expect(props.stats().lamps).toBe(29); // it left the standing (lit) set
  const g = scene.getObjectByName(`fallenLamp:${id}`)!;
  // lying at its spot until a pose comes
  expect([g.position.x, g.position.y, g.position.z]).toEqual([o.lamps[4]!.x, o.lamps[4]!.y + LYING_LIFT, o.lamps[4]!.z]);
  expect(new Vector3(0, 1, 0).applyQuaternion(g.quaternion).z).toBeCloseTo(1);
  props.syncFallen((i) => (i === id ? { x: 1, y: 2, z: 3, qx: 0, qy: 0, qz: 0, qw: 1 } : undefined));
  expect(g.position.toArray()).toEqual([1, 2, 3]);
  props.rebuild(new Map()); // the chunk goes: the mesh too, the lamp stays remembered
  expect(scene.getObjectByName(`fallenLamp:${id}`)).toBeUndefined();
  expect(props.fallenLamps()).toEqual([id]);
  props.standUp(id);
  props.rebuild(new Map([['12_3', o]]));
  expect(props.drawnFallen()).toEqual([]);
  expect(props.stats().lamps).toBe(30);
});
