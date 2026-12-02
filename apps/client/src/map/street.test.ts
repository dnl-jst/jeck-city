import { describe, expect, it } from 'vitest';
import type { MapData } from '@nn/shared';
import { MapTiles } from './tiles';
import { StreetTracker } from './street';

const data: MapData = {
  version: 1, bounds: { minX: -300, minZ: -300, maxX: 300, maxZ: 300 }, boundary: [],
  roads: [
    { kind: 'residential', name: 'A', width: 6, pts: [-100, 0, 100, 0] },
    { kind: 'residential', name: 'B', width: 6, pts: [0, -100, 0, 100] },
    { kind: 'footway', width: 2, pts: [-100, 5, 100, 5] },
  ],
  buildings: [], greens: [], water: [], squares: [], tram: [], tramStops: [],
};
// (no tiles: the overview's roads only)
const make = () => new StreetTracker(new MapTiles(data, { size: 1000, tiles: [] }, () => Promise.reject(new Error('no tiles'))));

describe('StreetTracker', () => {
  it('asks the map for its roads only (no buildings, greens or squares per frame)', () => {
    const tiles = new MapTiles({ ...data, buildings: [[1, 1, 2, 1, 2, 2]] }, { size: 1000, tiles: [] }, () => Promise.reject(new Error('no tiles')));
    const asked: unknown[] = [];
    const t = new StreetTracker({ query: (a, b, c, d, detail, kinds) => { asked.push(kinds); return tiles.query(a, b, c, d, detail, kinds); } });
    expect(t.update(50, 3)).toBe('A');
    expect(asked).toEqual([['roads']]);
    expect(tiles.query(-10, -10, 10, 10, true, ['roads']).buildings).toEqual([]);
    expect(tiles.query(-10, -10, 10, 10, true).buildings).toHaveLength(1);
  });

  it('names the nearest named road', () => {
    expect(make().update(50, 3)).toBe('A');
  });
  it('keeps the current name near a junction', () => {
    const t = make();
    t.update(50, 3);
    expect(t.update(2, 2.5)).toBe('A');
  });
  it('switches when clearly closer', () => {
    const t = make();
    t.update(50, 3);
    t.update(2, 2.5);
    expect(t.update(1, 40)).toBe('B');
  });
  it('empty when nothing within 25 m', () => {
    const t = make();
    t.update(50, 3);
    expect(t.update(200, 200)).toBe('');
  });
});
