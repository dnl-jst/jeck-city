import { performance } from 'node:perf_hooks';
import { CloseCode, Room, ServerError, type AuthContext, type Client, type RoomException, type RoomMethodName } from 'colyseus';
import {
  censorChat, CHARACTER_VARIANTS, CHAT_TEXTS, checkChat, checkName, decodeInputs, dedupeName, encodeSnapshot, FixedStepper, Interest, MAX_MESSAGE_BYTES,
  parseChatSend, parseStationId, PROTOCOL_VERSION, SAY_RANGE_M, SNAPSHOT_EVERY, snapshotFor, snapshotRound, TICK_HZ, WorldSim,
  type ChatLineMsg, type PlayerId, type PlayerInput, type SimEvent, type SnapshotRound, type TiledWorldSource, type Weather,
} from '@nn/shared';
import { ChatThrottle } from './chat';
import type { Config } from './config';
import { LagLine } from './fake-lag';
import { TickStats, type Health } from './health';
import { InputQueue } from './inputs';
import { JoinLimiter } from './join-limit';
import { ipHash, log } from './log';
import { memoryStats } from './memory';
import { syncObjects } from './slow-sync';
import { NippesState, PlayerState } from './state';
import { SERVER_VERSION } from './version';

/** Metres a player moves before the coarse map position in the slow state is rewritten. */
const MAP_POS_STEP = 4;

/** What the room is built from: the tile world (manifest and checked tile source). */
export type RoomDeps = { cfg: Config; world: TiledWorldSource; worldHash: string };

/** Close code for a client that broke the protocol (unknown or oversized message). */
export const CLOSE_PROTOCOL = 4400;
/** Fixed steps run per wall-clock tick at most; any further backlog is dropped (and logged). */
const MAX_CATCH_UP = 3;
/** At most one tick-overrun warning per this many ms. */
const OVERRUN_WARN_MS = 10_000;
/** Longest name string looked at; longer ones are rejected without normalising them. */
const MAX_RAW_NAME = 100;
/** Building the world gives the event loop a turn whenever it has run this long (ms): /healthz and signals answer during the load (NN_ACTIVE=all). */
const LOAD_SLICE_MS = 20;
/**
 * ms per tick for loading chunks nobody stands in yet (the want ring, a join or teleport target) and dropping those
 * nobody is near: built a collision piece at a time (each ≤ 1 ms on world-s2), so a tick spends at most this plus one
 * piece or one chunk's completion on it. The need ring of every player is loaded at once regardless (TiledWorld's Pace).
 */
export const LOAD_BUDGET_MS = 3;
/**
 * ms a join or dev teleport waits for the ground around its spot (NippesRoom.groundWaitMs). A tile that fails rejects the
 * wait at once (retried later: 1, 3, then every 10 s); this only ends a read that never settles (a stalled disk or
 * mount). Above the client's own tile timeout (20 s): a join slower than that is not worth waiting for.
 */
export const GROUND_WAIT_MS = 30_000;
/** Messages per second before Colyseus drops a client: inputs come at 60 Hz, radio and pings rarely. */
const MAX_MESSAGES_PER_S = 5 * TICK_HZ;

const MODE = { walk: 0, drive: 1, down: 2, ride: 3, sit: 4 } as const;

type Auth = { name: string; ipHash: string; variant: number };
type Seat = {
  slot: PlayerId; name: string; ipHash: string; queue: InputQueue; kicked: boolean;
  client: Client;
  /** Snapshot interest set of this client. */
  interest: Interest;
  /** Connection lost, inside the reconnect window: neutral input, no snapshots. */
  away: boolean;
  /** Fake lag (dev) per direction; null when off. */
  lagIn: LagLine | null;
  lagOut: LagLine | null;
  chat: ChatThrottle;
  /** Dev teleports asked for so far: of two whose tiles are still loading, only the later one moves the figure. */
  teleports: number;
};

/** Byte size of a raw ws 'message' payload (Buffer, ArrayBuffer or fragments). */
function rawSize(data: unknown): number {
  if (Array.isArray(data)) return data.reduce((n: number, b: { byteLength: number }) => n + b.byteLength, 0);
  return (data as { byteLength?: number }).byteLength ?? 0;
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
/** An untrusted character variant: an index into CHARACTER_VARIANTS, anything else is the first one. */
const parseVariant = (v: unknown): number => (Number.isInteger(v) && (v as number) >= 0 && (v as number) < CHARACTER_VARIANTS.length ? (v as number) : 0);

/** A join's or teleport's ground did not come within NippesRoom.groundWaitMs. */
class GroundTimeout extends Error {}

/**
 * The one room, 'nippes': the authoritative WorldSim at 60 Hz, one input queue per player, join checks
 * (version, name, rate) and the slow schema state. Built through nippesRoom(deps).
 */
export abstract class NippesRoom extends Room<{ state: NippesState }> {
  protected abstract readonly deps: RoomDeps;
  sim!: WorldSim;
  /** Fixed steps dropped because the wall clock ran ahead (total since start). */
  droppedSteps = 0;
  private readonly seats = new Map<string, Seat>();
  private readonly stepper = new FixedStepper(1 / TICK_HZ, MAX_CATCH_UP);
  private joins!: JoinLimiter;
  private unwarnedDrops = 0;
  private lastWarnMs = -Infinity;
  private lastTickMs: number | null = null;
  private readonly stats = new TickStats();
  /** Sim events of the last SNAPSHOT_EVERY ticks, by tick % SNAPSHOT_EVERY: a client's snapshot gets all of them. */
  private readonly recentEvents: SimEvent[][] = Array.from({ length: SNAPSHOT_EVERY }, () => []);
  /** Whether this wall-clock tick has run its paced loading (stepOnce: once per advance). */
  private loaded = false;
  /** Where a join or teleport waits for the ground (kept loaded with the players' surroundings until placed there). */
  private readonly pending = new Set<{ x: number; z: number }>();
  /** How long a join or teleport waits for its ground (GROUND_WAIT_MS; tests shorten it). */
  groundWaitMs = GROUND_WAIT_MS;

  async onCreate(): Promise<void> {
    const { cfg, world } = this.deps;
    this.maxClients = cfg.maxPlayers;
    this.autoDispose = false;
    this.maxMessagesPerSecond = MAX_MESSAGES_PER_S;
    this.joins = new JoinLimiter(cfg.joinPerMin);
    this.setState(new NippesState());
    const t0 = performance.now();
    // 'players': no tile now, the chunks come and go with the players (every tick, see stepOnce); 'all': every tile
    // now, none dropped later (as before the server loaded by players)
    this.sim = await WorldSim.create(world, { active: cfg.active, sliceMs: LOAD_SLICE_MS, startEmpty: true });
    // (once per failure period: retries that fail again stay quiet; see TiledWorld.RETRY_MS)
    this.sim.tiled.onFail = (key, err) => log('warn', 'tile failed', { key, error: String(err) });
    this.sim.tiled.onRecover = (key) => log('info', 'tile loaded after failing', { key });
    log('info', 'world loaded', {
      active: cfg.active, chunks: this.sim.tiled.dir.chunks.length, tiles: this.sim.tiled.keys().length,
      loadMs: Math.round(performance.now() - t0), rssMb: Math.round(process.memoryUsage.rss() / 2 ** 20),
    });

    this.onMessageBytes('i', (client, bytes: Uint8Array) => {
      const seat = this.seatOf(client);
      if (!seat) return;
      this.inbound(seat, () => {
        const p = decodeInputs(bytes);
        if (p) seat.queue.push(p, performance.now());
      });
    });
    this.onMessage('radio', (client, msg: unknown) => {
      const seat = this.seatOf(client);
      if (seat) this.inbound(seat, () => this.sim.setRadio(seat.slot, parseStationId(msg)));
    });
    this.onMessage('chat', (client, msg: unknown) => {
      const seat = this.seatOf(client);
      if (seat) this.inbound(seat, () => this.routeChat(seat, msg));
    });
    this.onMessage('devTeleport', (client, msg: unknown) => {
      const seat = this.seatOf(client);
      if (!seat || !cfg.dev) return;
      const { x, z } = (msg ?? {}) as { x?: unknown; z?: unknown };
      // (a bike they rode rolls out there, a car they drove stays with the engine off)
      if (!finite(x) || !finite(z)) return;
      // a fresh figure at (x, z); a car they drove stays there with the engine off
      // (teleport catches its own errors; the catch here only keeps any rejection from being unhandled)
      this.inbound(seat, () => void this.teleport(seat, x, z).catch((e: unknown) => log('error', 'teleport failed', { slot: seat.slot, error: String(e) })));
    });
    this.onMessage('variant', (client, msg: unknown) => {
      const seat = this.seatOf(client);
      const e = seat && this.state.players.get(String(seat.slot));
      if (e) e.variant = parseVariant(msg);
    });
    this.onMessage('*', (client, type: string | number) => this.kick(client, `unknown message ${String(type).slice(0, 32)}`));

    this.setTimestep(() => this.advance(), 1000 / TICK_HZ);
    log('info', 'room created', { maxPlayers: cfg.maxPlayers, cars: this.sim.cars.count, lamps: this.sim.props.count, dev: cfg.dev });
  }

  onUnhandledMessage(client: Client, type: string | number): void {
    this.kick(client, `unhandled request ${String(type).slice(0, 32)}`);
  }

  onAuth(_client: Client, options: unknown, ctx: AuthContext): Auth {
    const hash = ipHash(ctx.ip);
    if (!this.joins.allow(hash, Date.now())) {
      log('info', 'join rejected', { ipHash: hash, reason: 'rate' });
      throw new ServerError(429, 'rate');
    }
    const o = (options ?? {}) as { name?: unknown; protocolVersion?: unknown; worldHash?: unknown; variant?: unknown };
    if (o.protocolVersion !== PROTOCOL_VERSION || o.worldHash !== this.deps.worldHash) {
      log('info', 'join rejected', { ipHash: hash, reason: 'version' });
      throw new ServerError(409, 'version');
    }
    const raw = typeof o.name === 'string' && o.name.length <= MAX_RAW_NAME ? o.name : '';
    const r = checkName(raw);
    if (!r.ok) {
      log('info', 'join rejected', { ipHash: hash, reason: r.error });
      throw new ServerError(400, r.error);
    }
    return { name: r.name, ipHash: hash, variant: parseVariant(o.variant) };
  }

  async onJoin(client: Client, _options: unknown, auth: Auth): Promise<void> {
    // the ground around the spawn first (the ticks load it; at once while every tile is loaded); slot and figure after
    // it, in one go. A client that went away meanwhile is removed again by Colyseus (onDrop after this resolves). Ground
    // that does not come within groundWaitMs rejects the join (503).
    const releases: (() => void)[] = [];
    try {
      releases.push(await this.holdGround(this.sim.spawn));
      // and around the spot the figure will be put on (up to SPAWN_MAX_DIST from the spawn: its ring can need more)
      let spot = this.sim.spawnSpot();
      while (!this.sim.tiled.ready([spot])) {
        releases.push(await this.holdGround(spot));
        spot = this.sim.spawnSpot();
      }
      // (exactly the spot whose ring was awaited: placed there, not looked for again)
      this.seatAt(client, auth, spot);
    } catch (e) {
      if (!(e instanceof GroundTimeout)) throw e;
      log('warn', 'join rejected', { ipHash: auth.ipHash, reason: e.message });
      // (the client shows its join error and tries again)
      throw new ServerError(503, e.message);
    } finally {
      for (const r of releases) r();
    }
  }

  /**
   * Waits (through the ticks' loading) until the need ring around `p` is there; keeps it loaded until release() is called.
   * Rejects (nothing kept) if a tile there fails, or with a GroundTimeout after groundWaitMs.
   */
  private async holdGround(p: { x: number; z: number }): Promise<() => void> {
    const held = { x: p.x, z: p.z }, give = new AbortController(), ms = this.groundWaitMs;
    const timer = setTimeout(() => give.abort(new GroundTimeout(`ground not loaded in time (${ms / 1000} s) at ${Math.round(p.x)}, ${Math.round(p.z)}`)), ms);
    this.pending.add(held);
    try {
      await this.sim.readyAround([held], give.signal);
    } catch (e) {
      this.pending.delete(held);
      throw e;
    } finally {
      clearTimeout(timer);
    }
    return () => this.pending.delete(held);
  }

  /** A slot, a figure at `spot` (WorldSim.spawnSpot, its ground loaded) and the seat for a client that joined. */
  private seatAt(client: Client, auth: Auth, spot: { x: number; z: number }): void {
    const used = new Set([...this.seats.values()].map((s) => s.slot));
    let slot = 0;
    while (used.has(slot)) slot++;
    if (slot >= this.deps.cfg.maxPlayers) throw new ServerError(503, 'full');
    const name = dedupeName(auth.name, [...this.seats.values()].map((s) => s.name));

    this.sim.addPlayer(slot, spot);
    const lag = this.deps.cfg.fakeLag;
    const seat: Seat = {
      slot, name, ipHash: auth.ipHash, queue: new InputQueue(this.sim.player(slot).yaw), kicked: false, client,
      interest: new Interest(), away: false, lagIn: lag && new LagLine(lag), lagOut: lag && new LagLine(lag),
      chat: new ChatThrottle(), teleports: 0,
    };
    this.seats.set(client.sessionId, seat);
    const start = this.sim.player(slot).pos;
    this.state.players.set(String(slot), new PlayerState({
      slot, name, mode: MODE.walk, carId: -1, seat: -1, bikeId: -1, variant: auth.variant, mapX: Math.round(start.x), mapZ: Math.round(start.z),
    }));
    this.watchMessageSize(client);
    client.send('welcome', { slot, name, devMode: this.deps.cfg.dev, tick: this.sim.tick, transitEpoch: this.sim.transitEpoch, version: SERVER_VERSION });
    log('info', 'join', { slot, name, ipHash: auth.ipHash, players: this.seats.size });
  }

  /**
   * devTeleport: the chunks around (x, z) first (loaded by the ticks; at once while every tile is loaded), then a fresh
   * figure there. A seat gone or kicked meanwhile is not moved, nor one that asked for a later teleport; a spot without
   * terrain (WorldSim.canPlace, asked once the chunks are there) is ignored, logged. Never rejects, and never leaves the
   * seat without a figure.
   */
  private async teleport(seat: Seat, x: number, z: number): Promise<void> {
    const n = ++seat.teleports;
    let release: () => void;
    try {
      release = await this.holdGround({ x, z });
    } catch (e) {
      // (a tile failed, or the ground did not come within groundWaitMs: the teleport is dropped)
      log('warn', 'teleport: tiles not loaded', { slot: seat.slot, error: String(e) });
      return;
    }
    try {
      this.moveTo(seat, n, x, z);
    } finally {
      release();
    }
  }

  /** The teleport's move, once the ground at (x, z) is there (see teleport). */
  private moveTo(seat: Seat, n: number, x: number, z: number): void {
    if (this.seats.get(seat.client.sessionId) !== seat || seat.kicked || seat.teleports !== n) return;
    // decided before the figure leaves (addPlayer there would throw, and the seat would be left without a player)
    if (!this.sim.canPlace(x, z)) {
      log('warn', 'teleport: no ground there', { slot: seat.slot, x: Math.round(x), z: Math.round(z) });
      return;
    }
    const back = this.sim.player(seat.slot).pos;
    try {
      this.sim.removePlayer(seat.slot);
      this.sim.addPlayer(seat.slot, { x, z });
    } catch (e) {
      log('error', 'teleport failed', { slot: seat.slot, error: String(e) });
      // never a seat without a figure (syncState and the snapshots ask for it every tick): back where it stood
      try {
        if (!this.sim.hasPlayer(seat.slot)) this.sim.addPlayer(seat.slot, back);
      } catch (e2) {
        log('error', 'teleport: could not put the figure back', { slot: seat.slot, error: String(e2) });
      }
    }
  }

  /** The connection broke without a goodbye: the figure (and car) stay for cfg.reconnectS, with neutral input. */
  onDrop(client: Client, code?: number): void {
    const seat = this.seats.get(client.sessionId);
    if (!seat) return;
    // no second chance after a protocol violation (kicked, oversized frame, Colyseus message-rate cut)
    if (seat.kicked || code === CloseCode.WITH_ERROR) return this.removeSeat(client, code);
    seat.away = true;
    log('info', 'drop', { slot: seat.slot, ipHash: seat.ipHash, code });
    this.allowReconnection(client, this.deps.cfg.reconnectS).catch(() => undefined); // onLeave follows when it runs out
  }

  onReconnect(client: Client): void {
    const seat = this.seats.get(client.sessionId);
    if (!seat) return;
    seat.client = client; // a new Client object for the new connection
    seat.away = false;
    seat.interest = new Interest(); // the new connection knows nothing yet
    this.watchMessageSize(client);
    this.outbound(seat, () => client.send('welcome', { slot: seat.slot, name: seat.name, devMode: this.deps.cfg.dev, tick: this.sim.tick, transitEpoch: this.sim.transitEpoch, version: SERVER_VERSION }));
    log('info', 'reconnect', { slot: seat.slot, name: seat.name, ipHash: seat.ipHash });
  }

  onLeave(client: Client, code?: number): void {
    this.removeSeat(client, code);
  }

  /** The figure goes away, a car it drove stays behind (engine off) and the slot is free again. */
  private removeSeat(client: Client, code?: number): void {
    const seat = this.seats.get(client.sessionId);
    if (!seat) return;
    this.seats.delete(client.sessionId);
    seat.lagIn?.cancel();
    seat.lagOut?.cancel();
    this.sim.removePlayer(seat.slot);
    this.state.players.delete(String(seat.slot));
    log('info', 'leave', { slot: seat.slot, name: seat.name, ipHash: seat.ipHash, code, players: this.seats.size });
  }

  /** Errors thrown in room hooks, message handlers and the tick: logged, the room keeps running. */
  onUncaughtException(error: RoomException, methodName: RoomMethodName): void {
    if (error.cause instanceof ServerError) return; // a deliberate rejection (onAuth/onJoin), already logged
    log('error', 'uncaught exception', { method: methodName, error: String(error), stack: error.stack });
  }

  /** Publishes a new weather to everyone (only changed fields travel). */
  setWeather(w: Weather): void {
    Object.assign(this.state.weather, w);
  }

  /** Announces a restart in `seconds` to everyone (state.restartTick). */
  announceRestart(seconds: number): void {
    this.state.restartTick = this.sim.tick + seconds * TICK_HZ;
  }

  /** Players holding a seat (including those within their reconnect window). */
  playerCount(): number {
    return this.seats.size;
  }

  /** Test and diagnostics access: the input queue / slot of a session. */
  queueOf(sessionId: string): InputQueue | undefined {
    return this.seats.get(sessionId)?.queue;
  }

  slotOf(sessionId: string): PlayerId | undefined {
    return this.seats.get(sessionId)?.slot;
  }

  /**
   * /healthz: connected players, p95 tick time and dropped steps over the last 600 ticks, plus the totals since start
   * (ticks run, steps dropped), the process' resident memory and the loaded chunks.
   */
  health(): Health & ReturnType<typeof memoryStats> & {
    ticks: number; droppedTotal: number; rssMb: number; version: string; worldHash: string; chunks: number; needLoads: number; failing: number; held: number; stateCars: number; stateBikes: number; stateLamps: number;
  } {
    return {
      version: SERVER_VERSION, worldHash: this.deps.worldHash,
      ...this.stats.health(this.seats.size), ticks: this.sim.tick, droppedTotal: this.droppedSteps,
      rssMb: Math.round(process.memoryUsage.rss() / 2 ** 20),
      // loaded chunks; the chunks of a player's need ring that a tick had to load itself (0 while the want ring keeps
      // ahead); chunks failing now (waiting for a retry); players held because their ring misses one
      chunks: this.sim.tiled.keys().length, needLoads: this.sim.tiled.stats.needBuilds, failing: this.sim.tiled.failing(),
      held: [...this.sim.players()].filter((id) => this.sim.isHeld(id)).length,
      // the room state's object entries (displaced cars and bikes, lying lamps: what every client receives)
      stateCars: this.state.cars.size, stateBikes: this.state.bikes.size, stateLamps: this.state.lamps.size,
      // where the memory is: V8 heap, outside it, array buffers, Rapier's WebAssembly memory (only grows)
      ...memoryStats(),
    };
  }

  /** Validates, throttles and censors a chat message, then delivers it (world: everyone, say: within SAY_RANGE_M). */
  private routeChat(seat: Seat, msg: unknown): void {
    const send = parseChatSend(msg);
    if (!send) return;
    const checked = checkChat(send.t);
    if (!checked.ok) return;
    const verdict = seat.chat.take(Date.now());
    if (verdict === 'drop') return;
    const deliver = (to: Seat, line: ChatLineMsg) => this.outbound(to, () => to.client.send('chat', line));
    if (verdict === 'warn') {
      deliver(seat, { c: 'sys', slot: -1, name: '', t: CHAT_TEXTS.slow });
      return;
    }
    const line: ChatLineMsg = { c: send.c, slot: seat.slot, name: seat.name, t: censorChat(checked.text) };
    let heard = 0;
    const from = this.sim.player(seat.slot).pos;
    for (const to of this.seats.values()) {
      if (send.c === 's') {
        const p = this.sim.player(to.slot).pos;
        if (Math.hypot(p.x - from.x, p.z - from.z) > SAY_RANGE_M) continue;
      }
      if (to !== seat && !to.away && !to.kicked) heard++;
      deliver(to, line);
    }
    if (send.c === 's' && heard === 0) deliver(seat, { c: 'sys', slot: -1, name: '', t: CHAT_TEXTS.unheard });
    log('info', 'chat', { slot: seat.slot, channel: send.c, len: [...checked.text].length });
  }

  /** Runs `action` now, or after the simulated inbound lag (dev). Order per client is kept. */
  private inbound(seat: Seat, action: () => void): void {
    if (seat.lagIn) seat.lagIn.push(() => { if (this.seats.get(seat.client.sessionId) === seat) action(); });
    else action();
  }

  /** Sends now, or after the simulated outbound lag (dev). Nothing is sent while the client is away. */
  private outbound(seat: Seat, action: () => void): void {
    if (seat.away) return;
    if (seat.lagOut) seat.lagOut.push(() => { if (this.seats.get(seat.client.sessionId) === seat && !seat.away) action(); });
    else action();
  }

  /** Disconnects clients sending oversized raw messages. Registered before Colyseus' own listener, so it sees every message first. */
  private watchMessageSize(client: Client): void {
    client.ref.on('message', (data: unknown) => {
      if (rawSize(data) > MAX_MESSAGE_BYTES) this.kick(client, 'oversized message');
    });
    // a frame beyond the transport's payload limit closes the socket as 1006, like a dead network: tell them apart here
    client.ref.on('error', (e: { code?: string }) => {
      const seat = this.seats.get(client.sessionId);
      if (seat && e?.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') seat.kicked = true;
    });
  }

  private seatOf(client: Client): Seat | undefined {
    const seat = this.seats.get(client.sessionId);
    return seat && !seat.kicked ? seat : undefined;
  }

  /** Disconnects a client that broke the protocol; its later messages are ignored. */
  private kick(client: Client, reason: string): void {
    const seat = this.seats.get(client.sessionId);
    if (seat?.kicked) return;
    if (seat) seat.kicked = true;
    log('warn', 'kick', { slot: seat?.slot, ipHash: seat?.ipHash, reason });
    client.leave(CLOSE_PROTOCOL);
  }

  /** Wall-clock tick: as many fixed steps as are due (at most MAX_CATCH_UP; the rest is dropped and logged). */
  private advance(): void {
    // own clock: Colyseus' first delta spans the room's (slow) creation and would show up as a dropped backlog
    const now = performance.now();
    const dt = this.lastTickMs === null ? 0 : (now - this.lastTickMs) / 1000;
    this.lastTickMs = now;
    const step = this.stepper.step;
    const due = Number.isFinite(dt) && dt > 0 ? Math.floor((this.stepper.alpha * step + dt) / step + 1e-9) : 0;
    this.loaded = false;
    const ran = this.stepper.advance(dt, () => this.stepOnce());
    const dropped = Math.max(0, due - ran);
    this.stats.drop(dropped);
    this.droppedSteps += dropped;
    this.unwarnedDrops += dropped;
    if (this.unwarnedDrops > 0 && now - this.lastWarnMs >= OVERRUN_WARN_MS) {
      log('warn', 'tick overrun: steps dropped', { dropped: this.unwarnedDrops, total: this.droppedSteps });
      this.unwarnedDrops = 0;
      this.lastWarnMs = now;
    }
  }

  private stepOnce(): void {
    // inputs apply in arrival order (of two players pressing E at one car, the first to reach the server gets it)
    const seats = [...this.seats.values()].sort((a, b) => a.queue.headArrival - b.queue.headArrival || a.slot - b.slot);
    const inputs = new Map<PlayerId, PlayerInput>();
    for (const s of seats) inputs.set(s.slot, s.queue.next());
    const t0 = performance.now();
    // the chunks around the players (their need rings now, the rest within the budget), joins' and teleports' targets:
    // once per wall-clock tick, however many steps catch up in it (a late turn does not load three times)
    if (!this.loaded) {
      this.loaded = true;
      this.sim.updateAround([...this.pending], LOAD_BUDGET_MS, true);
    }
    const events = this.sim.step(inputs);
    const phase = this.sim.tick % SNAPSHOT_EVERY;
    this.recentEvents[phase] = events;
    if (phase === 0) this.syncState();
    this.sendSnapshots(phase);
    this.stats.record(performance.now() - t0);
  }

  /**
   * Snapshots for the clients whose turn it is: every client gets one each SNAPSHOT_EVERY ticks, in the tick phase
   * slot % SNAPSHOT_EVERY, so the work is spread over all ticks. Its own state in full, the rest within its interest
   * set, and the events of the ticks since its last snapshot.
   */
  private sendSnapshots(phase: number): void {
    let round: SnapshotRound | null = null;
    for (const seat of this.seats.values()) {
      if (seat.away || seat.slot % SNAPSHOT_EVERY !== phase) continue;
      round ??= snapshotRound(this.sim, this.eventsSince(phase), (id) => id);
      const snap = snapshotFor(round, this.sim, seat.slot, seat.interest, seat.queue.ackSeq);
      const bytes = encodeSnapshot(snap);
      this.outbound(seat, () => seat.client.sendBytes('s', bytes));
    }
  }

  /** The events of the last SNAPSHOT_EVERY ticks in order, the current tick (phase `phase`) last. */
  private eventsSince(phase: number): SimEvent[] {
    const out: SimEvent[] = [];
    for (let k = 1; k <= SNAPSHOT_EVERY; k++) out.push(...this.recentEvents[(phase + k) % SNAPSHOT_EVERY]!);
    return out;
  }

  /**
   * Mirrors players, moved or driven cars, moved or ridden bikes and lying lamps into the schema state (the objects:
   * syncObjects, over the displaced and changed ones only).
   */
  private syncState(): void {
    const { sim, state } = this;
    for (const seat of this.seats.values()) {
      const p = sim.player(seat.slot);
      const e = state.players.get(String(seat.slot));
      if (!e) continue;
      if (e.mode !== MODE[p.mode]) e.mode = MODE[p.mode];
      // the car driven, or the one ridden along in (then with the seat)
      const carId = p.carId ?? p.pass?.car ?? -1, place = p.carId !== null ? 0 : p.pass?.seat ?? -1;
      if (e.carId !== carId) e.carId = carId;
      if (e.seat !== place) e.seat = place;
      const bikeId = p.bikeId ?? -1;
      if (e.bikeId !== bikeId) e.bikeId = bikeId;
      if (Math.abs(p.pos.x - e.mapX) >= MAP_POS_STEP || Math.abs(p.pos.z - e.mapZ) >= MAP_POS_STEP) {
        e.mapX = Math.round(p.pos.x);
        e.mapZ = Math.round(p.pos.z);
      }
    }

    syncObjects(sim, state);
  }
}

/** The room class for defineRoom: bound to `deps`, and only one instance may exist (clients cannot create more). */
export function nippesRoom(deps: RoomDeps): new () => NippesRoom {
  let live = false;
  return class extends NippesRoom {
    protected readonly deps = deps;

    override async onCreate(): Promise<void> {
      if (live) throw new ServerError(403, 'there is only one room');
      live = true;
      await super.onCreate();
    }

    onDispose(): void {
      live = false;
    }
  };
}
