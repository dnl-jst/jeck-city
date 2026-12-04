import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeTerrainFile, type TerrainFile } from '../terrain/file.js';
import { buildBase, canonical, dependencyHash, Hasher } from './chunkinputs.js';

describe('canonical', () => {
  it('sorts keys, leaves out undefined members and spells out what JSON would lose', () => {
    expect(canonical({ b: 1, a: [2, 'x', true, null], c: undefined })).toBe('{"a":[2,"x",true,null],"b":1}');
    expect(canonical({ a: 1, b: 2 })).toBe(canonical({ b: 2, a: 1 }));
    expect(canonical(-0)).not.toBe(canonical(0));
    expect(canonical([NaN, Infinity, -Infinity])).toBe('["NaN","Infinity","-Infinity"]');
    expect(canonical(0.1 + 0.2)).toBe('0.30000000000000004');
    expect(() => canonical({ a: new Float32Array(1) })).toThrow(/typed arrays/);
  });
});

describe('Hasher', () => {
  it('parts are length-prefixed and typed arrays carry their kind', () => {
    expect(new Hasher().str('ab').str('c').digest()).not.toBe(new Hasher().str('a').str('bc').digest());
    expect(new Hasher().arr(new Float32Array([1])).digest()).not.toBe(new Hasher().arr(new Uint32Array(new Float32Array([1]).buffer)).digest());
    expect(new Hasher().num(-0).digest()).not.toBe(new Hasher().num(0).digest());
    expect(new Hasher().arr(new Uint8Array([1, 2]).subarray(1)).digest()).toBe(new Hasher().arr(new Uint8Array([2])).digest());
  });
});

describe('dependencyHash', () => {
  const lock = (root: string, rapier: string) => JSON.stringify({
    name: 'nippes-nights', version: root, lockfileVersion: 3,
    packages: { '': { name: 'nippes-nights', version: root }, 'node_modules/@dimforge/rapier3d-compat': { version: rapier, resolved: `https://r/${rapier}.tgz`, integrity: `sha512-${rapier}` } },
  });
  it('ignores the root package’s version (a release), not a dependency’s', async () => {
    expect(await dependencyHash(lock('0.3.0', '0.19.3'))).toBe(await dependencyHash(lock('0.4.0', '0.19.3')));
    expect(await dependencyHash(lock('0.3.0', '0.19.3'))).not.toBe(await dependencyHash(lock('0.3.0', '0.19.4')));
  });
});

describe('buildBase', () => {
  it('depends on the code hash', async () => {
    expect(await buildBase({ code: 'a' })).toBe(await buildBase({ code: 'a' }));
    expect(await buildBase({ code: 'a' })).not.toBe(await buildBase({ code: 'b' }));
  });
});

describe('TerrainFile.regionHash', () => {
  let dir: string;
  let a: TerrainFile, b: TerrainFile, c: TerrainFile;
  const header = { x0: -50, z0: 20, cols: 101, rows: 81, datum: 40 };
  const h = (x: number, z: number) => 30 + Math.sin(x / 7) + z / 50;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'nn-region-'));
    a = writeTerrainFile(join(dir, 'a.bin'), header, (r, out) => { for (let k = 0; k < header.cols; k++) out[k] = h(header.x0 + k, header.z0 + r); });
    // one cell changed: column 60, row 40 (x = 10, z = 60)
    b = writeTerrainFile(join(dir, 'b.bin'), header, (r, out) => { for (let k = 0; k < header.cols; k++) out[k] = h(header.x0 + k, header.z0 + r) + (k === 60 && r === 40 ? 0.5 : 0); });
    // the same heights on a grid one cell larger to the east
    c = writeTerrainFile(join(dir, 'c.bin'), { ...header, cols: 102 }, (r, out) => { for (let k = 0; k < 102; k++) out[k] = h(header.x0 + k, header.z0 + r); });
  });
  afterAll(() => {
    for (const t of [a, b, c]) t?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('changes with a cell a query in the rect (or within the margin) can read, not with one beyond it', () => {
    // a query at x ≤ 8.5, z ≤ 58.5 reads cells up to x = 9, z = 59; one cell of margin reaches x = 10, z = 60
    const near = { minX: 0, minZ: 50, maxX: 8.5, maxZ: 58.5 };
    expect(a.regionHash(near, 0)).toBe(b.regionHash(near, 0));
    expect(a.regionHash(near, 1)).not.toBe(b.regionHash(near, 1));
    expect(a.regionHash({ ...near, maxX: 10, maxZ: 60 }, 0)).not.toBe(b.regionHash({ ...near, maxX: 10, maxZ: 60 }, 0));
    const far = { minX: -40, minZ: 25, maxX: 0, maxZ: 50 };
    expect(a.regionHash(far, 1)).toBe(b.regionHash(far, 1));
  });

  it('includes the grid’s frame: the same cells of a grid of another size hash differently', () => {
    const r = { minX: -40, minZ: 25, maxX: 0, maxZ: 50 };
    expect(a.regionHash(r, 1)).not.toBe(c.regionHash(r, 1));
  });

  it('a rect outside the grid reads its edge: the edge cells are in the hash', () => {
    const outside = { minX: 100, minZ: 59, maxX: 120, maxZ: 61 }; // east of the grid (x ≤ 50)
    const edge = writeTerrainFile(join(dir, 'e.bin'), header, (r, out) => { for (let k = 0; k < header.cols; k++) out[k] = h(header.x0 + k, header.z0 + r) + (k === 100 && r === 40 ? 1 : 0); });
    try {
      expect(a.regionHash(outside, 0)).not.toBe(edge.regionHash(outside, 0));
    } finally {
      edge.close();
    }
  });
});
