/// <reference types="node" />
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

// Stage 2 of the tiled world removed the whole-world format: collision.bin, terrain.bin, transit-collision.bin and
// map.json are no longer written or read, the version 3 manifest is manifest.json (it was manifest3.json beside a
// version 2 manifest.json), and the types and functions of that format are gone (WorldAssets, the version 2 parser,
// the single-heightfield physics world, CityTiles, the whole-world fixtures, --transit-only). This scans the
// repository's code (comments left out: they may tell the history) for anything that still names them.

const ROOT = join(import.meta.dirname, '../../..');
const SELF = 'packages/shared/src/no-old-format.test.ts';

/** The old world files, by exact name (map_*.json, the sim tiles and the objects files are the new format). */
const FILES = /(?<![\w.-])(?:transit-collision\.bin|collision\.bin|terrain\.bin|map\.json|manifest3\.json)(?![\w.])|--transit-only\b/g;
/** Names of the removed types, functions and fixtures. */
const NAMES = /\b(?:WorldAssets|loadWorldAssets|withTransitCollision|parseAnyManifest|parseManifest|WorldManifest|CityTiles|fixtureAssets|realAssets|tilesFromAssets|haveRealAssets|TILE_MANIFEST_FILE|transitOnly|CITY_NEED|CITY_WANT|CITY_DROP)\b/g;

/** (file, rule) pairs that may match, each with its reason. */
const EXCEPTIONS: { file: string; rule: 'files' | 'names'; reason: string }[] = [
  { file: 'packages/pipeline/src/worldindex.ts', rule: 'files', reason: 'OLD_FORMAT_FILES and FULL_RUN_FILES: a full run deletes these files from an output folder written by an older pipeline' },
];

const isTest = (f: string) => /\.test(-util)?\.ts$/.test(f) || /\.dense\.test-util\.ts$/.test(f);

/** Files under `dir` (relative to the repository) whose name passes `keep`, skipping node_modules and dist. */
function walk(dir: string, keep: (name: string) => boolean): string[] {
  const abs = join(ROOT, dir);
  if (!existsSync(abs)) return [];
  const out: string[] = [];
  const go = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === 'dist') continue;
      const p = join(d, e.name);
      if (e.isDirectory()) go(p);
      else if (keep(e.name)) out.push(relative(ROOT, p).split('\\').join('/'));
    }
  };
  go(abs);
  return out;
}

/** TypeScript and the check scripts under packages/, apps/ and scripts/; plus the Dockerfile, the CI workflows and package.json. */
function files(): string[] {
  const code = (n: string) => /\.(ts|mjs)$/.test(n);
  const dirs = ['packages', 'apps', 'scripts'].flatMap((d) => walk(d, code)).filter((f) => !f.startsWith('apps/client/public/'));
  return [...dirs, 'apps/server/Dockerfile', 'package.json', ...walk('.github/workflows', (n) => /\.ya?ml$/.test(n))].filter((f) => f !== SELF).sort();
}

/**
 * The text without comments: for TypeScript and JavaScript block and line comments (string and template literals kept,
 * a backslash escapes the next character), for the Dockerfile and YAML lines from a `#` on. package.json as it is.
 */
export function code(file: string, src: string): string {
  if (file.endsWith('package.json')) return src;
  if (!/\.(ts|mjs)$/.test(file)) return src.split('\n').map((l) => l.replace(/(^|\s)#.*$/, '$1')).join('\n');
  let out = '', i = 0;
  while (i < src.length) {
    const ch = src[i]!, next = src[i + 1];
    if (ch === '\\') {
      out += src.slice(i, i + 2);
      i += 2;
    } else if (ch === "'" || ch === '"' || ch === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== ch && !(ch !== '`' && src[j] === '\n')) j += src[j] === '\\' ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else if (ch === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 2;
      out += ' ';
    } else if (ch === '/' && next === '/') {
      const end = src.indexOf('\n', i);
      i = end < 0 ? src.length : end;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

/** What `file` still names: old file names (production code only: tests may assert they are gone) and removed names. */
function hits(file: string, src: string): { rule: 'files' | 'names'; text: string }[] {
  const c = code(file, src), out: { rule: 'files' | 'names'; text: string }[] = [];
  if (!isTest(file)) for (const m of c.matchAll(FILES)) out.push({ rule: 'files', text: m[0] });
  if (/\.(ts|mjs)$/.test(file)) for (const m of c.matchAll(NAMES)) out.push({ rule: 'names', text: m[0] });
  return out;
}

describe('the format before the tiles is gone', () => {
  it('the scan finds the old names in code, not in comments, not the new files', () => {
    const rules = (f: string, s: string) => hits(f, s).map((h) => `${h.rule}:${h.text}`);
    expect(rules('a.ts', "read('collision.bin'); read(`terrain.bin`); x = 'transit-collision.bin' + \"map.json\";")).toEqual(
      ['files:collision.bin', 'files:terrain.bin', 'files:transit-collision.bin', 'files:map.json']);
    expect(rules('a.ts', "const m = 'manifest3.json'; parseManifest(x); let a: WorldAssets; f(TILE_MANIFEST_FILE);")).toEqual(
      ['files:manifest3.json', 'names:parseManifest', 'names:WorldAssets', 'names:TILE_MANIFEST_FILE']);
    expect(rules('a.ts', "// was collision.bin and WorldManifest\n/* terrain.bin, CityTiles */ const x = 1;")).toEqual([]);
    expect(rules('a.ts', "parseManifestV3(j); let m: WorldManifestV3; read('map_0_0.json'); read('map_overview.json'); read('manifest.json'); read('obj_0_0.bin');")).toEqual([]);
    expect(rules('a.test.ts', "expect(fetched).not.toContain('collision.bin'); fixtureAssets();")).toEqual(['names:fixtureAssets']);
    expect(rules('Dockerfile', '# no terrain.bin any more\nRUN test -f "$w/manifest3.json"')).toEqual(['files:manifest3.json']);
    expect(rules('package.json', '"transit": "node main.ts --transit-only"')).toEqual(['files:--transit-only']);
  });

  it('no source file names a removed world file, type or function', () => {
    const list = files();
    expect(list.length).toBeGreaterThan(300);
    const found: string[] = [];
    for (const f of list) {
      for (const h of hits(f, readFileSync(join(ROOT, f), 'utf8'))) {
        if (!EXCEPTIONS.some((e) => e.file === f && e.rule === h.rule)) found.push(`${f}: ${h.rule}: ${h.text}`);
      }
    }
    expect(found).toEqual([]);
  });

  it('every exception names a reason', () => {
    for (const e of EXCEPTIONS) expect(e.reason.length, e.file).toBeGreaterThan(20);
  });
});
