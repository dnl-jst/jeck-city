import { createHash, type Hash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { endianness } from 'node:os';
import { OBJ_TILE_VERSION, SIM_TILE_VERSION } from '@nn/shared';
import { CODE_ROOTS, codeHash } from '../codehash.js';

/**
 * The hashes a chunk's files are noted under (see notes.ts): everything an output file's bytes can depend on goes into
 * its kind's hash, so equal hashes mean equal files. Per kind (built in chunks.ts and tiles/simtiles.ts):
 * - `glb <key>`: the chunk's buildings (the building cache key of their LoD2 tile and their slot in it: the cache file
 *   is a function of that key), the flat street triangles it drapes, the meshes it takes as they are (water, bridge
 *   bodies, decks), the terrain cells under all of them and under its ground, the stairwell openings punched into it,
 *   the area and whether the chunk is certain to exist / has ground;
 * - `tile <key>` (the sim tile and the objects file): the chunk's planned objects, its prepared collision pieces, the
 *   terrain cells of its tile window, and – if it has bikes or racks, which stand on the static surface below them –
 *   the same of its eight neighbours (their pieces, terrain, and whether they are in the directory).
 * Both start from `buildBase`: the pipeline's code, the dependencies' versions, Node, and the file format versions.
 */
export class Hasher {
  private h: Hash = createHash('sha256');

  /** A string, length-prefixed (no two sequences of parts hash alike by shifting a boundary). */
  str(s: string): this {
    const b = Buffer.from(s, 'utf8');
    this.h.update(`s${b.byteLength}:`).update(b);
    return this;
  }

  /** Numbers as float64 bits (-0 and 0 differ, as they can in the files). */
  num(...v: number[]): this {
    this.h.update(`n${v.length}:`).update(new Uint8Array(Float64Array.from(v).buffer));
    return this;
  }

  /** A typed array's bytes, with its kind and length. */
  arr(a: Float32Array | Float64Array | Uint32Array | Uint16Array | Uint8Array | Int32Array | undefined): this {
    if (!a) return this.str('none');
    this.h.update(`a${a.constructor.name}${a.length}:`).update(new Uint8Array(a.buffer, a.byteOffset, a.byteLength));
    return this;
  }

  /** A plain value (objects, arrays, numbers, strings, booleans) in canonical form (see canonical). */
  json(v: unknown): this {
    return this.str(canonical(v));
  }

  digest(): string {
    return this.h.digest('hex').slice(0, 32);
  }
}

/**
 * A canonical serialisation of plain data: object keys sorted, undefined members left out (as JSON), numbers exact
 * (shortest round-trip form; -0, NaN and ±Infinity spelt out, which JSON would turn into 0 or null).
 */
export function canonical(v: unknown): string {
  if (v === null) return 'null';
  switch (typeof v) {
    case 'number':
      return Object.is(v, -0) ? '-0' : Number.isFinite(v) ? String(v) : `"${String(v)}"`;
    case 'string':
      return JSON.stringify(v);
    case 'boolean':
      return v ? 'true' : 'false';
    case 'undefined':
      return 'undefined';
    case 'object': {
      if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
      if (ArrayBuffer.isView(v)) throw new Error('canonical: typed arrays go through Hasher.arr');
      const o = v as Record<string, unknown>;
      return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
    }
    default:
      throw new Error(`canonical: cannot serialise a ${typeof v}`);
  }
}

const PACKAGE_LOCK = new URL('../../../../package-lock.json', import.meta.url);

/**
 * The installed dependencies as the lock pins them (every package's version, source and integrity; the root package's
 * own entry left out: a release bumps its version and changes no output). Encoders (meshoptimizer, glTF Transform) and
 * Rapier are among them. `lockText`: the lock's text (default: the repository's package-lock.json).
 */
export async function dependencyHash(lockText?: string): Promise<string> {
  const lock = JSON.parse(lockText ?? (await readFile(PACKAGE_LOCK, 'utf8'))) as { packages?: Record<string, Record<string, unknown>> };
  const packages: Record<string, unknown> = {};
  for (const [path, p] of Object.entries(lock.packages ?? {})) {
    if (path === '') continue;
    packages[path] = { version: p.version, resolved: p.resolved, integrity: p.integrity, link: p.link };
  }
  return new Hasher().json(packages).digest();
}

/**
 * The part every chunk's input hash starts with: the pipeline's code (codeHash over its sources and @nn/shared's: any
 * change there rebuilds everything), the dependencies, Node and the byte order, and the format versions of the files.
 * `code` replaces the code hash (tests).
 */
export async function buildBase(o?: { code?: string }): Promise<string> {
  return new Hasher()
    .str(`notes 1 node ${process.version} ${endianness()}`)
    .str(o?.code ?? (await codeHash(CODE_ROOTS)))
    .str(await dependencyHash())
    .num(SIM_TILE_VERSION, OBJ_TILE_VERSION)
    .digest();
}
