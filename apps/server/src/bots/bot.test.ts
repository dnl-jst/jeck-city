import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeInputs, encodeSnapshot, MAX_INPUTS_PER_PACKET, TICK_HZ, type InputPacket, type PlayerInput } from '@nn/shared';
import { Bot, type BotOptions, type BotRoom } from './bot';

/** Records what a bot sends; handlers registered by the bot can be fed by the test. */
function fakeRoom() {
  const packets: { atMs: number; p: InputPacket }[] = [];
  const sent: { type: string; msg: unknown }[] = [];
  const handlers = new Map<string, (m: unknown) => void>();
  const room: BotRoom = {
    send: (type, msg) => { sent.push({ type, msg }); },
    sendBytes: (type, bytes) => {
      expect(type).toBe('i');
      const p = decodeInputs(bytes);
      expect(p).not.toBeNull();
      packets.push({ atMs: Date.now(), p: p! });
    },
    onMessage: (type, cb) => { handlers.set(type, cb as (m: unknown) => void); },
  };
  return { room, packets, sent, handlers };
}

const opts = (over: Partial<BotOptions> = {}): BotOptions => ({
  role: 'walk', seed: 7, home: { x: 0, z: 0 }, start: { x: 10, z: 5 }, vehicles: [], now: () => Date.now(), ...over,
});

describe('Bot', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('bot sends ≤ 20 packets/s of ≤ 3 inputs', () => {
    const { room, packets } = fakeRoom();
    const bot = new Bot(room, opts());
    const t0 = Date.now();
    bot.start();
    vi.advanceTimersByTime(10_000);
    bot.stop();

    expect(packets.length).toBeGreaterThan(0);
    for (const { p } of packets) {
      expect(p.inputs.length).toBeGreaterThanOrEqual(1);
      expect(p.inputs.length).toBeLessThanOrEqual(MAX_INPUTS_PER_PACKET);
    }
    // per second: at most 20 packets, about 60 inputs
    for (let s = 0; s < 10; s++) {
      const inSecond = packets.filter(({ atMs }) => atMs - t0 >= s * 1000 && atMs - t0 < (s + 1) * 1000);
      expect(inSecond.length).toBeLessThanOrEqual(20);
      const inputs = inSecond.reduce((n, { p }) => n + p.inputs.length, 0);
      expect(inputs).toBeGreaterThanOrEqual(TICK_HZ - 3);
      expect(inputs).toBeLessThanOrEqual(TICK_HZ);
    }
    // seqs follow on without gaps
    for (let i = 1; i < packets.length; i++) {
      const a = packets[i - 1]!.p, b = packets[i]!.p;
      expect(b.seq).toBe(a.seq + a.inputs.length);
    }
  });

  it('a late timer is caught up in packets of ≤ 3, the backlog beyond two packets is skipped', () => {
    let now = 0;
    const { room, packets } = fakeRoom();
    const bot = new Bot(room, opts({ now: () => now }));
    bot.start();
    now = 1000; // the event loop stalled for a second
    vi.advanceTimersByTime(50);
    bot.stop();
    expect(packets.length).toBe(2);
    expect(packets.every(({ p }) => p.inputs.length === MAX_INPUTS_PER_PACKET)).toBe(true);
  });

  it('teleports to its start, and the same seed gives the same inputs', () => {
    const run = () => {
      const { room, packets, sent } = fakeRoom();
      const bot = new Bot(room, opts({ seed: 42 }));
      bot.start();
      vi.advanceTimersByTime(20_000);
      bot.stop();
      return { inputs: packets.flatMap(({ p }) => p.inputs), sent };
    };
    const a = run(), b = run();
    expect(a.sent[0]).toEqual({ type: 'devTeleport', msg: { x: 10, z: 5 } });
    expect(a.inputs).toEqual(b.inputs);
    // a walker walks and picks new targets now and then
    expect(a.inputs.every((i) => i.forward === 1)).toBe(true);
    expect(new Set(a.inputs.map((i) => i.yaw.toFixed(3))).size).toBeGreaterThan(1);
  });

  it('a driver teleports next to a car and presses E until the snapshot says it drives', () => {
    const { room, packets, sent } = fakeRoom();
    const bot = new Bot(room, opts({ role: 'drive', vehicles: [{ x: 100, z: 50, heading: 0 }] }));
    bot.start();
    vi.advanceTimersByTime(3000);
    bot.stop();
    const tp = sent.find((s) => s.type === 'devTeleport')!.msg as { x: number; z: number };
    expect(Math.hypot(tp.x - 100, tp.z - 50)).toBeLessThan(3);
    const uses = packets.flatMap(({ p }) => p.inputs).filter((i) => i.use).length;
    expect(uses).toBeGreaterThanOrEqual(2);
  });

  it('counts received bytes per second', () => {
    let now = 0;
    const { room } = fakeRoom();
    const bot = new Bot(room, opts({ now: () => now }));
    bot.received(1000);
    now = 500;
    bot.received(500);
    now = 1200;
    bot.received(300);
    now = 3100;
    bot.received(10);
    expect(bot.bytesPerSecond()).toEqual([1500, 300, 0]);
  });

  describe('helicopter', () => {
    /** A snapshot: driving a car at (x, y, z) with heading h (forward = (sin h, cos h)), engine running. */
    const flying = (x: number, y: number, z: number, h: number) => encodeSnapshot({
      serverTick: 1, ackSeq: 0,
      own: {
        mode: 1, engine: 2, carId: 7, seat: 0, char: { x, y, z, vx: 0, vy: 0, vz: 0, grounded: false, downTicks: 0 },
        car: { x, y, z, qx: 0, qy: Math.sin(h / 2), qz: 0, qw: Math.cos(h / 2), vx: 0, vy: 0, vz: 0, ax: 0, ay: 0, az: 0, steer: 0 },
        bikeId: 0, fallTicks: 0, bike: null,
      },
      walkers: [], cars: [], riders: [], bikes: [], lamps: [], events: [],
    });
    const bounds = [{ x: -1000, z: -1000 }, { x: 1000, z: -1000 }, { x: 1000, z: 1000 }, { x: -1000, z: 1000 }];
    const heli = (over: Partial<BotOptions> = {}) => {
      const f = fakeRoom();
      const bot = new Bot(f.room, opts({ role: 'heli', vehicles: [{ x: 0, z: 0, heading: 0 }], bounds, ...over }));
      const feed = (x: number, y: number, z: number, h: number) => f.handlers.get('s')!(flying(x, y, z, h));
      const inputs = (): PlayerInput[] => f.packets.flatMap(({ p }) => p.inputs);
      return { ...f, bot, feed, inputs };
    };
    const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

    it('boards its helicopter like a car, climbs straight up first, then flies forward on a fixed course', () => {
      const h = heli();
      h.bot.start();
      vi.advanceTimersByTime(1000);
      const tp = h.sent.find((s) => s.type === 'devTeleport')!.msg as { x: number; z: number };
      expect(Math.hypot(tp.x, tp.z)).toBeCloseTo(2.2, 5);
      expect(h.inputs().some((i) => i.use)).toBe(true);
      h.feed(0, 10, 0, 0); // aboard, on its skids
      vi.advanceTimersByTime(1000);
      const n0 = h.inputs().length;
      h.feed(0, 10, 0, 0);
      vi.advanceTimersByTime(1000);
      const climbing = h.inputs().slice(n0);
      expect(climbing.every((i) => i.brake && i.forward === 0 && !i.run && !i.use)).toBe(true); // brake = climb
      expect(h.bot.flew).toBe(false);
      const course = h.bot.course!;
      expect(course).not.toBeNull();
      h.feed(0, 150, 0, course); // high up, facing its course
      vi.advanceTimersByTime(1000);
      const n1 = h.inputs().length;
      vi.advanceTimersByTime(1000);
      const cruising = h.inputs().slice(n1);
      expect(cruising.every((i) => i.forward === 1 && !i.brake && Math.abs(i.right) < 1e-9)).toBe(true);
      expect(h.bot.flew).toBe(true);
      expect(h.bot.airborne).toBe(true);
      expect(h.bot.course).toBe(course); // a straight line
      h.feed(30 * Math.sin(course), 150, 30 * Math.cos(course), course);
      vi.advanceTimersByTime(100);
      expect(h.bot.airDistance).toBeCloseTo(30, 3);
      expect(h.bot.turns).toBe(0);
    });

    it('a pilot who lost the seat climbs again from where it boards next', () => {
      const h = heli();
      const walking = (y: number) => encodeSnapshot({
        serverTick: 1, ackSeq: 0,
        own: { mode: 0, engine: 0, carId: 0, seat: 0, char: { x: 0, y, z: 0, vx: 0, vy: 0, vz: 0, grounded: true, downTicks: 0 }, car: null, bikeId: 0, fallTicks: 0, bike: null },
        walkers: [], cars: [], riders: [], bikes: [], lamps: [], events: [],
      });
      h.bot.start();
      h.feed(0, 10, 0, 0);
      vi.advanceTimersByTime(1000);
      h.feed(0, 150, 0, 0); // cruising, 140 m above where it boarded
      vi.advanceTimersByTime(500);
      h.handlers.get('s')!(walking(200)); // out of its seat (on a roof, say)
      vi.advanceTimersByTime(500);
      h.feed(0, 200, 0, 0); // aboard again, 190 m above the first boarding
      vi.advanceTimersByTime(1000);
      const n = h.inputs().length;
      vi.advanceTimersByTime(500);
      expect(h.inputs().slice(n).every((i) => i.brake && i.forward === 0)).toBe(true); // climbing from 200 m
      expect(h.bot.airborne).toBe(false);
    });

    it('steers towards its course (right > 0 turns the heading down) and turns back at the boundary', () => {
      const h = heli();
      h.bot.start();
      h.feed(0, 10, 0, 0);
      vi.advanceTimersByTime(500);
      h.feed(0, 150, 0, 0);
      vi.advanceTimersByTime(500);
      // near the north edge, its course out of the boundary: a new course pointing inwards
      h.feed(0, 150, 900, 0);
      h.bot.course = 0.1; // (a course towards the edge)
      vi.advanceTimersByTime(500);
      const c1 = h.bot.course!;
      expect(Math.cos(c1) * (0 - 900)).toBeGreaterThan(0); // points back towards the centre (−z)
      expect(h.bot.turns).toBe(1);
      // facing away: steering towards the course, sign as the flight model wants (yaw rate = −right)
      const n = h.inputs().length;
      vi.advanceTimersByTime(500);
      const err = wrap(c1 - 0);
      for (const i of h.inputs().slice(n)) expect(Math.sign(i.right)).toBe(-Math.sign(err));
    });
  });
});