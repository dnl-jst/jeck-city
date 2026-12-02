import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, type Room } from '@colyseus/sdk';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CHAT_TEXTS, decodeSnapshot, encodeInputs, headingOf, KNOCKDOWN_S, NEUTRAL_INPUT, PROTOCOL_VERSION, MANIFEST_FILE, weatherPreset, WORLD_INDEX_FILE,
  worldHash, type ChatLineMsg, type PlayerInput, type Snapshot,
} from '@nn/shared';
import { loadConfig } from './config';
import { INPUT_BURST, QUEUE_MAX } from './inputs';
import { startServer, type RunningServer } from './server';
import { SERVER_VERSION } from './version';

const clientDir = mkdtempSync(join(tmpdir(), 'nn-dist-'));
writeFileSync(join(clientDir, 'index.html'), '<h1>nippes</h1>');
const base = { port: 0, maxPlayers: 2, logLevel: 'error' as const, joinPerMin: 1000, reconnectS: 3, clientDir, weather: 'off' as const };
/** The real tile world: NN_TILE_WORLD (relative to the repository root, or absolute), default data/reference/world-s2. */
const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const worldDir = (process.env.NN_TILE_WORLD ?? 'data/reference/world-s2').replace(/^(?!\/)/, REPO);
const cfg = loadConfig({}, { ...base, worldDir });
const haveAssets = [MANIFEST_FILE, WORLD_INDEX_FILE].every((f) => existsSync(`${cfg.worldDir}/${f}`));
/** worldHash() over a file of the world directory. */
const hashOf = async (file: string): Promise<string> => {
  const b = readFileSync(`${cfg.worldDir}/${file}`);
  return worldHash(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer);
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await sleep(10);
  }
}

describe.skipIf(!haveAssets)(haveAssets ? 'nippes room' : `nippes room [SKIPPED: no tile world in ${worldDir}; set NN_TILE_WORLD]`, () => {
  let srv: RunningServer;
  let hash: string;
  const open: Room[] = [];

  beforeAll(async () => {
    hash = await hashOf(WORLD_INDEX_FILE);
    srv = await startServer(cfg);
  }, 60_000);

  afterAll(async () => {
    await srv?.stop();
  });

  const client = () => new Client(`ws://127.0.0.1:${srv.port}`);
  const join = async (name: string, over: Record<string, unknown> = {}): Promise<Room> => {
    const r = await client().join('nippes', { name, protocolVersion: PROTOCOL_VERSION, worldHash: hash, ...over });
    open.push(r);
    // handlers a test does not care about (a test's own onMessage replaces these)
    r.onMessage('s', () => undefined);
    r.onMessage('welcome', () => undefined);
    return r;
  };
  /** Leaves all rooms opened so far and waits until the server has removed them. */
  const leaveAll = async () => {
    await Promise.all(open.splice(0).map((r) => r.leave().catch(() => 0)));
    await until(() => srv.room.clients.length === 0);
  };
  const rejection = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      return e as { code: number; message: string };
    }
    throw new Error('join was accepted');
  };

  it('join gets a welcome with slot, name, devMode and tick', async () => {
    const welcome = new Promise<Record<string, unknown>>((resolve) => {
      void client()
        .join('nippes', { name: '  Jupp ', protocolVersion: PROTOCOL_VERSION, worldHash: hash })
        .then((r) => {
          open.push(r);
          r.onMessage('welcome', resolve);
        });
    });
    const w = await welcome;
    expect(w).toMatchObject({ slot: 0, name: 'Jupp', devMode: cfg.dev, version: SERVER_VERSION });
    expect(typeof w.tick).toBe('number');
    const b = await join('jupp');
    const wb = await new Promise<Record<string, unknown>>((resolve) => b.onMessage('welcome', resolve));
    expect(wb).toMatchObject({ slot: 1, name: 'jupp 2' });
    await until(() => (b.state as { players: Map<string, unknown> }).players.size === 2);
    await leaveAll();
  });

  it('join with wrong protocol → 409', async () => {
    const e = await rejection(join('Jupp', { protocolVersion: PROTOCOL_VERSION + 1 }));
    expect(e.code).toBe(409);
    expect(e.message).toBe('version');
    const e2 = await rejection(join('Jupp', { worldHash: 'ffffffffffff' }));
    expect(e2.code).toBe(409);
  });

  it('a join with the hash of the manifest is rejected as a version conflict', async () => {
    const e = await rejection(join('Jupp', { worldHash: await hashOf(MANIFEST_FILE) }));
    expect(e.code).toBe(409);
    expect(e.message).toBe('version');
  });

  it("bad name → 400 'bad'", async () => {
    const e = await rejection(join('Arschl0ch'));
    expect(e.code).toBe(400);
    expect(e.message).toBe('bad');
    expect((await rejection(join('x'))).message).toBe('length');
    expect((await rejection(join('a\u{1F600}b'))).message).toBe('chars');
    expect((await rejection(join(42 as unknown as string))).code).toBe(400);
  });

  it('a player beyond maxPlayers is rejected (maxPlayers 2: the third)', async () => {
    await join('Anna');
    await join('Bert');
    const e = await rejection(join('Carl'));
    expect(e.code).toBeGreaterThan(0);
    expect(srv.room.clients.length).toBe(2);
    await leaveAll();
    // a freed place can be taken again, lowest slot first
    const c = await join('Carl');
    const w = await new Promise<Record<string, unknown>>((resolve) => c.onMessage('welcome', resolve));
    expect(w.slot).toBe(0);
    await leaveAll();
  });

  it('flood and garbage do not crash the room', async () => {
    const b = await join('Bert');
    const names = () => {
      const players = (b.state as { players?: Map<string, { name: string }> }).players;
      return [...(players?.values() ?? [])].map((p) => p.name).sort();
    };

    // 500 inputs/s for one second, some with NaN/∞ axes and yaw, plus truncated garbage
    const a = await join('Anna');
    await until(() => names().length === 2);
    const tick0 = srv.room.sim.tick;
    const t0 = Date.now();
    let seq = 1;
    for (let n = 0; n < 50; n++) {
      // 10 inputs per 20 ms in packets of 3, 3, 3, 1 (5 messages per 20 ms with the garbage one)
      for (const count of [3, 3, 3, 1]) {
        const inputs = Array.from({ length: count }, (_, k) => ({
          ...NEUTRAL_INPUT(NaN), forward: k % 2 ? NaN : Infinity, right: -Infinity, use: true,
        }));
        a.sendBytes('i', encodeInputs({ seq, tick: 0, inputs }));
        seq += count;
      }
      a.sendBytes('i', n % 2 ? new Uint8Array([1, 2, 3]) : new Uint8Array(0));
      await sleep(20);
    }
    a.send('radio', { evil: true });
    a.send('devTeleport', { x: NaN, z: 'x' });
    await sleep(100);
    const q = srv.room.queueOf(a.sessionId)!;
    // MAX_INPUTS_PER_S over the time the flood really took (longer than 1.1 s on a loaded machine), plus the burst
    expect(q.accepted).toBeLessThanOrEqual(Math.ceil((90 * (Date.now() - t0)) / 1000) + INPUT_BURST);
    // the backlog stays bounded (one input per tick is taken from it, so the flood does not speed the player up)
    expect(q.size).toBeLessThanOrEqual(QUEUE_MAX);
    // the simulation kept ticking at about 60 Hz throughout
    expect(srv.room.sim.tick - tick0).toBeGreaterThan(50);
    const p = srv.room.sim.player(srv.room.slotOf(a.sessionId)!);
    expect(Number.isFinite(p.pos.x) && Number.isFinite(p.yaw)).toBe(true);

    // an oversized message (1 kB) disconnects with 4400
    const leftA = new Promise<number>((resolve) => a.onLeave(resolve));
    a.sendBytes('i', new Uint8Array(1024));
    expect(await leftA).toBe(4400);
    await until(() => names().length === 1);

    // a 10 kB message and an unknown message type disconnect as well
    const c = await join('Carl');
    await until(() => names().length === 2);
    const leftC = new Promise<number>((resolve) => c.onLeave(resolve));
    c.sendBytes('i', new Uint8Array(10_000));
    expect(await leftC).toBeGreaterThan(1000);
    await until(() => names().length === 1);
    const d = await join('Dora');
    await until(() => names().length === 2);
    const leftD = new Promise<number>((resolve) => d.onLeave(resolve));
    d.send('hax', { x: 1 });
    expect(await leftD).toBe(4400);

    // a burst of far more messages per second than any client sends is dropped by Colyseus
    await until(() => names().length === 1);
    const f = await join('Fritz');
    await until(() => names().length === 2);
    const leftF = new Promise<number>((resolve) => f.onLeave(resolve));
    for (let n = 0; n < 400; n++) f.sendBytes('i', encodeInputs({ seq: n + 1, tick: 0, inputs: [NEUTRAL_INPUT(0)] }));
    expect(await leftF).toBeGreaterThan(1000);

    // Bert still receives state updates
    await until(() => names().length === 1);
    const e = await join('Emil');
    await until(() => names().join() === 'Bert,Emil');
    expect(b.connection.isOpen).toBe(true);
    await leaveAll();
  }, 20_000);

  /** Sends one input per 16 ms like a client; `input` can be changed while it runs. */
  class Pilot {
    input: PlayerInput = NEUTRAL_INPUT(0);
    private seq = 1;
    private readonly timer: NodeJS.Timeout;
    constructor(private room: Room) {
      this.timer = setInterval(() => this.send(), 16);
    }
    send(): void {
      if (this.room.connection.isOpen) this.room.sendBytes('i', encodeInputs({ seq: this.seq++, tick: 0, inputs: [this.input] }));
    }
    /** Sends `use` for exactly one input. */
    press(): void {
      const keep = this.input;
      this.input = { ...keep, use: true };
      this.send();
      this.input = keep;
    }
    stop(): void {
      clearInterval(this.timer);
    }
  }
  /** Latest snapshot and all events a client received. */
  const watch = (r: Room) => {
    const w = { last: null as Snapshot | null, events: [] as Snapshot['events'], count: 0, ownModes: [] as number[], modeAt: [] as { tick: number; mode: number }[] };
    r.onMessage('s', (bytes: Uint8Array) => {
      const snap = decodeSnapshot(new Uint8Array(bytes));
      if (!snap) return;
      w.last = snap;
      w.count++;
      w.events.push(...snap.events);
      if (w.ownModes[w.ownModes.length - 1] !== snap.own.mode) {
        w.ownModes.push(snap.own.mode);
        w.modeAt.push({ tick: snap.serverTick, mode: snap.own.mode });
      }
    });
    return w;
  };
  /** Kills the socket like a dead network (no close handshake), from the server's end of the pipe. */
  const hardClose = (r: Room) =>
    (srv.room.clients.find((c) => c.sessionId === r.sessionId)!.ref as unknown as { terminate(): void }).terminate();
  const slotOf = (r: Room) => srv.room.slotOf(r.sessionId)!;
  const teleport = (r: Room, x: number, z: number) => r.send('devTeleport', { x, z });
  /**
   * The car the tests use: the one nearest the spawn that is not the helicopter, chosen once a player has joined (the
   * server holds only the chunks around its players).
   */
  let car = -1;
  const testCar = (): number => {
    if (car >= 0) return car;
    const sim = srv.room.sim, sp = sim.spawn;
    const d = (i: number) => Math.hypot(sim.cars.pose(i)!.x - sp.x, sim.cars.pose(i)!.z - sp.z);
    car = [...sim.cars.ids()].filter((i) => sim.cars.typeOf(i) !== 'heli').sort((a, b) => d(a) - d(b))[0]!;
    return car;
  };
  /** Position beside the test car (right side, 2 m) so that `use` enters it. */
  const besideCar = (side: number) => {
    const c = testCar();
    const pose = srv.room.sim.cars.vehicle(c)?.pose() ?? srv.room.sim.cars.pose(c)!;
    const h = headingOf(pose);
    return { pose, h, x: pose.x + Math.cos(h) * side, z: pose.z - Math.sin(h) * side };
  };

  it('two clients see each other', async () => {
    const a = await join('Anna'), b = await join('Bert');
    const wa = watch(a), wb = watch(b);
    await until(() => !!wa.last && !!wb.last);
    expect(wa.last!.walkers.map((w) => w.slot)).toEqual([slotOf(b)]);
    expect(wb.last!.walkers.map((w) => w.slot)).toEqual([slotOf(a)]);
    // 20 Hz
    const c0 = wa.count;
    await sleep(1000);
    expect(wa.count - c0).toBeGreaterThanOrEqual(15);
    expect(wa.count - c0).toBeLessThanOrEqual(25);
    await leaveAll();
  });

  /** Whether chunk e's tile has terrain under (x, z) (read from its file; the chunk need not be loaded). */
  const terrainAt = async (e: { key: string }, x: number, z: number): Promise<boolean> => {
    const g = (await srv.room.sim.tiled.tile(e.key)).terrain;
    return g.cols >= 2 && g.rows >= 2 && x >= g.x0 && x <= g.x0 + g.cols - 1 && z >= g.z0 && z <= g.z0 + g.rows - 1;
  };

  it('the server holds the chunks around its players only, and none once they have gone', async () => {
    const tiled = srv.room.sim.tiled;
    const a = await join('Anna');
    const sp = srv.room.sim.spawn;
    expect(tiled.ready([sp])).toBe(true);
    const near = new Set(tiled.dir.near(sp.x, sp.z, 400).map((e) => e.key));
    expect(tiled.keys().every((k) => near.has(k))).toBe(true);
    expect(tiled.keys().length).toBeLessThan(40);
    // (the want ring may still be coming in: the count lies between the two readings)
    const n0 = tiled.keys().length;
    const n = ((await (await fetch(`http://127.0.0.1:${srv.port}/healthz`)).json()) as { chunks: number }).chunks;
    expect(n).toBeGreaterThanOrEqual(n0);
    expect(n).toBeLessThanOrEqual(tiled.keys().length);
    void a;
    await leaveAll();
    await until(() => tiled.keys().length === 0, 5000);
  });

  it('devTeleport to a far chunk puts the figure there on the ground, and its snapshot says so', async () => {
    const a = await join('Anna');
    const wa = watch(a);
    await until(() => !!wa.last);
    const sp = srv.room.sim.spawn, tw = srv.room.sim.tiled;
    // a chunk about 2 km from the spawn, with terrain: its middle
    let far: { key: string; ix: number; iz: number } | undefined;
    for (const e of tw.dir.chunks) {
      if (Math.hypot(e.ix * 200 + 100 - sp.x, e.iz * 200 + 100 - sp.z) > 2000 && (await terrainAt(e, e.ix * 200 + 100, e.iz * 200 + 100))) {
        far = e;
        break;
      }
    }
    const x = far!.ix * 200 + 100, z = far!.iz * 200 + 100;
    teleport(a, x, z);
    await until(() => !!wa.last && Math.hypot(wa.last.own.char.x - x, wa.last.own.char.z - z) < 2, 5000);
    await sleep(500);
    const p = srv.room.sim.player(slotOf(a)).pos;
    expect(Math.hypot(p.x - x, p.z - z)).toBeLessThan(2);
    expect(Math.abs(p.y - tw.fields.heightAt(x, z))).toBeLessThan(5);
    expect(wa.last!.own.char.grounded).toBe(true);
    // the spawn's chunks went (2 km away, nobody there)
    await until(() => !tw.loaded(`${Math.floor(sp.x / 200)}_${Math.floor(sp.z / 200)}`));
    await leaveAll();
  });

  it('devTeleport to a spot without terrain (outside the world, a 0 × 0 chunk, a clipped tile\'s missing part) is ignored: the player stays, the room keeps ticking', async () => {
    const a = await join('Anna');
    const wa = watch(a);
    await until(() => !!wa.last);
    const sim = srv.room.sim, tw = sim.tiled, slot = slotOf(a);
    /** Points every 10 m inside a chunk's square. */
    const inside = (e: { ix: number; iz: number }) => {
      const out: { x: number; z: number }[] = [];
      for (let u = 5; u < 200; u += 10) for (let v = 5; v < 200; v += 10) out.push({ x: e.ix * 200 + u, z: e.iz * 200 + v });
      return out;
    };
    let empty: { x: number; z: number }[] | null = null, clippedOut: { x: number; z: number } | null = null;
    for (const e of tw.dir.chunks) {
      if (empty && clippedOut) break;
      const ps = inside(e), cov = await Promise.all(ps.map((p) => terrainAt(e, p.x, p.z)));
      if (!empty && cov.every((c) => !c)) empty = ps;
      else if (!clippedOut && cov.some((c) => c) && cov.some((c) => !c)) clippedOut = ps[cov.indexOf(false)]!;
    }
    expect(empty).not.toBeNull();
    expect(clippedOut).not.toBeNull();
    const targets = [{ x: 1e6, z: -1e6 }, empty![200]!, clippedOut!];
    for (const p of targets) {
      const before = sim.player(slot).pos;
      teleport(a, p.x, p.z);
      await sleep(800); // (the target's chunks are loaded first, then the spot is checked)
      expect(sim.hasPlayer(slot)).toBe(true);
      const now = sim.player(slot).pos;
      expect(Math.hypot(now.x - before.x, now.z - before.z)).toBeLessThan(0.5);
    }
    const tick = wa.last!.serverTick;
    await sleep(300);
    expect(wa.last!.serverTick).toBeGreaterThan(tick + 10);
    // a valid teleport afterwards still lands
    const sp = sim.spawn;
    teleport(a, sp.x + 3, sp.z);
    await until(() => Math.hypot(sim.player(slot).pos.x - sp.x - 3, sim.player(slot).pos.z - sp.z) < 1);
    await leaveAll();
  }, 30_000);

  it('enter is exclusive', async () => {
    const a = await join('Anna'), b = await join('Bert');
    const { x, z } = besideCar(2);
    teleport(a, x, z);
    teleport(b, x + 0.3, z);
    await sleep(300);
    const pa = new Pilot(a), pb = new Pilot(b);
    pa.press();
    pb.press();
    await sleep(500);
    pa.stop();
    pb.stop();
    const modes = [slotOf(a), slotOf(b)].map((s) => srv.room.sim.player(s).mode);
    expect(modes.filter((m) => m === 'drive')).toHaveLength(1);
    expect(srv.room.sim.cars.driverOf(testCar())).not.toBeNull();
    await leaveAll();
  });

  /**
   * A bike with no car within 6 m and no other bike within 4 m (E there can only mean this bike), nearest the spawn,
   * and the points 1 m left/right of it.
   */
  const lonelyBike = () => {
    const sim = srv.room.sim, sp = sim.spawn;
    let best = -1, bestD = Infinity;
    for (const i of sim.bikes.ids()) {
      const b = sim.bikes.pose(i)!;
      if (sim.bikes.riderOf(i) !== null || sim.cars.ids().some((c) => Math.hypot(sim.cars.pose(c)!.x - b.x, sim.cars.pose(c)!.z - b.z) < 6)) continue;
      if (sim.bikes.ids().some((j) => j !== i && Math.hypot(sim.bikes.pose(j)!.x - b.x, sim.bikes.pose(j)!.z - b.z) < 4)) continue;
      const d = Math.hypot(b.x - sp.x, b.z - sp.z);
      if (d < bestD) [best, bestD] = [i, d];
    }
    const b = sim.bikes.pose(best)!;
    const lx = Math.cos(b.heading), lz = -Math.sin(b.heading);
    return { id: best, left: { x: b.x + lx, z: b.z + lz }, right: { x: b.x - lx, z: b.z - lz } };
  };

  it('mount is exclusive and the other client sees the rider', async () => {
    const a = await join('Anna'), b = await join('Bert');
    const wa = watch(a), wb = watch(b);
    const bike = lonelyBike();
    teleport(a, bike.left.x, bike.left.z);
    teleport(b, bike.right.x, bike.right.z);
    await sleep(300);
    const pa = new Pilot(a), pb = new Pilot(b);
    pa.press();
    pb.press();
    await sleep(500);
    const slots = [slotOf(a), slotOf(b)];
    const modes = slots.map((s) => srv.room.sim.player(s).mode);
    expect(modes.filter((m) => m === 'ride')).toHaveLength(1);
    const rider = slots[modes.indexOf('ride')]!;
    expect(srv.room.sim.bikes.riderOf(bike.id)).toBe(rider);
    const [riderRoom, otherWatch, riderWatch] = rider === slots[0] ? [a, wb, wa] : [b, wa, wb];
    // the rider's own snapshot says ride on that bike; the other one sees a rider entry and the slow state
    await until(() => riderWatch.last?.own.mode === 3 && otherWatch.last!.riders.length === 1);
    expect(riderWatch.last!.own.bikeId).toBe(bike.id);
    expect(otherWatch.last!.riders[0]).toMatchObject({ slot: rider, bikeId: bike.id });
    expect(otherWatch.last!.walkers.map((w) => w.slot)).not.toContain(rider);
    const other = rider === slots[0] ? b : a;
    const st = other.state as { players: Map<string, { mode: number; bikeId: number }>; bikes: Map<string, { rider: number }> };
    await until(() => st.bikes.get(String(bike.id))?.rider === rider);
    expect(st.players.get(String(rider))).toMatchObject({ mode: 3, bikeId: bike.id });
    // pedalling away: the other client's rider entry follows
    const p0 = otherWatch.last!.riders[0]!;
    (rider === slots[0] ? pa : pb).input = { ...NEUTRAL_INPUT(0), forward: 1 };
    await until(() => Math.hypot(otherWatch.last!.riders[0]!.x - p0.x, otherWatch.last!.riders[0]!.z - p0.z) > 2, 5000);
    expect(riderRoom.connection.isOpen).toBe(true);
    pa.stop();
    pb.stop();
    await leaveAll();
  }, 20_000);

  it('the character variant from the join options is in the player state (validated)', async () => {
    const a = await join('Anna', { variant: 1 }), b = await join('Bert', { variant: 99 });
    const st = b.state as { players: Map<string, { variant: number }> };
    await until(() => st.players?.size === 2);
    expect(st.players.get(String(slotOf(a)))!.variant).toBe(1);
    expect(st.players.get(String(slotOf(b)))!.variant).toBe(0);
    b.send('variant', 1);
    await until(() => st.players.get(String(slotOf(b)))!.variant === 1);
    a.send('variant', -3);
    await until(() => st.players.get(String(slotOf(a)))!.variant === 0);
    await leaveAll();
  });

  it('car hits walker → down, up after KNOCKDOWN_S', async () => {
    const a = await join('Anna'), b = await join('Bert');
    const wb = watch(b);
    const { x, z, h } = besideCar(2);
    teleport(a, x, z);
    await sleep(300);
    const pa = new Pilot(a);
    pa.press();
    await until(() => srv.room.sim.player(slotOf(a)).mode === 'drive');
    // B stands 12 m ahead of the car
    const carPose = srv.room.sim.cars.vehicle(testCar())!.pose();
    teleport(b, carPose.x + Math.sin(h) * 12, carPose.z + Math.cos(h) * 12);
    pa.input = { ...NEUTRAL_INPUT(0), forward: 1 };
    await until(() => wb.events.some((e) => e.t === 'knock'), 8000);
    pa.input = { ...NEUTRAL_INPUT(0), brake: true }; // stop before running him over again
    expect(wb.events).toContainEqual({ t: 'knock', slot: slotOf(b) });
    await until(() => wb.modeAt.some((m) => m.mode === 2) && wb.last!.own.mode !== 2, (KNOCKDOWN_S + 3) * 1000);
    const down = wb.modeAt.findIndex((m) => m.mode === 2);
    const downS = (wb.modeAt[down + 1]!.tick - wb.modeAt[down]!.tick) / 60;
    expect(Math.abs(downS - KNOCKDOWN_S)).toBeLessThanOrEqual(0.1 + 1 / 20); // ± 0.1 s, measured at 20 Hz resolution
    pa.stop();
    await leaveAll();
  }, 30_000);

  it('reconnect within the window keeps player and car', async () => {
    const a = await join('Anna');
    const { x, z } = besideCar(2);
    teleport(a, x, z);
    await sleep(300);
    const pa = new Pilot(a);
    pa.press();
    await until(() => srv.room.sim.player(slotOf(a)).mode === 'drive');
    pa.stop();
    const slot = slotOf(a), token = a.reconnectionToken;
    open.splice(open.indexOf(a), 1);
    hardClose(a);
    await sleep(1200);
    expect(srv.room.sim.player(slot).mode).toBe('drive');
    expect(srv.room.sim.cars.driverOf(testCar())).toBe(slot);
    const a2 = await client().reconnect(token);
    open.push(a2);
    const w = watch(a2);
    await until(() => !!w.last);
    expect(slotOf(a2)).toBe(slot);
    expect(w.last!.own.mode).toBe(1);
    expect(w.last!.own.carId).toBe(testCar());
    expect(srv.room.sim.cars.driverOf(testCar())).toBe(slot);
    await leaveAll();
  }, 20_000);

  it('after the window the player is gone and the car is free', async () => {
    const a = await join('Anna');
    const { x, z } = besideCar(2);
    teleport(a, x, z);
    await sleep(300);
    const pa = new Pilot(a);
    pa.press();
    await until(() => srv.room.sim.player(slotOf(a)).mode === 'drive');
    pa.stop();
    const slot = slotOf(a);
    open.splice(open.indexOf(a), 1);
    hardClose(a);
    await sleep(1500);
    expect(srv.room.sim.hasPlayer(slot)).toBe(true);
    await until(() => !srv.room.sim.hasPlayer(slot), 5000);
    expect(srv.room.sim.cars.driverOf(testCar())).toBeNull();
    await until(() => srv.room.clients.length === 0);
  }, 20_000);

  it('serves the built client next to the matchmaker', async () => {
    const r = await fetch(`http://127.0.0.1:${srv.port}/`);
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-cache');
    expect(await r.text()).toBe('<h1>nippes</h1>');
    expect((await fetch(`http://127.0.0.1:${srv.port}/missing.js`)).status).toBe(404);
  });

  it('/healthz reports players, tick p95, dropped steps and memory', async () => {
    await join('Anna');
    const r = await fetch(`http://127.0.0.1:${srv.port}/healthz`);
    expect(r.status).toBe(200);
    const h = (await r.json()) as { players: number; tickP95Ms: number; dropped: number; ticks: number; droppedTotal: number; rssMb: number };
    expect(h.players).toBe(1);
    expect((h as { version?: string }).version).toBe(SERVER_VERSION);
    expect(h.ticks).toBeGreaterThan(0);
    expect(Number.isInteger(h.droppedTotal)).toBe(true);
    expect(h.rssMb).toBeGreaterThan(10);
    expect(h.tickP95Ms).toBeGreaterThanOrEqual(0);
    expect(Number.isInteger(h.dropped)).toBe(true);
    await leaveAll();
  });

  it('/config.json answers { worldUrl: null } with no-cache', async () => {
    const r = await fetch(`http://127.0.0.1:${srv.port}/config.json`);
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-cache');
    expect(await r.json()).toEqual({ worldUrl: null });
  });

  it('/healthz carries worldHash (the hash of index.json) and worldPublished null', async () => {
    const h = (await (await fetch(`http://127.0.0.1:${srv.port}/healthz`)).json()) as { worldHash: string; worldPublished: boolean | null };
    expect(h.worldHash).toBe(hash);
    expect(h.worldHash).toBe(await hashOf(WORLD_INDEX_FILE));
    expect(h.worldPublished).toBeNull();
  });

  // Uses the shared server: a fixed weather is just room.setWeather() at startup (server.ts), and a second
  // startServer() reloads the whole world, which alone can take >20 s on a CI runner.
  it('syncs the weather through the room state', async () => {
    srv.room.setWeather(weatherPreset('snow')!);
    const c = await join('Anna');
    const w = () => c.state as unknown as { weather: { known: boolean; kind: string } };
    await until(() => w().weather?.known === true && w().weather.kind === 'snow');
    srv.room.setWeather(weatherPreset('rain')!);
    await until(() => w().weather.kind === 'rain');
    await leaveAll();
  });

  describe('chat', () => {
    const collect = (r: Room): ChatLineMsg[] => {
      const got: ChatLineMsg[] = [];
      r.onMessage('chat', (m: ChatLineMsg) => got.push(m));
      return got;
    };
    const slotOf = (r: Room) => srv.room.slotOf(r.sessionId)!;
    /** Moves B to `dx` metres east of A (a dev teleport: the ground there is loaded first); returns the real distance between the two. */
    const placeB = async (a: Room, b: Room, dx: number): Promise<number> => {
      const pa = srv.room.sim.player(slotOf(a)).pos;
      b.send('devTeleport', { x: pa.x + dx, z: pa.z });
      await until(() => Math.hypot(srv.room.sim.player(slotOf(b)).pos.x - pa.x - dx, srv.room.sim.player(slotOf(b)).pos.z - pa.z) < 1);
      const pb = srv.room.sim.player(slotOf(b)).pos;
      return Math.hypot(pb.x - pa.x, pb.z - pa.z);
    };

    it('world chat reaches everyone, sender included, with name and slot', async () => {
      const a = await join('Anna');
      const b = await join('Bert');
      const ga = collect(a), gb = collect(b);
      a.send('chat', { c: 'w', t: ' hallo ' });
      await until(() => ga.length === 1 && gb.length === 1);
      const line = { c: 'w', slot: slotOf(a), name: 'Anna', t: 'hallo' };
      expect(ga[0]).toEqual(line);
      expect(gb[0]).toEqual(line);
      await leaveAll();
    });

    it('say reaches players within 50 m, else the sender hears "unheard"', async () => {
      const a = await join('Anna');
      const b = await join('Bert');
      const ga = collect(a), gb = collect(b);
      expect(await placeB(a, b, 200)).toBeGreaterThan(100);
      a.send('chat', { c: 's', t: 'psst' });
      await until(() => ga.length === 2);
      expect(ga[0]).toMatchObject({ c: 's', t: 'psst' });
      expect(ga[1]).toEqual({ c: 'sys', slot: -1, name: '', t: CHAT_TEXTS.unheard });
      await sleep(200);
      expect(gb).toEqual([]);

      expect(await placeB(a, b, 10)).toBeLessThan(50);
      a.send('chat', { c: 's', t: 'hi' });
      await until(() => gb.length === 1 && ga.length === 3);
      expect(gb[0]).toMatchObject({ c: 's', name: 'Anna', t: 'hi' });
      await sleep(200);
      expect(ga).toHaveLength(3);
      await leaveAll();
    });

    it('an away player does not count as having heard a say line', async () => {
      const a = await join('Anna');
      const b = await join('Bert');
      const ga = collect(a);
      expect(await placeB(a, b, 10)).toBeLessThan(50);
      // B's seat is away (as after a dropped connection, inside the reconnect window)
      (srv.room as unknown as { seats: Map<string, { away: boolean }> }).seats.get(b.sessionId)!.away = true;
      a.send('chat', { c: 's', t: 'hallo?' });
      await until(() => ga.length === 2);
      expect(ga[1]).toEqual({ c: 'sys', slot: -1, name: '', t: CHAT_TEXTS.unheard });
      await leaveAll();
    });

    it('chat is throttled: 6th message gives one "slow" notice and no kick', async () => {
      const a = await join('Anna');
      const b = await join('Bert');
      const ga = collect(a);
      for (let i = 0; i < 8; i++) a.send('chat', { c: 'w', t: `m${i}` });
      await sleep(400);
      expect(ga.filter((m) => m.c === 'w')).toHaveLength(5);
      expect(ga.filter((m) => m.c === 'sys' && m.t === CHAT_TEXTS.slow)).toHaveLength(1);
      expect(srv.room.clients.length).toBe(2);
      void b;
      await leaveAll();
    });

    it('malformed or oversized-text chat does not kick', async () => {
      const a = await join('Anna');
      const b = await join('Bert');
      const ga = collect(a);
      a.send('chat', 'x');
      a.send('chat', { c: 'q', t: 'x' });
      a.send('chat', { c: 'w', t: '😀'.repeat(120) });
      await until(() => ga.length === 1);
      expect(new TextEncoder().encode(ga[0]!.t).length).toBeLessThanOrEqual(400);
      expect(srv.room.clients.length).toBe(2);
      void b;
      await leaveAll();
    });

    it('bad words are starred', async () => {
      const a = await join('Anna');
      const ga = collect(a);
      a.send('chat', { c: 'w', t: 'du Vollidiot' });
      await until(() => ga.length === 1);
      expect(ga[0]!.t).toBe('du *********');
      await leaveAll();
    });
  });

  // Last: the announced restart stays in the shared room's state.
  it('a fresh client sees restartTick 0 before any announcement', async () => {
    const c = await join('Anna');
    await until(() => (c.state as unknown as { weather?: unknown }).weather !== undefined); // first state arrived
    expect((c.state as unknown as { restartTick: unknown }).restartTick).toBe(0);
    await leaveAll();
  });

  it('announceRestart(60) sets restartTick about 3600 ticks ahead and a joining client sees it', async () => {
    srv.room.announceRestart(60);
    const c = await join('Anna');
    const s = () => c.state as unknown as { restartTick: number };
    await until(() => s().restartTick > 0);
    const ahead = s().restartTick - srv.room.sim.tick;
    expect(ahead).toBeGreaterThanOrEqual(3500);
    expect(ahead).toBeLessThanOrEqual(3600);
    await leaveAll();
  });
});
