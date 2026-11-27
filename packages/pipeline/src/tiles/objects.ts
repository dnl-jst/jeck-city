import { chunkKey, quantizeTileObjects, type CarPose, type Shop, type TileObjects } from '@nn/shared';

/**
 * The world's objects as the pipeline plans them (x, z rounded to 1 cm, no heights yet), before they go into the sim
 * tiles. lamps, trees: [x, z]. tramStops: shelter centres, heading = track direction (the track to the left). bikeRacks:
 * one per hoop, kind 0 stand / 1 wall loop, heading = the direction bikes stand in. bikes: type = index in BIKE_TYPES,
 * bikes[0] is the cargo bike at the spawn (spawnBike), down = lying. parked: type = index in CAR_TYPES (missing: 0).
 */
export type PlannedObjects = {
  lamps: [number, number][];
  trees: [number, number][];
  tramStops: { name: string; x: number; z: number; heading: number }[];
  shops: Shop[];
  bikeRacks: { x: number; z: number; heading: number; kind: 0 | 1 }[];
  bikes: { x: number; z: number; heading: number; type: number; color: number; down?: boolean }[];
  parked: { x: number; z: number; heading: number; color: number; type?: number }[];
};

/**
 * Where an object's final pose comes from (the shared functions the server uses at load today): height = heightAt on
 * the world's terrain, parked = parkedPose, surface = surfaceBelow against the static city and terrain.
 */
export type Ground = {
  height(x: number, z: number): number;
  parked(x: number, z: number, heading: number): CarPose;
  surface(x: number, z: number, fromY: number): number | null;
};

/** The chunk's objects as the codec stores them (quantised), every y still 0 and every parked rotation the identity. */
export type UnposedObjects = TileObjects;

const empty = (): TileObjects => ({ lamps: [], trees: [], parked: [], bikes: [], racks: [], shops: [], tramStops: [] });

/**
 * The planned objects per chunk: quantised first (int32 mm, float32 angles: quantizeTileObjects), then put into the
 * chunk of their quantised x, z (chunkKey: a point on a chunk line belongs to the chunk it starts), list order kept
 * within a chunk. spawnBike: where bikes[0] (the cargo bike at the spawn) went, null without bikes.
 */
export function assignObjects(p: PlannedObjects): { chunks: Map<string, UnposedObjects>; spawnBike: { key: string; index: number } | null } {
  const q = quantizeTileObjects({
    lamps: p.lamps.map(([x, z]) => ({ x, y: 0, z })),
    trees: p.trees.map(([x, z]) => ({ x, y: 0, z })),
    parked: p.parked.map((c) => ({ x: c.x, y: 0, z: c.z, qx: 0, qy: 0, qz: 0, qw: 1, heading: c.heading, color: c.color, type: c.type ?? 0 })),
    bikes: p.bikes.map((b) => ({ x: b.x, y: 0, z: b.z, heading: b.heading, type: b.type, color: b.color, down: b.down === true })),
    racks: p.bikeRacks.map((r) => ({ x: r.x, y: 0, z: r.z, heading: r.heading, kind: r.kind })),
    shops: p.shops,
    tramStops: p.tramStops.map((s) => ({ name: s.name, x: s.x, y: 0, z: s.z, heading: s.heading })),
  });
  const chunks = new Map<string, TileObjects>();
  const at = (o: { x: number; z: number }): TileObjects => {
    const key = chunkKey(o.x, o.z);
    let c = chunks.get(key);
    if (!c) chunks.set(key, (c = empty()));
    return c;
  };
  for (const kind of ['lamps', 'trees', 'parked', 'bikes', 'racks', 'shops', 'tramStops'] as const) {
    for (const o of q[kind]) (at(o)[kind] as unknown[]).push(o);
  }
  const first = q.bikes[0];
  const spawnBike = first ? { key: chunkKey(first.x, first.z), index: at(first).bikes.indexOf(first) } : null;
  return { chunks, spawnBike };
}

/** A bike's or rack's ground: the first static surface below 1.5 m above the terrain, else the terrain (as the server does). */
const onSurface = (g: Ground, x: number, z: number): number => {
  const h = g.height(x, z);
  return g.surface(x, z, h + 1.5) ?? h;
};

/**
 * The final poses of one chunk's objects, quantised: every y (and a parked car's rotation) computed from the already
 * quantised x, z and heading. Lamps, trees and tram stops stand on the terrain, parked cars rest as parkedPose puts them,
 * bikes and racks stand on the first static surface below (see ParkedBikes, BikeRacks). Shops are unchanged.
 */
export function poseObjects(o: UnposedObjects, g: Ground): TileObjects {
  return quantizeTileObjects({
    lamps: o.lamps.map((l) => ({ ...l, y: g.height(l.x, l.z) })),
    trees: o.trees.map((t) => ({ ...t, y: g.height(t.x, t.z) })),
    parked: o.parked.map((c) => {
      const p = g.parked(c.x, c.z, c.heading);
      return { ...c, y: p.y, qx: p.qx, qy: p.qy, qz: p.qz, qw: p.qw };
    }),
    racks: o.racks.map((r) => ({ ...r, y: onSurface(g, r.x, r.z) })),
    bikes: o.bikes.map((b) => ({ ...b, y: onSurface(g, b.x, b.z) })),
    shops: o.shops,
    tramStops: o.tramStops.map((s) => ({ ...s, y: g.height(s.x, s.z) })),
  });
}
