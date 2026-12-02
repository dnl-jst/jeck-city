import { CAR_TYPES, ChunkDirectory, type TileSource, type WorldManifestV3 } from '@nn/shared';
import type { VehicleSpot } from './bot';

/** A parked car or bike with its id (the chunk directory's numbering, as the server's). */
export type IdSpot = VehicleSpot & { id: number };

/**
 * The parked cars and bikes within `radius` of `centre` (default the manifest's spawn), at their tile poses, in id
 * order: read from the tiles of the chunks there (the load test plans its bots from them, as the server places them).
 */
export async function vehiclesNear(m: WorldManifestV3, source: TileSource, radius: number, centre: { x: number; z: number } = m.spawn): Promise<{ cars: IdSpot[]; bikes: IdSpot[] }> {
  const dir = new ChunkDirectory(m.chunks), { x: sx, z: sz } = centre;
  const inside = (v: { x: number; z: number }) => Math.hypot(v.x - sx, v.z - sz) <= radius;
  const cars: IdSpot[] = [], bikes: IdSpot[] = [];
  for (const e of dir.near(sx, sz, radius)) {
    const o = (await source.load(e.key)).objects;
    const car = dir.firstId('car', e.key), bike = dir.firstId('bike', e.key);
    o.parked.forEach((c, i) => { if (inside(c)) cars.push({ id: car + i, x: c.x, z: c.z, heading: c.heading }); });
    o.bikes.forEach((b, i) => { if (inside(b)) bikes.push({ id: bike + i, x: b.x, z: b.z, heading: b.heading }); });
  }
  const byId = (a: IdSpot, b: IdSpot) => a.id - b.id;
  return { cars: cars.sort(byId), bikes: bikes.sort(byId) };
}

/** The parked helicopters of the whole world, in id order (read from every tile that holds cars; there are few). */
export async function helicopters(m: WorldManifestV3, source: TileSource): Promise<IdSpot[]> {
  const dir = new ChunkDirectory(m.chunks), heli = CAR_TYPES.indexOf('heli');
  const out: IdSpot[] = [];
  for (const e of m.chunks) {
    if (e.cars === 0) continue;
    const car = dir.firstId('car', e.key);
    (await source.load(e.key)).objects.parked.forEach((c, i) => { if (c.type === heli) out.push({ id: car + i, x: c.x, z: c.z, heading: c.heading }); });
  }
  return out.sort((a, b) => a.id - b.id);
}
