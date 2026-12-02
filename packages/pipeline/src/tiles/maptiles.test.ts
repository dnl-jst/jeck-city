import { describe, expect, it } from 'vitest';
import { parseMapData, type MapData } from '@nn/shared';
import { MAP_TILE, mapOverview, mapTileFile, mapTiles, OVERVIEW_ROAD_KINDS } from './maptiles.js';

const map: MapData = parseMapData({
  version: 1,
  bounds: { minX: -1500, minZ: -200, maxX: 2100, maxZ: 1500 },
  boundary: [-1500, -200, 2100, -200, 2100, 1500, -1500, 1500],
  roads: [
    { kind: 'primary', name: 'Ring', width: 12, pts: [-1500, 10, 2100, 10] }, // across four tiles in x
    { kind: 'footway', width: 2, pts: [100, 100, 120, 130] },
    { kind: 'secondary', width: 10, pts: [999.9, 999.9, 1000, 1000] }, // its corner lies on a tile corner
    { kind: 'service', width: 4, pts: [] }, // no points: on no tile
  ],
  buildings: [[10, 10, 20, 10, 20, 20], [-5, -5, 5, -5, 5, 5]],
  greens: [[1500, 1200, 1600, 1200, 1600, 1300]],
  water: [[-1400, -100, 2000, -100, 2000, 1400, -1400, 1400]],
  squares: [{ name: 'Platz', pts: [500, 500, 520, 500, 520, 520] }],
  tram: [[0, 999, 0, 1001]],
  tramStops: [{ name: 'Halt', x: 1000, z: -0.5 }, { name: 'Eck', x: -0.1, z: 0 }],
});

/** The 1 km tiles a box overlaps (half-open squares). */
function expected(minX: number, minZ: number, maxX: number, maxZ: number): string[] {
  const keys: string[] = [];
  for (let kz = Math.floor(minZ / MAP_TILE); kz <= Math.floor(maxZ / MAP_TILE); kz++)
    for (let kx = Math.floor(minX / MAP_TILE); kx <= Math.floor(maxX / MAP_TILE); kx++) keys.push(`${kx}_${kz}`);
  return keys;
}

describe('mapTiles', () => {
  const tiles = mapTiles(map);
  // (items compared by value: the tiles are validated copies)
  const where = (pick: (t: MapData) => readonly unknown[], item: unknown) =>
    [...tiles].filter(([, t]) => pick(t).some((x) => JSON.stringify(x) === JSON.stringify(item))).map(([k]) => k).sort();

  it('puts every item into exactly the tiles its bounding box overlaps', () => {
    expect(where((t) => t.roads, map.roads[0])).toEqual(expected(-1500, 10, 2100, 10).sort());
    expect(where((t) => t.roads, map.roads[1])).toEqual(['0_0']);
    expect(where((t) => t.roads, map.roads[2])).toEqual(['0_0', '0_1', '1_0', '1_1']);
    expect(where((t) => t.roads, map.roads[3])).toEqual([]);
    expect(where((t) => t.buildings, map.buildings[1])).toEqual(['-1_-1', '-1_0', '0_-1', '0_0']);
    expect(where((t) => t.greens, map.greens[0])).toEqual(['1_1']);
    expect(where((t) => t.water, map.water[0])).toEqual(expected(-1400, -100, 2000, 1400).sort());
    expect(where((t) => t.squares, map.squares[0])).toEqual(['0_0']);
    expect(where((t) => t.tram, map.tram[0])).toEqual(['0_0', '0_1']);
    expect(where((t) => t.tramStops, map.tramStops[0])).toEqual(['1_-1']);
    expect(where((t) => t.tramStops, map.tramStops[1])).toEqual(['-1_0']);
  });

  it('every map item with points appears in at least one tile; tiles are valid MapData in kz, kx order', () => {
    const lists = ['roads', 'buildings', 'greens', 'water', 'squares', 'tram', 'tramStops'] as const;
    for (const kind of lists) {
      for (const item of map[kind]) {
        if (kind === 'roads' && (item as MapData['roads'][number]).pts.length === 0) continue;
        expect(where((t) => t[kind], item).length, `${kind} item`).toBeGreaterThan(0);
      }
    }
    const keys = [...tiles.keys()];
    const order = keys.map((k) => k.split('_').map(Number) as [number, number]);
    expect(order).toEqual([...order].sort((a, b) => a[1] - b[1] || a[0] - b[0]));
    for (const [key, t] of tiles) {
      const [kx, kz] = key.split('_').map(Number) as [number, number];
      expect(t.bounds).toEqual({ minX: kx * 1000, minZ: kz * 1000, maxX: kx * 1000 + 1000, maxZ: kz * 1000 + 1000 });
      expect(t.boundary).toEqual([]);
      expect(parseMapData(JSON.parse(JSON.stringify(t)))).toEqual(t);
    }
    expect(mapTileFile('-1_2')).toBe('map_-1_2.json');
  });
});

describe('mapOverview', () => {
  it('holds bounds, boundary, water, tram, tram stops, greens, squares and the roads down to service ones; no buildings, no paths', () => {
    const o = mapOverview(map);
    expect(o.bounds).toEqual(map.bounds);
    expect(o.boundary).toEqual(map.boundary);
    expect(o.water).toEqual(map.water);
    expect(o.tram).toEqual(map.tram);
    expect(o.tramStops).toEqual(map.tramStops);
    expect(o.roads).toEqual(map.roads.filter((r) => OVERVIEW_ROAD_KINDS.includes(r.kind)));
    expect(o.roads.map((r) => r.kind)).toEqual(['primary', 'secondary', 'service']);
    expect(OVERVIEW_ROAD_KINDS).toEqual(['primary', 'secondary', 'tertiary', 'residential', 'unclassified', 'living_street', 'pedestrian', 'service']);
    expect(o.greens).toEqual(map.greens);
    expect(o.squares).toEqual(map.squares);
    expect(o.buildings).toEqual([]);
  });
});
