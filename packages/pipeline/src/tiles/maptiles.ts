import { parseMapData, type MapData } from '@nn/shared';

/** Side of a map tile (m). */
export const MAP_TILE = 1000;
/**
 * Road kinds in map_overview.json (the zoomed-out big map and the minimap's stand-in for a tile still loading): the
 * street network down to service roads, as the client draws it at every scale (map/style.ts: minPx ≥ 1); footways,
 * paths and cycleways (1 px lines when zoomed out, 0.9 MB) come with the tiles only.
 */
export const OVERVIEW_ROAD_KINDS: readonly string[] = ['primary', 'secondary', 'tertiary', 'residential', 'unclassified', 'living_street', 'pedestrian', 'service'];
export const MAP_OVERVIEW_FILE = 'map_overview.json';
export const mapTileFile = (key: string): string => `map_${key}.json`;

/** Bounding box of a flat [x0, z0, x1, z1, …] list. */
function box(pts: readonly number[]): { minX: number; minZ: number; maxX: number; maxZ: number } {
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  for (let i = 0; i + 1 < pts.length; i += 2) {
    minX = Math.min(minX, pts[i]!);
    maxX = Math.max(maxX, pts[i]!);
    minZ = Math.min(minZ, pts[i + 1]!);
    maxZ = Math.max(maxZ, pts[i + 1]!);
  }
  return { minX, minZ, maxX, maxZ };
}

type Lists = Omit<MapData, 'version' | 'bounds' | 'boundary'>;
const emptyLists = (): Lists => ({ roads: [], buildings: [], greens: [], water: [], squares: [], tram: [], tramStops: [] });

/**
 * The map cut into MAP_TILE squares, key 'kx_kz' (kx = floor(x / MAP_TILE)): an item goes into every tile whose
 * half-open square [kx·1000, kx·1000 + 1000) × [kz·1000, …) its bounding box overlaps, so every point of an item lies
 * in a tile that holds it; order of the whole map kept. A tile is a MapData: bounds = its square, boundary empty (the
 * overview has it). Keys sorted by kz, then kx; only tiles with at least one item.
 */
export function mapTiles(map: MapData): Map<string, MapData> {
  const tiles = new Map<string, Lists & { kx: number; kz: number }>();
  const add = <K extends keyof Lists>(kind: K, item: Lists[K][number], pts: readonly number[]): void => {
    const b = box(pts);
    if (!Number.isFinite(b.minX)) return; // (no points: on no tile)
    for (let kz = Math.floor(b.minZ / MAP_TILE); kz <= Math.floor(b.maxZ / MAP_TILE); kz++) {
      for (let kx = Math.floor(b.minX / MAP_TILE); kx <= Math.floor(b.maxX / MAP_TILE); kx++) {
        const key = `${kx}_${kz}`;
        let t = tiles.get(key);
        if (!t) tiles.set(key, (t = { ...emptyLists(), kx, kz }));
        (t[kind] as Lists[K][number][]).push(item);
      }
    }
  };
  for (const r of map.roads) add('roads', r, r.pts);
  for (const b of map.buildings) add('buildings', b, b);
  for (const g of map.greens) add('greens', g, g);
  for (const w of map.water) add('water', w, w);
  for (const s of map.squares) add('squares', s, s.pts);
  for (const t of map.tram) add('tram', t, t);
  for (const s of map.tramStops) add('tramStops', s, [s.x, s.z]);
  const out = new Map<string, MapData>();
  for (const [key, { kx, kz, ...lists }] of [...tiles].sort(([, a], [, b]) => a.kz - b.kz || a.kx - b.kx)) {
    const bounds = { minX: kx * MAP_TILE, minZ: kz * MAP_TILE, maxX: (kx + 1) * MAP_TILE, maxZ: (kz + 1) * MAP_TILE };
    out.set(key, parseMapData({ version: 1, bounds, boundary: [], ...lists }));
  }
  return out;
}

/**
 * The zoomed-out map: bounds, boundary, water, greens, squares, tram and tram stops whole, roads of OVERVIEW_ROAD_KINDS;
 * no buildings (12.9 of the whole map's 15.7 MB).
 */
export function mapOverview(map: MapData): MapData {
  return parseMapData({
    version: 1, bounds: map.bounds, boundary: map.boundary, roads: map.roads.filter((r) => OVERVIEW_ROAD_KINDS.includes(r.kind)),
    buildings: [], greens: map.greens, water: map.water, squares: map.squares, tram: map.tram, tramStops: map.tramStops,
  });
}
