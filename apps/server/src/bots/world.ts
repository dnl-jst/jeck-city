import { ChunkDirectory, type TileSource, type WorldManifestV3 } from '@nn/shared';
import type { VehicleSpot } from './bot';

/** A parked car or bike with its id (the chunk directory's numbering, as the server's). */
export type IdSpot = VehicleSpot & { id: number };

/**
 * The parked cars and bikes within `radius` of the manifest's spawn, at their tile poses, in id order: read from the
 * tiles of the chunks there (the load test plans its bots from them, as the server places them).
 */
export async function vehiclesNear(m: WorldManifestV3, source: TileSource, radius: number): Promise<{ cars: IdSpot[]; bikes: IdSpot[] }> {
  const dir = new ChunkDirectory(m.chunks), { x: sx, z: sz } = m.spawn;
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
