import { expect, test } from 'vitest';
import { ChunkDirectory } from '@nn/shared';
import { inTileOrder } from './manifest-bridge';
import { stripAssets, tileFiles } from './tile-world.test-util';

test('the version 2 lists in tile id order: index = the sim\'s id', () => {
  const a = stripAssets();
  // a third lamp in chunk 0_0, after the one at x = 1400 in the manifest: its id comes before that one's
  a.manifest.lamps.push([80, 30]);
  const { manifest, ids } = tileFiles(a), dir = new ChunkDirectory(manifest.chunks);
  const m = inTileOrder(a.manifest, dir);
  a.manifest.lamps.forEach((l, i) => expect(m.lamps[ids.lamp(i)]).toEqual(l));
  a.manifest.parked.forEach((c, i) => expect(m.parked[ids.car(i)]).toEqual(c));
  a.manifest.bikes.forEach((b, i) => expect(m.bikes[ids.bike(i)]).toEqual(b));
  expect(m.lamps.map(([x]) => x)).toEqual([60, 80, 1400]);
  // another world's manifest
  expect(() => inTileOrder({ ...a.manifest, lamps: [[60, 30]] }, dir)).toThrow(/1 lamps, the tiles 3/);
  expect(() => inTileOrder({ ...a.manifest, lamps: [[60, 30], [61, 30], [62, 30]] }, dir)).toThrow(/more lamps in chunk 0_0/);
});
