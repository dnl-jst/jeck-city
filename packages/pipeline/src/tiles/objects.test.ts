import { describe, expect, it } from 'vitest';
import { chunkKey, quantizeTileObjects } from '@nn/shared';
import { assignObjects, poseObjects, type Ground, type PlannedObjects } from './objects.js';

const planned: PlannedObjects = {
  lamps: [[200, 100], [199.9996, 100], [-0.0004, 5], [-0.0006, 5]],
  trees: [[10, 10], [410, 610]],
  tramStops: [{ name: 'A', x: 1, z: 2, heading: 0.1 }],
  shops: [{ x: 399.9999, z: 0, label: 'L', type: 't' }],
  bikeRacks: [{ x: 5, z: 5, heading: 0, kind: 1 }],
  bikes: [{ x: 250, z: 10, heading: 0.3, type: 3, color: 7 }, { x: 0, z: -0.5, heading: 0, type: 6, color: 1, down: true }, { x: 251, z: 11, heading: 0, type: 0, color: 2 }],
  parked: [{ x: 400, z: 400, heading: 1, color: 3 }, { x: 10, z: 10, heading: 2, color: 4, type: 2 }],
};

describe('assignObjects', () => {
  const { chunks, spawnBike } = assignObjects(planned);
  const all = (kind: 'lamps' | 'trees' | 'tramStops' | 'shops' | 'racks' | 'bikes' | 'parked') => [...chunks.values()].flatMap((c) => c[kind] as unknown[]);

  it('every object lands in exactly one chunk: the sums equal the planned lists', () => {
    expect(all('lamps').length).toBe(planned.lamps.length);
    expect(all('trees').length).toBe(planned.trees.length);
    expect(all('tramStops').length).toBe(planned.tramStops.length);
    expect(all('shops').length).toBe(planned.shops.length);
    expect(all('racks').length).toBe(planned.bikeRacks.length);
    expect(all('bikes').length).toBe(planned.bikes.length);
    expect(all('parked').length).toBe(planned.parked.length);
  });

  it('a chunk is chosen by the quantised x, z: on a chunk line → the chunk it starts', () => {
    expect(chunks.get('1_0')!.lamps.map((l) => l.x)).toEqual([200, 200]); // 199.9996 rounds to 200 mm first
    expect(chunks.get('0_0')!.lamps.map((l) => l.x)).toEqual([0]); // −0.0004 → +0
    expect(Object.is(chunks.get('0_0')!.lamps[0]!.x, 0)).toBe(true);
    expect(chunks.get('-1_0')!.lamps.map((l) => l.x)).toEqual([-0.001]);
    expect(chunks.get('2_0')!.shops.map((s) => s.x)).toEqual([400]);
    expect(chunks.get('2_2')!.parked).toHaveLength(1);
    expect(chunks.get('0_-1')!.bikes.map((b) => b.type)).toEqual([6]);
    for (const [key, c] of chunks) for (const o of [...c.lamps, ...c.trees, ...c.parked, ...c.bikes, ...c.racks, ...c.shops, ...c.tramStops]) expect(chunkKey(o.x, o.z)).toBe(key);
  });

  it('keeps the manifest order within a chunk and the codec’s quantisation; spawnBike is bikes[0]', () => {
    const b = chunks.get('1_0')!.bikes;
    expect(b.map((x) => x.color)).toEqual([7, 2]);
    expect(b[0]).toEqual({ x: 250, y: 0, z: 10, heading: Math.fround(0.3), type: 3, color: 7, down: false });
    expect(chunks.get('0_-1')!.bikes[0]!.down).toBe(true);
    expect(chunks.get('2_2')!.parked[0]!.type).toBe(0); // (missing type → 0, as the manifest parser does)
    expect(spawnBike).toEqual({ key: '1_0', index: 0 });
    expect(assignObjects({ ...planned, bikes: [] }).spawnBike).toBeNull();
    for (const c of chunks.values()) expect(quantizeTileObjects(c)).toEqual(c);
  });
});

describe('poseObjects', () => {
  it('derives every height from the quantised position and quantises the result', () => {
    const asked: [string, number, number][] = [];
    const g: Ground = {
      height: (x, z) => (asked.push(['h', x, z]), 10 + x / 1000),
      parked: (x, z, heading) => ({ x, y: 11.23456, z, qx: 0.1, qy: Math.sin(heading / 2), qz: 0, qw: Math.cos(heading / 2) }),
      surface: (x, z, fromY) => (asked.push(['s', x, z]), x > 250 ? fromY - 1.37 : null),
    };
    const o = assignObjects(planned).chunks.get('1_0')!;
    const p = poseObjects(o, g);
    expect(p.lamps.map((l) => l.y)).toEqual([10.2, 10.2]);
    expect(p.bikes.map((b) => b.y)).toEqual([10.25, 10.251 + 1.5 - 1.37].map((v) => Math.round(v * 1000) / 1000));
    expect(asked.every(([, x]) => x === 200 || x === 250 || x === 251)).toBe(true);
    const c = poseObjects(assignObjects(planned).chunks.get('2_2')!, g).parked[0]!;
    expect(c.y).toBe(11.235);
    expect(c.qy).toBe(Math.fround(Math.sin(Math.fround(1) / 2)));
    expect(quantizeTileObjects(p)).toEqual(p);
  });
});
