import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { CAR_TYPES, MANIFEST_FILE, parseManifestV3, type WorldManifestV3 } from '@nn/shared';
import type { PlannedObjects } from './tiles/objects.js';
import { prepareProp } from './models.js';
import { writeWorldIndex } from './worldindex.js';
import { folderOutput, type WorldOutput } from './build/notes.js';

/** Car models, built by their build.py (data/models/cars/README.md). */
export const CAR_MODELS = 'data/models/cars';

/**
 * The helicopter: on the meadow in the middle of the Nippeser Tälchen (level ground, clear of trees and lamps).
 * It is a parked "car" of type heli, the last one, so every other car keeps its index.
 */
export const HELI_SPOT = { x: -199, z: -702, heading: 0.6, color: 0xe69e0d, type: CAR_TYPES.indexOf('heli') };

/** `parked` with the helicopter at its end (once). */
export function withHeli(parked: PlannedObjects['parked']): PlannedObjects['parked'] {
  return parked.some((c) => c.type === HELI_SPOT.type) ? parked : [...parked, HELI_SPOT];
}

/** Re-encodes <type>.glb and its distance version <type>_lod.glb (meshopt) into `world`; returns the manifest entries. */
export async function shipCarModels(world: WorldOutput, srcDir = CAR_MODELS): Promise<WorldManifestV3['carModels']> {
  const out: WorldManifestV3['carModels'] = [];
  for (const type of CAR_TYPES) {
    let bytes = 0;
    for (const suffix of ['', '_lod']) {
      const glb = await prepareProp(await readFile(join(srcDir, type, `${type}${suffix}.glb`)));
      await world.write(`car_${type}${suffix}.glb`, glb);
      bytes += glb.byteLength;
    }
    out.push({ type, file: `car_${type}.glb`, lod: `car_${type}_lod.glb`, bytes });
  }
  return out;
}

/**
 * `npm run ship-cars [-- worldDir]`: ships only the car models into an existing world (default
 * apps/client/public/world) and updates its manifest's car models, without rerunning the whole pipeline, then
 * refreshes index.json. (The parked cars, the helicopter among them, are in the sim tiles: a full run places them.)
 */
if (import.meta.url === `file://${resolve(process.argv[1] ?? '')}`) {
  const dir = process.argv[2] ?? 'apps/client/public/world';
  const path = join(dir, MANIFEST_FILE);
  const manifest = parseManifestV3(JSON.parse(await readFile(path, 'utf8')));
  manifest.carModels = await shipCarModels(folderOutput(dir));
  await writeFile(path, JSON.stringify(manifest));
  await writeWorldIndex(dir); // (last write: the content hashes changed)
  console.log(`car models: ${manifest.carModels.map((c) => `${c.type} ${(c.bytes / 1024).toFixed(0)} KB`).join(', ')}`);
}
