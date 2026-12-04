// Usage: node scripts/pop-in-check.mjs [baseUrl] [--speed m/s] [--seconds s] [--quality level] [--flights n]
// Measures how many world chunks arrive only after they have come into view. Flies the dev camera in headless
// Chromium (?offline=1: no server session) in a straight line through the middle of the world at the helicopter's top
// speed and compares, for every chunk, the moment its nearest point comes within the view distance of the camera with
// the moment its download finished (resource timing). Decoding comes on top of the download and is not measured.
// Reports only; it fails on nothing. A dev server must be running (npm run dev). The frame rate it prints tells how far
// the result can be trusted: the loader runs once per frame, so a browser that draws a few frames per second (no GPU)
// loads late whatever the loader does. NN_ANGLE=metal (macOS) picks another ANGLE backend (browser-args.mjs).
// It also prints what was downloaded before the game was ready (__nnReady), by kind, and for the flight: the longest
// frames, how many took longer than 50 ms and which of those had a sim tile built in them (the free-fly camera pulls
// the sim tiles along, as a helicopter would), the sim tiles built and their build times, the sim tiles downloaded
// (simulated, or only drawn: their objects), what is drawn at the end (__nnDraw: shop sign atlases alive, instance
// buffers) and the JS heap after it. --flights n (default 1): flies the same line n times in the same page (back to the
// start between them) and prints the JS heap after each flight after a garbage collection: a heap that keeps growing
// from one flight to the next at the same place would be a leak.
import { chromium } from 'playwright';
import { browserArgs } from './browser-args.mjs';
import { openWorld } from './world-read.mjs';

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i < 0 ? fallback : argv[i + 1];
};
const base = argv.find((a, i) => !a.startsWith('--') && !argv[i - 1]?.startsWith('--')) ?? 'http://localhost:5173/';
const speed = Number(opt('speed', 38));
const seconds = Number(opt('seconds', 50));
const quality = opt('quality', 'low');
const flights = Number(opt('flights', 1));
/** Day view distance (m) per quality level (apps/client/src/quality.ts). */
const VIEW = { high: 650, medium: 450, low: 300, minimal: 280 };
const view = VIEW[quality];
if (!view) throw new Error(`unknown quality ${quality}`);
const HEIGHT = 60;
const CHUNK = 200;

const w = await openWorld(base);
const index = await fetch(new URL('/world/index.json', base)).then((r) => r.json());
/** The drawn chunks (those with a GLB): corner, file and size. */
const chunks = w.manifest.chunks.filter((c) => c.glb).map((c) => ({ x: c.ix * CHUNK, z: c.iz * CHUNK, file: c.glb.file, bytes: c.glb.bytes }));
// the middle of the drawn city (the chunks with a GLB; those beyond the terrain hold only lamps)
const xs = chunks.map((c) => c.x);
const zs = chunks.map((c) => c.z);
const midX = (Math.min(...xs) + Math.max(...xs) + CHUNK) / 2;
const midZ = (Math.min(...zs) + Math.max(...zs) + CHUNK) / 2;
const length = speed * seconds;
const x0 = midX - length / 2;
console.log(`flying ${length.toFixed(0)} m east at ${speed} m/s through z = ${midZ.toFixed(0)}, ${quality} quality (view ${view} m)`);

const browser = await chromium.launch({ args: [...browserArgs, '--enable-precise-memory-info', '--js-flags=--expose-gc'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
page.on('pageerror', (e) => console.error('page error:', e.message));
// (the default buffer of 250 entries would drop downloads of the boot: the dev server serves every module on its own)
await page.addInitScript(() => performance.setResourceTimingBufferSize(20000));
try {
  const url = new URL(base);
  url.searchParams.set('offline', '1');
  url.searchParams.set('debug', '1'); // the fly hook
  url.searchParams.set('quality', quality);
  url.searchParams.set('cam', `${x0.toFixed(1)},${HEIGHT},${midZ.toFixed(1)},90,-15`);
  url.searchParams.set('time', '15:00');
  url.searchParams.set('weather', 'clear');
  await page.goto(url.href);
  await page.waitForFunction(() => window.__nnReady !== undefined, null, { timeout: 300_000 });
  if ((await page.evaluate(() => window.__nnReady)) !== true) throw new Error('world failed to load');
  // what came before the start: resource timing up to now (wire bytes; the dev server sends world files uncompressed)
  const before = await page.evaluate(() => ({
    at: performance.now(),
    entries: performance.getEntriesByType('resource').map((e) => ({ name: e.name, start: e.startTime, wire: e.transferSize, body: e.decodedBodySize })),
  }));
  {
    const kind = (url) => {
      const path = url.split(/[?#]/)[0];
      const own = path.slice(path.lastIndexOf('/') + 1);
      const file = own in index.files && path.includes('/world/') ? own : Object.entries(index.files).find(([, f]) => path.includes(f.hash))?.[0];
      if (!file) return path.includes('/audio/') ? 'sound' : 'code and page';
      if (/^sim_-?\d+_-?\d+\.bin$/.test(file)) return 'sim tiles';
      if (/^obj_-?\d+_-?\d+\.bin$/.test(file)) return 'objects files';
      if (file.startsWith('chunk_') || file.startsWith('model_') || file.startsWith('transit_')) return 'city (GLB)';
      if (/^(car|bike|rack|character)_/.test(file)) return 'vehicles and figures';
      if (file.startsWith('map_')) return 'map tiles and overview';
      return file;
    };
    const sum = new Map();
    for (const e of before.entries) {
      const k = kind(e.name), s = sum.get(k) ?? { n: 0, wire: 0, body: 0 };
      s.n++; s.wire += e.wire; s.body += e.body;
      sum.set(k, s);
    }
    const world = [...sum].filter(([k]) => k !== 'code and page' && k !== 'sound').reduce((a, [, s]) => a + s.body, 0);
    console.log(`downloaded before the start (__nnReady at ${(before.at / 1000).toFixed(1)} s): world files ${(world / 1e6).toFixed(1)} MB`);
    for (const [k, s] of [...sum].sort((a, b) => b[1].body - a[1].body)) console.log(`  ${k}: ${s.n} files, ${(s.body / 1e6).toFixed(2)} MB (wire ${(s.wire / 1e6).toFixed(2)} MB)`);
  }
  if (!(await page.evaluate(() => typeof window.__nnFlyTo === 'function'))) throw new Error('no fly hook (dev build needed)');
  await page.waitForTimeout(8000); // let the chunks around the start arrive

  const result = await page.evaluate(async ([x0, z, height, speed, seconds]) => {
    performance.setResourceTimingBufferSize(5000);
    const t0 = performance.now();
    let frames = 0;
    let last = t0;
    const gaps = [];
    /** Frames over 50 ms: when, how long, and the sim tiles built since the frame before (their build times). */
    const long = [];
    const tiles0 = window.__nnTiles?.() ?? null;
    let built = tiles0?.built ?? 0;
    await new Promise((done) => {
      const frame = () => {
        const now = performance.now();
        const t = (now - t0) / 1000;
        frames++;
        gaps.push(now - last);
        const tiles = window.__nnTiles?.();
        const fresh = tiles && tiles.built > built ? tiles.buildMs.slice(-(tiles.built - built)) : [];
        if (tiles) built = tiles.built;
        if (now - last > 50) long.push({ at: (last - t0) / 1000, ms: now - last, buildMs: fresh });
        last = now;
        window.__nnFlyTo(x0 + Math.min(t, seconds) * speed, height, z, 90, -15);
        if (t < seconds + 3) requestAnimationFrame(frame);
        else done();
      };
      frame();
    });
    gaps.sort((a, b) => b - a);
    const tiles1 = window.__nnTiles?.() ?? null;
    const draw = window.__nnDraw?.() ?? null;
    const heap = performance.memory ? { used: performance.memory.usedJSHeapSize, total: performance.memory.totalJSHeapSize } : null;
    return {
      t0, frames, gaps: gaps.slice(0, 5), over250: gaps.filter((g) => g > 250).length, over50: gaps.filter((g) => g > 50).length, long, heap, draw,
      tiles: tiles1 && { loaded: tiles1.loaded, changes: tiles1.revision - (tiles0?.revision ?? 0), built: tiles1.built - (tiles0?.built ?? 0), buildMs: tiles1.buildMs, failing: tiles1.failing },
      entries: performance.getEntriesByType('resource').map((e) => ({ name: e.name, start: e.startTime, end: e.responseEnd, body: e.decodedBodySize })),
    };
  }, [x0, midZ, HEIGHT, speed, seconds]);

  /** Seconds into the flight at which each downloaded file had arrived, by URL ending. */
  const arrived = (file) => {
    const entry = index.files[file];
    const hits = result.entries.filter((e) => e.name.endsWith(`/${file}`) || (entry && e.name.includes(entry.hash)));
    return hits.length ? Math.min(...hits.map((e) => (e.end - result.t0) / 1000)) : null;
  };
  let entering = 0;
  let missing = 0;
  const late = [];
  const early = [];
  for (const c of chunks) {
    const dz = Math.max(c.z - midZ, 0, midZ - (c.z + CHUNK));
    if (dz > view) continue;
    // the camera's x at which the chunk's nearest point is `view` away, coming from the west
    const reach = Math.sqrt(view * view - dz * dz);
    const tIn = (c.x - reach - x0) / speed;
    if (tIn < 3 || tIn > seconds) continue; // in view from the start, or never reached
    entering++;
    const at = arrived(c.file);
    if (at === null) missing++;
    else if (at > tIn) late.push(at - tIn);
    else early.push(tIn - at);
  }
  const median = (a) => (a.length ? [...a].sort((p, q) => p - q)[Math.floor(a.length / 2)] : 0);
  console.log(`chunks coming into view: ${entering}`);
  console.log(`  downloaded in time: ${early.length} (median ${median(early).toFixed(1)} s before coming into view)`);
  console.log(`  downloaded late:    ${late.length} (median ${median(late).toFixed(1)} s, worst ${Math.max(0, ...late).toFixed(1)} s after coming into view)`);
  console.log(`  not downloaded during the flight: ${missing}`);
  console.log(`frames: ${(result.frames / (seconds + 3)).toFixed(0)} per second; ${result.over250} longer than 0.25 s; the longest ${result.gaps.map((g) => (g / 1000).toFixed(2)).join(', ')} s`);
  console.log(`frames longer than 50 ms: ${result.over50}; of them with a sim tile built in them: ${result.long.filter((l) => l.buildMs.length > 0).length}`);
  for (const l of result.long.slice().sort((a, b) => b.ms - a.ms).slice(0, 12)) {
    console.log(`  ${l.ms.toFixed(0)} ms at ${l.at.toFixed(1)} s: ${l.buildMs.length ? `sim tiles built in ${l.buildMs.map((b) => b.toFixed(0)).join(' + ')} ms` : 'no sim tile built'}`);
  }
  if (result.tiles) {
    const b = [...result.tiles.buildMs].sort((p, q) => p - q);
    console.log(`sim tiles: ${result.tiles.loaded} loaded at the end, ${result.tiles.built} built and ${result.tiles.changes - result.tiles.built} dropped during the flight; build time of the last ${b.length}: ` +
      `median ${(b[b.length >> 1] ?? 0).toFixed(1)} ms, worst ${(b[b.length - 1] ?? 0).toFixed(1)} ms; failing: ${result.tiles.failing.length ? result.tiles.failing.join(', ') : 'none'}`);
  }
  if (result.heap) console.log(`JS heap after the flight: ${(result.heap.used / 1e6).toFixed(0)} MB used of ${(result.heap.total / 1e6).toFixed(0)} MB`);
  {
    // sim tiles downloaded during the flight: the simulation's (built) and any other (none expected: drawn chunks get objects files)
    const sims = result.entries.filter((e) => e.start >= result.t0 && /\/sim_-?\d+_-?\d+\.bin/.test(e.name));
    const mbs = sims.reduce((n, e) => n + e.body, 0) / 1e6;
    const built = result.tiles?.built ?? 0;
    console.log(`sim tiles downloaded during the flight: ${sims.length} (${mbs.toFixed(1)} MB); built for the simulation: ${built}, only drawn: ${Math.max(0, sims.length - built)}`);
    // the objects files: what the draw side fetched for the chunks drawn beyond the simulated ones
    const objs = result.entries.filter((e) => e.start >= result.t0 && /\/obj_-?\d+_-?\d+\.bin/.test(e.name));
    console.log(`objects files downloaded during the flight: ${objs.length} (${(objs.reduce((n, e) => n + e.body, 0) / 1e3).toFixed(0)} KB)`);
  }
  if (result.draw) console.log(`drawn at the end: ${Object.entries(result.draw).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  // what limited it: the chunk downloads that started during the flight
  const flown = [];
  for (const c of chunks) {
    const hash = index.files[c.file]?.hash;
    const e = result.entries.find((r) => r.name.endsWith(`/${c.file}`) || (hash && r.name.includes(hash)));
    if (e && e.start >= result.t0) flown.push({ s: (e.end - e.start) / 1000, mb: c.bytes / 1e6 });
  }
  const mb = flown.reduce((sum, d) => sum + d.mb, 0);
  console.log(`downloads during the flight: ${flown.length} chunks, ${mb.toFixed(0)} MB uncompressed, ${(mb / (seconds + 3)).toFixed(1)} MB/s; ` +
    `one chunk took ${median(flown.map((d) => d.s)).toFixed(1)} s (median), ${Math.max(0, ...flown.map((d) => d.s)).toFixed(1)} s at worst`);

  // the JS heap after a garbage collection, after the first flight and after each further one along the same line
  const collected = () => page.evaluate(async () => {
    for (let k = 0; k < 3; k++) { window.gc?.(); await new Promise((r) => setTimeout(r, 300)); }
    return performance.memory ? performance.memory.usedJSHeapSize : null;
  });
  const heaps = [await collected()];
  for (let n = 2; n <= flights; n++) {
    const over50 = await page.evaluate(async ([x0, z, height, speed, seconds]) => {
      window.__nnFlyTo(x0, height, z, 90, -15);
      await new Promise((r) => setTimeout(r, 8000)); // (back at the start: its chunks arrive again)
      const t0 = performance.now();
      let last = t0, over = 0;
      await new Promise((done) => {
        const frame = () => {
          const now = performance.now(), t = (now - t0) / 1000;
          if (now - last > 50) over++;
          last = now;
          window.__nnFlyTo(x0 + Math.min(t, seconds) * speed, height, z, 90, -15);
          if (t < seconds + 3) requestAnimationFrame(frame);
          else done();
        };
        frame();
      });
      return over;
    }, [x0, midZ, HEIGHT, speed, seconds]);
    heaps.push(await collected());
    console.log(`flight ${n}: ${over50} frames longer than 50 ms`);
  }
  if (heaps[0] !== null) console.log(`JS heap after a garbage collection, after flight 1${flights > 1 ? `…${flights}` : ''}: ${heaps.map((h) => `${(h / 1e6).toFixed(0)} MB`).join(', ')}`);
} finally {
  await browser.close();
}
