import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';

// The client runs on sim tiles: no source file downloads the whole-world physics files or asks the whole terrain grid
// (heights come from the loaded tiles' TerrainFields, see groundOf in sim-tiles.ts). manifest.json (version 2) and
// map.json are still read by the views until Tasks 9 and 10.
const dir = new URL('.', import.meta.url).pathname;
function sources(d: string): string[] {
  return readdirSync(d, { withFileTypes: true }).flatMap((e) => {
    const p = join(d, e.name);
    if (e.isDirectory()) return e.name === 'build' ? [] : sources(p);
    return /\.ts$/.test(e.name) && !/\.test(-util)?\.ts$/.test(e.name) ? [p] : [];
  });
}

test('no client source fetches collision.bin, terrain.bin or transit-collision.bin, or calls heightAt on a whole grid', () => {
  const hits: string[] = [];
  for (const f of sources(dir)) {
    const s = readFileSync(f, 'utf8');
    for (const bad of ["'collision.bin'", "'terrain.bin'", "'transit-collision.bin'", 'decodeTerrain', 'decodeCollision', 'withTransitCollision']) {
      if (s.includes(bad)) hits.push(`${f.slice(dir.length)}: ${bad}`);
    }
    // (the free function on a whole grid; TerrainFields.heightAt is fine)
    if (/(^|[^.\w])heightAt\(/m.test(s)) hits.push(`${f.slice(dir.length)}: heightAt(`);
  }
  expect(hits).toEqual([]);
});
