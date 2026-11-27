import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';

// The client runs on sim tiles: no source file decodes whole-world physics or asks the whole terrain grid (heights come
// from the loaded tiles' TerrainFields, see groundOf in sim-tiles.ts); the manifest is named by MANIFEST_FILE only. The
// files of the format before the tiles are guarded for the whole repository by packages/shared/src/no-old-format.test.ts.
const dir = new URL('.', import.meta.url).pathname;
function sources(d: string): string[] {
  return readdirSync(d, { withFileTypes: true }).flatMap((e) => {
    const p = join(d, e.name);
    if (e.isDirectory()) return e.name === 'build' ? [] : sources(p);
    return /\.ts$/.test(e.name) && !/\.test(-util)?\.ts$/.test(e.name) ? [p] : [];
  });
}

test('no client source decodes whole-world physics, names the manifest by a literal, or calls heightAt on a whole grid', () => {
  const hits: string[] = [];
  for (const f of sources(dir)) {
    const s = readFileSync(f, 'utf8');
    for (const bad of ['decodeTerrain', 'decodeCollision', "'manifest.json'"]) {
      if (s.includes(bad)) hits.push(`${f.slice(dir.length)}: ${bad}`);
    }
    // (the free function on a whole grid; TerrainFields.heightAt is fine)
    if (/(^|[^.\w])heightAt\(/m.test(s)) hits.push(`${f.slice(dir.length)}: heightAt(`);
  }
  expect(hits).toEqual([]);
});
