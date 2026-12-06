import { afterEach, describe, expect, it, test, vi } from 'vitest';
import { BufferAttribute, BufferGeometry, Group, Mesh, MeshStandardMaterial, Scene, Texture } from 'three';
import { ChunkDirectory, type ChunkEntry, type WorldIndex, type WorldManifestV3 } from '@nn/shared';
import { FetchError } from './errors';
import {
  chunksToLoad, chunksToUnload, concurrentLoads, disposeGltf, FAST_CONCURRENT, fetchOk, LEAD_MAX, loadCentre, markSigned, MAX_CONCURRENT,
  nextRetryAt, trackVelocity, WorldLoader,
} from './loader';
import { WorldFiles } from './world-files';

const entry = (ix: number, iz: number): ChunkEntry => ({
  key: `${ix}_${iz}`, ix, iz, glb: { file: `chunk_${ix}_${iz}.glb`, bytes: 1 }, sim: { file: `sim_${ix}_${iz}.bin`, bytes: 1 }, obj: null, cars: 0, bikes: 0, lamps: 0,
});
/** Version 3 manifest with a grid of chunks ix, iz ∈ [-5, 4] (min corners -1000 … 800). */
function gridManifest(): WorldManifestV3 {
  const chunks: ChunkEntry[] = [];
  for (let ix = -5; ix < 5; ix++) for (let iz = -5; iz < 5; iz++) chunks.push(entry(ix, iz));
  return {
    version: 3, origin: { e: 0, n: 0 }, chunkSize: 200, chunks, spawn: { x: 0, y: 0, z: 0, heading: 0 }, spawnBike: null, boundary: [],
    models: [], bikeModels: [], rackModels: [], carModels: [], characterModels: [], datum: 0, farGroundY: -0.5,
    mapTiles: { size: 1000, tiles: [], overview: { file: 'map_overview.json', bytes: 1 } }, attribution: '',
  };
}
const gridDir = (): ChunkDirectory => new ChunkDirectory(gridManifest().chunks);
/** World files of gridManifest() without a bucket (loaded from /world/). */
function gridFiles(): WorldFiles {
  const files: WorldIndex['files'] = { 'manifest.json': { hash: '0'.repeat(32), bytes: 1 } };
  for (const c of gridManifest().chunks) files[c.glb!.file] = { hash: '1'.repeat(32), bytes: 1 };
  return new WorldFiles({ version: 1, files }, null);
}
const centreDist = (key: string, px: number, pz: number): number => {
  const [ix, iz] = key.split('_').map(Number) as [number, number];
  return Math.hypot(ix * 200 + 100 - px, iz * 200 + 100 - pz);
};

describe('chunksToLoad', () => {
  it('returns every chunk whose centre is within 600 m of (0,0), nearest first', () => {
    const m = gridManifest();
    const keys = chunksToLoad(gridDir(), { x: 0, z: 0 }, new Set());
    const expected = m.chunks.filter((c) => Math.hypot(c.ix * 200 + 100, c.iz * 200 + 100) <= 600).map((c) => c.key);
    expect(new Set(keys)).toEqual(new Set(expected));
    expect(keys).toHaveLength(expected.length);
    expect(keys).toContain('2_-1'); // centre (500, -100): 509.9 m
    expect(keys).not.toContain('2_2'); // centre (500, 500): 707 m
    const d = keys.map((k) => centreDist(k, 0, 0));
    expect(d).toEqual([...d].sort((a, b) => a - b));
    expect(keys.slice(0, 4).sort()).toEqual(['-1_-1', '-1_0', '0_-1', '0_0']);
  });

  it('skips chunks that are already loaded', () => {
    const keys = chunksToLoad(gridDir(), { x: 0, z: 0 }, new Set(['0_0', '1_1']));
    expect(keys).not.toContain('0_0');
    expect(keys).not.toContain('1_1');
    expect(keys).toContain('-1_-1');
  });
});

describe('chunksToUnload', () => {
  it('returns loaded chunks whose centre is more than 800 m away, keeps the rest', () => {
    // '4_0' centre (900, 100) is 905 m away, '3_0' centre (700, 100) 707 m (hysteresis band).
    expect(chunksToUnload({ x: 0, z: 0 }, new Set(['0_0', '3_0', '4_0']))).toEqual(['4_0']);
  });
});

describe('chunk planning over a large directory', () => {
  /** 1000 chunks (40 × 25); a stub that counts the entries a lookup hands out and refuses a scan of all of them. */
  function counting(): { dir: { near: ChunkDirectory['near'] }; visited: () => number } {
    const chunks: ChunkEntry[] = [];
    for (let iz = 0; iz < 25; iz++) for (let ix = 0; ix < 40; ix++) chunks.push(entry(ix, iz));
    const real = new ChunkDirectory(chunks);
    let visited = 0;
    return {
      dir: { near: (x, z, r) => { const out = real.near(x, z, r); visited += out.length; return out; } },
      visited: () => visited,
    };
  }

  it('looks only at the chunks around the camera, never at all 1000', () => {
    const { dir, visited } = counting();
    const keys = chunksToLoad(dir, { x: 4100, z: 2500 }, new Set(), 600);
    // the squares within 600 m of a point: at most a 7 × 7 block of the 1000
    expect(visited()).toBeLessThanOrEqual(49);
    expect(keys.length).toBeGreaterThan(20);
    expect(keys.length).toBeLessThanOrEqual(visited());
  });

  it('a whole update of the loader looks only at the neighbourhood (and the loaded chunks)', async () => {
    const { dir, visited } = counting();
    vi.stubGlobal('fetch', () => new Promise(() => {}));
    const loader = new WorldLoader(new Scene(), gridFiles());
    const m = { ...gridManifest(), chunks: [] as ChunkEntry[] };
    for (let iz = 0; iz < 25; iz++) for (let ix = 0; ix < 40; ix++) m.chunks.push(entry(ix, iz));
    await loader.init(() => {}, { x: -5000, z: -5000 }, undefined, Promise.resolve(m));
    // (the loader's own directory: swapped for the counting one)
    (loader as unknown as { dir: unknown }).dir = dir;
    for (let i = 0; i < 10; i++) loader.update({ x: 4100 + i, z: 2500 }, 1000 + i * 16);
    expect(visited()).toBeLessThanOrEqual(10 * 49);
    vi.unstubAllGlobals();
  });
});

describe('loading ahead', () => {
  it('centres the loading on where the camera will be in a few seconds, at most LEAD_MAX ahead', () => {
    expect(loadCentre({ x: 10, z: 20 }, { x: 0, z: 0 })).toEqual({ x: 10, z: 20 });
    const heli = loadCentre({ x: 0, z: 0 }, { x: 38, z: 0 }); // the helicopter's top speed
    expect(heli.x).toBeGreaterThanOrEqual(100);
    expect(heli.x).toBeLessThanOrEqual(LEAD_MAX);
    expect(heli.z).toBe(0);
    const absurd = loadCentre({ x: 0, z: 0 }, { x: 300, z: -400 });
    expect(Math.hypot(absurd.x, absurd.z)).toBeCloseTo(LEAD_MAX, 6);
    expect(absurd.x / absurd.z).toBeCloseTo(-0.75, 6); // the direction is kept
  });

  it('follows the camera speed smoothly and forgets it after a jump or a pause', () => {
    let v = { x: 0, z: 0 };
    let p = { x: 0, z: 0 };
    for (let i = 0; i < 300; i++) { // 5 s at 60 fps, 30 m/s east
      const next = { x: p.x + 0.5, z: 0 };
      v = trackVelocity(v, p, next, 1 / 60);
      p = next;
    }
    expect(v.x).toBeCloseTo(30, 0);
    expect(v.z).toBe(0);
    const one = trackVelocity({ x: 0, z: 0 }, { x: 0, z: 0 }, { x: 0.5, z: 0 }, 1 / 60);
    expect(one.x).toBeGreaterThan(0);
    expect(one.x).toBeLessThan(5); // one frame does not set the speed
    expect(trackVelocity(v, p, { x: p.x + 500, z: 0 }, 1 / 60)).toEqual({ x: 0, z: 0 }); // teleport (respawn)
    expect(trackVelocity(v, p, { x: p.x + 60, z: 0 }, 2)).toEqual({ x: 0, z: 0 }); // the tab was in the background
    expect(trackVelocity({ x: 0, z: 0 }, p, { x: p.x + 2.5, z: 0 }, 1 / 60).x).toBeGreaterThan(0); // the free-fly camera at 150 m/s is no jump
    expect(trackVelocity(v, p, p, 0)).toEqual(v); // same instant: unchanged
    expect(trackVelocity(v, p, p, Number.NaN)).toEqual({ x: 0, z: 0 }); // the first update has no previous time
  });

  it('downloads more chunks at once when moving fast', () => {
    expect(concurrentLoads(0)).toBe(MAX_CONCURRENT);
    expect(concurrentLoads(5)).toBe(MAX_CONCURRENT); // walking, cycling slowly
    expect(concurrentLoads(38)).toBe(FAST_CONCURRENT);
    expect(FAST_CONCURRENT).toBeGreaterThan(MAX_CONCURRENT);
  });
});

describe('WorldLoader', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** Spawn far from the origin; chunk downloads never finish. */
  function stubFetch(manifestStatus = 200): string[] {
    const urls: string[] = [];
    const m = gridManifest();
    m.spawn = { x: 700, y: 0, z: 700, heading: 0 };
    vi.stubGlobal('fetch', (url: string) => {
      urls.push(url);
      if (url.endsWith('manifest.json')) return Promise.resolve({ ok: manifestStatus === 200, status: manifestStatus, json: () => Promise.resolve(m) });
      return new Promise(() => {});
    });
    return urls;
  }

  it('starts at the spawn and ignores update() until init has finished', async () => {
    const urls = stubFetch();
    const loader = new WorldLoader(new Scene(), gridFiles());
    void loader.init(() => {});
    await new Promise((r) => setTimeout(r, 0));
    loader.update({ x: 0, z: 0 });
    expect(urls[0]).toBe('/world/manifest.json');
    expect(urls.slice(1)).toEqual(['/world/chunk_3_3.glb', expect.stringMatching(/chunk_(2_3|4_3|3_2|3_4)\.glb/)]); // nearest to (700, 700), 2 at a time
  });

  it('loads around an explicit start position', async () => {
    const urls = stubFetch();
    void new WorldLoader(new Scene(), gridFiles()).init(() => {}, { x: -900, z: -900 });
    await new Promise((r) => setTimeout(r, 0));
    expect(urls.slice(1)).toEqual(['/world/chunk_-5_-5.glb', expect.stringMatching(/chunk_(-4_-5|-5_-4)\.glb/)]);
  });

  it('flying east loads the chunks ahead before the ones behind, several at once', async () => {
    const m = gridManifest();
    const urls: string[] = [];
    vi.stubGlobal('fetch', (url: string) => {
      urls.push(url);
      if (url.endsWith('manifest.json')) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(m) });
      return new Promise(() => {});
    });
    const loader = new WorldLoader(new Scene(), gridFiles());
    loader.setRadii(250, 400);
    await loader.init(() => {}, { x: 5000, z: 5000 }); // nothing within READY_RADIUS
    // 3 s at 60 fps, 38 m/s east along z = 0, ending at x = 0
    for (let i = 180; i >= 0; i--) loader.update({ x: -i * (38 / 60), z: 0 }, 100_000 - i * (1000 / 60));
    const chunks = urls.filter((u) => u.includes('chunk_'));
    expect(chunks).toHaveLength(FAST_CONCURRENT);
    // every download started lies east of the first one or beside it: none behind the camera's start
    const ix = chunks.map((u) => Number(/chunk_(-?\d+)_/.exec(u)![1]));
    expect(Math.max(...ix)).toBeGreaterThanOrEqual(0);
    // at rest the two nearest to (0, 0) would be among 0_0, -1_0, 0_-1, -1_-1; ahead, the queue prefers x ≥ 0
    const last = urls[urls.length - 1]!;
    expect(Number(/chunk_(-?\d+)_/.exec(last)![1])).toBeGreaterThanOrEqual(0);
  });

  it('retries a failed chunk after 5 s, 15 s and 45 s, then gives up', async () => {
    const m = gridManifest();
    m.chunks = m.chunks.filter((c) => c.key === '0_0');
    const urls: string[] = [];
    vi.stubGlobal('fetch', (url: string) => {
      urls.push(url);
      if (url.endsWith('manifest.json')) return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(m) });
      return Promise.resolve({ ok: false, status: 503 });
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const loader = new WorldLoader(new Scene(), gridFiles());
    await loader.init(() => {}, { x: 5000, z: 5000 }); // nothing within READY_RADIUS
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const attempts = (): number => urls.filter((u) => u.endsWith('chunk_0_0.glb')).length;
    const at = async (now: number): Promise<number> => {
      loader.update({ x: 0, z: 0 }, now);
      await tick();
      return attempts();
    };
    expect(await at(0)).toBe(1);
    expect(await at(4_999)).toBe(1);
    expect(await at(5_000)).toBe(2);
    expect(await at(19_999)).toBe(2);
    expect(await at(20_000)).toBe(3);
    expect(await at(65_000)).toBe(4);
    expect(await at(1e9)).toBe(4); // three retries used up
    expect(errors).toHaveBeenCalledTimes(4);
    errors.mockRestore();
  });

  it('rejects with FetchError when the manifest request fails', async () => {
    stubFetch(404);
    await expect(new WorldLoader(new Scene(), gridFiles()).init(() => {})).rejects.toBeInstanceOf(FetchError);
  });
});

test('markSigned sets flag bit 2 on the vertex ranges of signed buildings only', () => {
  const g = new BufferGeometry();
  g.setAttribute('_flags', new BufferAttribute(new Float32Array([1, 1, 0, 0, 3, 2]), 1));
  markSigned(g, [{ id: 'A', firstVertex: 0, vertexCount: 2 }, { id: 'B', firstVertex: 2, vertexCount: 2 }, { id: 'C', firstVertex: 4, vertexCount: 2 }], new Set(['A', 'C']));
  expect(Array.from(g.getAttribute('_flags').array)).toEqual([5, 5, 0, 0, 7, 6]);
  markSigned(g, [{ id: 'A', firstVertex: 0, vertexCount: 2 }], new Set(['A'])); // idempotent
  expect(g.getAttribute('_flags').getX(0)).toBe(5);
});

test('nextRetryAt: 5 s, 15 s, 45 s after the 1st, 2nd, 3rd failure, then never', () => {
  expect(nextRetryAt(1, 100)).toBe(5_100);
  expect(nextRetryAt(2, 100)).toBe(15_100);
  expect(nextRetryAt(3, 100)).toBe(45_100);
  expect(nextRetryAt(4, 100)).toBeNull();
});

test('disposeGltf frees geometries, materials and their textures', () => {
  const disposed: string[] = [];
  const track = <T extends { addEventListener(t: 'dispose', f: () => void): void }>(o: T, name: string): T => {
    o.addEventListener('dispose', () => disposed.push(name));
    return o;
  };
  const map = track(new Texture(), 'map');
  const normal = track(new Texture(), 'normalMap');
  const mat = track(new MeshStandardMaterial({ map, normalMap: normal }), 'material');
  const root = new Group().add(new Group().add(new Mesh(track(new BufferGeometry(), 'geometry'), mat)));
  disposeGltf(root);
  expect(disposed.sort()).toEqual(['geometry', 'map', 'material', 'normalMap']);
});

describe('fetchOk', () => {
  it('wraps a rejected fetch as FetchError status 0', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('Failed to fetch')));
    await expect(fetchOk('/x')).rejects.toMatchObject({ name: 'FetchError', status: 0 });
    vi.unstubAllGlobals();
  });
});
