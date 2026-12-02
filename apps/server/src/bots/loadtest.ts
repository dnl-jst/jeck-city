/**
 * Load test against a dev server (devTeleport must be allowed):
 *   npm run loadtest -- [--url ws://localhost:2567] [--bots 60] [--minutes 10] [--seed 1] [--spread 300] [--heli 0]
 * Bots: 50 % walk, 40 % drive, 10 % ride (per ten bots), teleported within 300 m of their group's centre. --spread: up
 * to 300 m one group at the spawn (as before); wider, at least spread / 600 groups around chunks with cars and bikes
 * within that distance of the spawn (from the seed), the bots split evenly. --heli: that share of the bots takes the
 * world's helicopters, one each, and flies straight lines across the map; those without one drive. More than 60 bots
 * need a server started with NN_MAX_PLAYERS (dev only). Every 10 s /healthz is polled.
 * At the end a table; the exit code is 1 when a criterion of spec 13.5 (as amended 2026-11-16: 60 players on 2 vCPU,
 * tick p95 within the 16.7 ms tick budget) is missed. The server needs NN_JOIN_PER_MIN
 * raised (all bots join from one address); it reads the world from the same files as the server (NN_WORLD_DIR): the
 * version 3 manifest and the tiles around the spawn.
 */
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { ChunkDirectory, fileSource, parseManifestV3, MANIFEST_FILE, WORLD_INDEX_FILE, worldHash } from '@nn/shared';
import { loadConfig } from '../config';
import { connectBot, prng, type BotRole, type ConnectedBot } from './bot';
import { AREA_RADIUS, pickCentres, planBots } from './plan';
import { helicopters, vehiclesNear } from './world';
const POLL_S = 10;
/** Seconds after its join before a bot's received bytes count (the join sends the full slow state once). */
const BYTES_SKIP_S = 5;
/** Seconds after the last join before tick times count. */
const SETTLE_S = 20;
/** Spec 13.5 as amended 2026-11-16: the tick p95 must fit the 60 Hz budget (1000/60 ms). */
const LIMITS = { tickP95Ms: 1000 / 60, droppedPct: 1, kbPerS: 50, rssGrowthPct: 10 };

/** chunks, needLoads, tickMaxMs: only from a server that loads by players (stage 3). */
type Health = {
  players: number; tickP95Ms: number; dropped: number; ticks: number; droppedTotal: number; rssMb: number;
  chunks?: number; needLoads?: number; tickMaxMs?: number;
};
type Sample = { t: number; h: Health; connected: number; modes: string; kbps: number };

const { values: args } = parseArgs({
  options: {
    url: { type: 'string', default: 'ws://localhost:2567' },
    bots: { type: 'string', default: '60' },
    minutes: { type: 'string', default: '10' },
    seed: { type: 'string', default: '1' },
    spread: { type: 'string', default: String(AREA_RADIUS) },
    heli: { type: 'string', default: '0' },
  },
});
const url = args.url!;
const nBots = Number(args.bots);
const minutes = Number(args.minutes);
const seed = Number(args.seed);
const spread = Number(args.spread);
const heliShare = Number(args.heli);
if (!(nBots >= 1) || !(minutes > 0) || !(spread >= 0) || !(heliShare >= 0 && heliShare <= 1)) throw new Error('--bots ≥ 1, --minutes > 0, --spread ≥ 0, --heli in 0..1');
const httpUrl = url.replace(/^ws/, 'http');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const p95 = (xs: number[]): number => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)]!;
};
const fmt = (v: number, d = 2) => v.toFixed(d);

async function health(): Promise<Health> {
  const r = await fetch(`${httpUrl}/healthz`);
  return (await r.json()) as Health;
}

async function main(): Promise<number> {
  const cfg = loadConfig(process.env);
  const manifest = parseManifestV3(JSON.parse(readFileSync(join(cfg.worldDir, MANIFEST_FILE), 'utf8')));
  const read = async (f: string): Promise<ArrayBuffer> => {
    const b = await readFile(join(cfg.worldDir, f));
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
  };
  const source = fileSource(read, new ChunkDirectory(manifest.chunks));
  // (a PRNG of its own: the bots' plan draws from `rng` exactly as before the spread existed)
  const centres = pickCentres(manifest.chunks, manifest.spawn, spread, prng(seed + 0x5eed));
  const groups = [];
  for (const centre of centres) groups.push({ centre, ...(await vehiclesNear(manifest, source, AREA_RADIUS, centre)) });
  const helis = heliShare > 0 ? await helicopters(manifest, source) : [];
  const bounds = manifest.boundary.map(([x, , z]) => ({ x, z }));
  const index = readFileSync(`${cfg.worldDir}/${WORLD_INDEX_FILE}`);
  const hash = await worldHash(index.buffer.slice(index.byteOffset, index.byteOffset + index.byteLength) as ArrayBuffer);
  const rng = prng(seed);
  const roles = planBots(groups, nBots, rng, { heli: heliShare, helis });
  const count = (r: BotRole) => roles.filter((b) => b.role === r).length;
  const wanted = roles.filter((b) => b.heliWanted).length;
  const heliNote = heliShare > 0 ? `, ${count('heli')} heli (${wanted} asked for, ${helis.length} in the world)` : '';
  console.log(`load test: ${nBots} bots (${count('walk')} walk, ${count('drive')} drive, ${count('ride')} ride${heliNote}) against ${url} for ${minutes} min`);
  if (centres.length > 1) console.log(`spread ${spread} m: ${centres.length} groups at ${centres.map((c) => `(${Math.round(c.x)}, ${Math.round(c.z)})`).join(', ')}`);

  const loop = monitorEventLoopDelay({ resolution: 10 });
  loop.enable();
  const bots: (ConnectedBot & { leftCode: number | null })[] = [];
  const t0 = performance.now();
  for (let i = 0; i < roles.length; i++) {
    const r = roles[i]!;
    for (let attempt = 0; ; attempt++) {
      try {
        const c = await connectBot(url, `Bot ${i + 1}`, hash, { role: r.role, seed: seed * 1000 + i, home: r.home, start: r.start, vehicles: r.vehicles, bounds });
        const entry = { ...c, leftCode: null as number | null };
        void c.left.then((code) => { entry.leftCode = code; });
        c.bot.start();
        bots.push(entry);
        break;
      } catch (e) {
        if (attempt >= 4) throw new Error(`bot ${i + 1} could not join: ${String(e)}`);
        await sleep(2000);
      }
    }
    await sleep(100);
  }
  console.log(`all joined after ${fmt((performance.now() - t0) / 1000, 1)} s; settling ${SETTLE_S} s`);
  await sleep(SETTLE_S * 1000);

  const start = await health();
  const tStart = performance.now();
  const samples: Sample[] = [];
  const bytesAt = () => bots.map((b) => b.bot.bytesPerSecond().reduce((a, v) => a + v, 0));
  let lastBytes = bytesAt();
  const end = tStart + minutes * 60_000;
  console.log('   t s | players | tick p95 ms | dropped | rss MB | bots | modes w/d/x/r | KB/s per bot | chunks | tick max ms | in the air');
  while (performance.now() < end) {
    await sleep(Math.min(POLL_S * 1000, end - performance.now()));
    const h = await health();
    const now = bytesAt();
    const connected = bots.filter((b) => b.leftCode === null).length;
    const kbps = now.reduce((a, v, i) => a + v - lastBytes[i]!, 0) / Math.max(1, connected) / POLL_S / 1024;
    lastBytes = now;
    const m = [0, 1, 2, 3].map((k) => bots.filter((b) => b.leftCode === null && b.bot.mode === k).length).join('/');
    const s: Sample = { t: (performance.now() - tStart) / 1000, h, connected, modes: m, kbps };
    samples.push(s);
    const air = bots.filter((b) => b.leftCode === null && b.bot.airborne).length;
    console.log(`${fmt(s.t, 0).padStart(6)} | ${String(h.players).padStart(7)} | ${fmt(h.tickP95Ms).padStart(11)} | ${String(h.dropped).padStart(7)} | ${String(h.rssMb).padStart(6)} | ${String(connected).padStart(4)} | ${m.padStart(13)} | ${fmt(kbps, 1).padStart(12)} | ${String(h.chunks ?? '-').padStart(6)} | ${(h.tickMaxMs === undefined ? '-' : fmt(h.tickMaxMs)).padStart(11)} | ${air}`);
  }
  loop.disable();

  for (const b of bots) b.bot.stop();
  const last = samples.at(-1)!.h;
  const ticks = last.ticks - start.ticks;
  const dropped = last.droppedTotal - start.droppedTotal;
  const droppedPct = (100 * dropped) / Math.max(1, ticks + dropped);
  const tickP95s = samples.map((s) => s.h.tickP95Ms);
  const sorted = [...tickP95s].sort((a, b) => a - b);
  const pct = (q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * q) - 1)]!;
  const median = sorted.length % 2 ? sorted[(sorted.length - 1) / 2]! : (sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2;
  const maxOf = (f: (h: Health) => number | undefined): number | null => {
    const xs = samples.map((s) => f(s.h)).filter((v): v is number => v !== undefined);
    return xs.length ? Math.max(...xs) : null;
  };
  const longest = maxOf((h) => h.tickMaxMs), chunksMax = maxOf((h) => h.chunks), rssMax = maxOf((h) => h.rssMb)!;
  const needLoads = last.needLoads === undefined || start.needLoads === undefined ? null : last.needLoads - start.needLoads;
  const flew = bots.filter((b) => b.bot.flew).length;
  // per bot and second, from BYTES_SKIP_S after its join to the end of the measurement
  const perSecond: number[] = [];
  const perBotP95: number[] = [];
  for (const b of bots) {
    const secs = b.bot.bytesPerSecond().slice(BYTES_SKIP_S);
    perSecond.push(...secs);
    perBotP95.push(p95(secs));
  }
  const kbP95 = p95(perSecond) / 1024;
  // baseline minute 3: the heap has settled by then (a large GC around 75 s, regrowth until ~150 s)
  const at3 = samples.find((s) => s.t >= 180);
  const rssGrowthPct = at3 && minutes >= 4 ? (100 * (last.rssMb - at3.h.rssMb)) / at3.h.rssMb : null;
  const disconnected = bots.filter((b) => b.leftCode !== null).length;
  const sentPerS = bots.reduce((a, b) => a + b.bot.inputsSent, 0) / bots.length / ((performance.now() - t0) / 1000);

  const rows: [string, string, string, boolean][] = [
    ['tick p95 (p95 of 10 s windows)', `${fmt(p95(tickP95s))} ms (max ${fmt(Math.max(...tickP95s))})`, `< ${fmt(LIMITS.tickP95Ms, 1)} ms`, p95(tickP95s) < LIMITS.tickP95Ms],
    ['dropped ticks', `${dropped} of ${ticks + dropped} (${fmt(droppedPct, 3)} %)`, `< ${LIMITS.droppedPct} %`, droppedPct < LIMITS.droppedPct],
    ['bandwidth p95 per client', `${fmt(kbP95, 1)} KB/s (worst client p95 ${fmt(Math.max(...perBotP95) / 1024, 1)})`, `< ${LIMITS.kbPerS} KB/s`, kbP95 < LIMITS.kbPerS],
    ['RSS minute 3 → end', rssGrowthPct === null ? `n/a (run ≥ 4 min), end ${last.rssMb} MB` : `${at3!.h.rssMb} → ${last.rssMb} MB (${fmt(rssGrowthPct, 1)} %)`, `< ${LIMITS.rssGrowthPct} %`, rssGrowthPct === null || rssGrowthPct < LIMITS.rssGrowthPct],
    ['bots still connected', `${bots.length - disconnected} of ${bots.length}`, 'all', disconnected === 0],
  ];
  // (a server that loads by players: no tick may have had to load a player's need ring itself)
  if (needLoads !== null) rows.push(['need rings loaded inside a tick (needLoads)', `${needLoads} (total ${last.needLoads})`, '0', needLoads === 0]);
  console.log('\n| criterion | measured | limit | ok |\n|---|---|---|---|');
  for (const [name, v, lim, ok] of rows) console.log(`| ${name} | ${v} | ${lim} | ${ok ? 'yes' : 'NO'} |`);
  console.log(`\ntick windows (p95 of each 10 s window): median ${fmt(median)} ms, p95 ${fmt(pct(0.95))}, p99 ${fmt(pct(0.99))}, max ${fmt(sorted.at(-1)!)}`);
  console.log(`longest tick ${longest === null ? 'n/a' : `${fmt(longest)} ms`}; loaded chunks max ${chunksMax ?? 'n/a'}; RSS max ${rssMax} MB`);
  if (heliShare > 0) {
    const pilots = bots.filter((b) => b.bot.flew);
    const km = pilots.map((b) => `${fmt(b.bot.airDistance / 1000, 1)} km, ${b.bot.turns} turns`).join('; ');
    console.log(`helicopters: ${wanted} bots asked for, ${count('heli')} got one, ${flew} flew (${wanted - count('heli')} drove instead)${km ? `: ${km}` : ''}`);
  }
  console.log(`\nbot process: ${fmt(sentPerS, 1)} inputs/s per bot sent, event loop delay p99 ${fmt(loop.percentile(99) / 1e6, 1)} ms`);

  await Promise.all(bots.map((b) => b.room.leave().catch(() => 0)));
  return rows.every((r) => r[3]) ? 0 : 1;
}

main().then((code) => process.exit(code), (e) => {
  console.error(e);
  process.exit(2);
});
