import { parseMapData, type MapData } from '@nn/shared';
import { retryDelayMs, TILE_TIMEOUT_MS } from '../sim-tiles';
import { MapGrid } from './grid';
import { viewBox, type MapView } from './view';

/** What one map draw needs (the visible part of the map); water, tram stops and the boundary are the overview's, whole. */
export type MapLayers = Pick<MapData, 'boundary' | 'water' | 'roads' | 'buildings' | 'greens' | 'squares' | 'tram' | 'tramStops'>;

/**
 * Big map: from this scale (px/m) on it draws the map tiles of its rectangle (and requests them); below, the overview
 * alone (no buildings, footways or paths) – at 2 m per pixel a building is a few pixels, and the rectangle (2.6 × 1.4 km
 * at 1280 × 720) touches up to 12 tiles.
 */
export const MAP_DETAIL_SCALE = 0.5;
/** Tiles requested around the player (m, a square): the minimap shows ±125 m (corners ±177 m), the rest is lead. */
export const MAP_WANT_M = 400;
/** A loaded tile farther than this (m, from the player to its square) is dropped – not while the big map is open. */
export const MAP_DROP_M = 1500;
/** Every rectangle is widened by this (m): the widest road (12 m) reaches beyond its points' bounding box. */
export const MAP_ROAD_MARGIN_M = 12;

/** The big map's request for view `v`: the box around its rectangle (any rotation), and whether tiles are drawn. */
export function mapRequest(v: MapView): { box: [number, number, number, number]; detail: boolean } {
  return { box: viewBox(v), detail: v.scale >= MAP_DETAIL_SCALE };
}

export type MapKind = 'roads' | 'buildings' | 'greens' | 'squares';
type Kind = MapKind;
const KINDS: readonly Kind[] = ['roads', 'buildings', 'greens', 'squares'];
/** Numeric tile key (|kx|, |kz| < 32768 tiles): no string per lookup in the per-frame queries. */
const num = (kx: number, kz: number): number => (kx + 32768) * 65536 + (kz + 32768);

/**
 * The tiles (kx0, kz0, kx1, kz1; side `size`) a flat [x0, z0, x1, z1, …] item lies in, by the pipeline's rule (mapTiles:
 * its bounding box against half-open squares, kx = floor(x / size)); an item without points: an empty range.
 */
export function itemTiles(pts: readonly number[], size: number): [number, number, number, number] {
  let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
  for (let k = 0; k + 1 < pts.length; k += 2) {
    const x = pts[k]!, z = pts[k + 1]!;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (z < z0) z0 = z;
    if (z > z1) z1 = z;
  }
  if (x0 > x1) return [1, 1, 0, 0];
  return [Math.floor(x0 / size), Math.floor(z0 / size), Math.floor(x1 / size), Math.floor(z1 / size)];
}
/** Per item the tiles its bounding box overlaps (as the pipeline cut them): kx0, kz0, kx1, kz1. */
type Ranges = Int32Array;
type Tile = { data: MapData; grid: MapGrid; ranges: Record<Kind, Ranges> };
/** Tile range of a query: kx0, kz0, kx1, kz1. */
type Range = [number, number, number, number];

/**
 * The map in 1 km tiles (map_<kx>_<kz>.json, a MapData each, an item in every tile its bounding box overlaps) over the
 * overview (map_overview.json: bounds, boundary, water, greens, squares, tram and tram stops whole, the roads down to
 * service ones; no buildings, no paths). Tiles are
 * requested around the player (follow) and for the big map's rectangle (request); a tile not (yet) loaded shows the
 * overview underneath. An item held by several tiles is drawn from the first loaded one of them in the queried range
 * (rows of kz, then kx), an overview item only when none of its tiles is: no duplicates, without ids. A failed tile is
 * retried with the loader's backoff (5, 15, 45 s); until it arrives the overview stands in.
 */
export class MapTiles {
  /** +1 whenever the loaded tiles change (the big map redraws). */
  revision = 0;
  private readonly files = new Map<string, string>();
  private readonly loaded = new Map<string, Tile>();
  /** The loaded tiles by numeric key (num), for the queries. */
  private readonly byNum = new Map<number, Tile>();
  private readonly loading = new Set<string>();
  private readonly failed = new Map<string, { count: number; retryAt: number }>();
  private readonly overviewGrid: MapGrid;
  private readonly overviewRanges: Record<Kind, Ranges>;
  private readonly size: number;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private held = false;

  constructor(
    readonly overview: MapData, manifest: { size: number; tiles: readonly { key: string; file: string }[] },
    private readonly read: (file: string, signal: AbortSignal) => Promise<unknown>,
    opts: { now?: () => number; timeoutMs?: number } = {},
  ) {
    this.size = manifest.size;
    for (const t of manifest.tiles) this.files.set(t.key, t.file);
    this.now = opts.now ?? (() => performance.now());
    this.timeoutMs = opts.timeoutMs ?? TILE_TIMEOUT_MS;
    this.overviewGrid = new MapGrid(overview, 200);
    this.overviewRanges = this.rangesOf(overview);
  }

  get bounds(): MapData['bounds'] {
    return this.overview.bounds;
  }

  /** Downloads in flight. */
  get pending(): number {
    return this.loading.size;
  }

  /** Keys of the loaded tiles. */
  keys(): string[] {
    return [...this.loaded.keys()];
  }

  /** Keys of the tiles waiting for their retry. */
  failing(): string[] {
    return [...this.failed.keys()];
  }

  /** While held (the big map is open) no tile is dropped. */
  hold(on: boolean): void {
    this.held = on;
  }

  /** Every frame: requests the tiles within MAP_WANT_M of the player; drops those beyond MAP_DROP_M unless held. */
  follow(x: number, z: number): void {
    this.request(x - MAP_WANT_M, z - MAP_WANT_M, x + MAP_WANT_M, z + MAP_WANT_M);
    if (this.held) return;
    for (const [key, t] of this.loaded) {
      const b = t.data.bounds;
      if (Math.hypot(Math.max(b.minX - x, 0, x - b.maxX), Math.max(b.minZ - z, 0, z - b.maxZ)) <= MAP_DROP_M) continue;
      this.loaded.delete(key);
      this.byNum.delete(this.numOf(key));
      this.revision++;
    }
  }

  /** Requests every tile the rectangle (widened by MAP_ROAD_MARGIN_M) touches that is not loaded, loading or waiting for its retry. */
  request(minX: number, minZ: number, maxX: number, maxZ: number): void {
    const [kx0, kz0, kx1, kz1] = this.range(minX, minZ, maxX, maxZ);
    const now = this.now();
    for (let kz = kz0; kz <= kz1; kz++) {
      for (let kx = kx0; kx <= kx1; kx++) {
        const key = `${kx}_${kz}`;
        const file = this.files.get(key);
        if (file === undefined || this.loaded.has(key) || this.loading.has(key) || (this.failed.get(key)?.retryAt ?? -Infinity) > now) continue;
        void this.load(key, file);
      }
    }
  }

  /**
   * What is drawn in the rectangle: with `detail`, the loaded tiles it touches (widened by MAP_ROAD_MARGIN_M) and the
   * overview's items where none of their tiles is loaded; without, the overview alone. Water, tram stops and the
   * boundary whole. kinds: the item lists to fill (default all; the street name asks for the roads only).
   */
  query(minX: number, minZ: number, maxX: number, maxZ: number, detail: boolean, kinds: readonly MapKind[] = KINDS): MapLayers {
    const m = MAP_ROAD_MARGIN_M;
    const [x0, z0, x1, z1] = [minX - m, minZ - m, maxX + m, maxZ + m];
    const ov = this.overview;
    const items = this.overviewGrid.query(x0, z0, x1, z1);
    const out: MapLayers = { boundary: ov.boundary, water: ov.water, tramStops: ov.tramStops, tram: items.tram.map((i) => ov.tram[i]!), roads: [], buildings: [], greens: [], squares: [] };
    const q = this.range(minX, minZ, maxX, maxZ);
    for (const kind of kinds) {
      const list = ov[kind] as unknown[], to = out[kind] as unknown[], r = this.overviewRanges[kind];
      for (const i of items[kind]) if (!detail || this.first(r, i, q) === null) to.push(list[i]);
    }
    if (!detail) return out;
    for (let kz = q[1]; kz <= q[3]; kz++) {
      for (let kx = q[0]; kx <= q[2]; kx++) {
        const t = this.byNum.get(num(kx, kz));
        if (!t) continue;
        const found = t.grid.query(x0, z0, x1, z1);
        for (const kind of kinds) {
          const list = t.data[kind] as unknown[], to = out[kind] as unknown[], r = t.ranges[kind];
          for (const i of found[kind]) if (this.first(r, i, q) === t) to.push(list[i]);
        }
      }
    }
    return out;
  }

  /** The first loaded tile (rows of kz, then kx) among item i's tiles within range q; null if none. */
  private first(r: Ranges, i: number, q: Range): Tile | null {
    const o = i * 4;
    const kx0 = Math.max(r[o]!, q[0]), kz0 = Math.max(r[o + 1]!, q[1]), kx1 = Math.min(r[o + 2]!, q[2]), kz1 = Math.min(r[o + 3]!, q[3]);
    for (let kz = kz0; kz <= kz1; kz++) {
      for (let kx = kx0; kx <= kx1; kx++) {
        const t = this.byNum.get(num(kx, kz));
        if (t) return t;
      }
    }
    return null;
  }

  /** Tiles touched by the rectangle widened by MAP_ROAD_MARGIN_M. */
  private range(minX: number, minZ: number, maxX: number, maxZ: number): Range {
    const s = this.size, m = MAP_ROAD_MARGIN_M;
    return [Math.floor((minX - m) / s), Math.floor((minZ - m) / s), Math.floor((maxX + m) / s), Math.floor((maxZ + m) / s)];
  }

  private rangesOf(d: MapData): Record<Kind, Ranges> {
    return { roads: this.ranges(d.roads.map((r) => r.pts)), buildings: this.ranges(d.buildings), greens: this.ranges(d.greens), squares: this.ranges(d.squares.map((sq) => sq.pts)) };
  }

  /** Per item the tiles it lies in (itemTiles). */
  private ranges(lists: readonly (readonly number[])[]): Ranges {
    const out = new Int32Array(lists.length * 4);
    lists.forEach((pts, i) => out.set(itemTiles(pts, this.size), i * 4));
    return out;
  }

  private numOf(key: string): number {
    const [kx, kz] = key.split('_').map(Number);
    return num(kx!, kz!);
  }

  private async load(key: string, file: string): Promise<void> {
    this.loading.add(key);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), this.timeoutMs);
    try {
      const data = parseMapData(await this.read(file, abort.signal));
      const t: Tile = { data, grid: new MapGrid(data), ranges: this.rangesOf(data) };
      this.loaded.set(key, t);
      this.byNum.set(this.numOf(key), t);
      this.failed.delete(key);
      this.revision++;
    } catch (err) {
      const count = (this.failed.get(key)?.count ?? 0) + 1;
      this.failed.set(key, { count, retryAt: this.now() + retryDelayMs(count) });
      console.warn(`map tile ${file}:`, err instanceof Error ? err.message : err);
    } finally {
      clearTimeout(timer);
      this.loading.delete(key);
    }
  }
}
