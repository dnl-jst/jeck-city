import type { BuildingRecord } from './buildingstore.js';
import { footprintContains } from './footprint.js';
import type { Pt } from './osm.js';

/**
 * What the transit builder asks about the city above the tunnels (where a stair may come up): the pipeline answers
 * from its buildings and street meshes.
 */
export type CityEnv = {
  /** Whether (x, z) lies inside a building. */
  built(p: Pt): boolean;
  /** Whether (x, z) is pavement (sidewalk or square). */
  pavement(p: Pt): boolean;
  /** Whether (x, z) lies on a carriageway. */
  roadway(p: Pt): boolean;
};

/** "Inside a building" with a grid over the footprints' boxes (the plain test walks every building). */
export function footprintTest(buildings: readonly BuildingRecord[], cell = 16): (p: Pt) => boolean {
  const grid = new Map<string, BuildingRecord[]>();
  for (const b of buildings) {
    const fp = b.footprint;
    if (!Number.isFinite(fp.minX)) continue;
    for (let gx = Math.floor(fp.minX / cell); gx <= Math.floor(fp.maxX / cell); gx++) {
      for (let gz = Math.floor(fp.minZ / cell); gz <= Math.floor(fp.maxZ / cell); gz++) {
        const key = `${gx}_${gz}`;
        let l = grid.get(key);
        if (!l) grid.set(key, (l = []));
        l.push(b);
      }
    }
  }
  return (p) => (grid.get(`${Math.floor(p.x / cell)}_${Math.floor(p.z / cell)}`) ?? []).some((b) => footprintContains(b, p.x, p.z));
}
