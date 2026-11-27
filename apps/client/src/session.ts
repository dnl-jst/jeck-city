import type { RemoteCarInfo } from './remote/remote-players';
import {
  FixedStepper, TUNING, type PlayerId, type PlayerInput, type SimEvent, type SnapshotCar, type SnapshotRider, type SnapshotWalker, type StationId,
  type Weather, type WorldSim,
} from '@nn/shared';

/**
 * Where the game's world comes from: a WorldSim the client steps (offline) or, later, one that follows a server.
 * Game renders `sim` and feeds the local player's input in through frame().
 */
export interface Session {
  readonly sim: WorldSim;
  readonly me: PlayerId;
  /**
   * Adds dt seconds of frame time and runs the fixed steps due. `input.use`, `input.jump` and `input.bell` mean
   * "pressed since the last frame": they reach the sim as a one-tick pulse in the next step. radioCmd: the station to set in the own car
   * (undefined = unchanged). Returns the events of all steps run.
   */
  frame(dt: number, input: PlayerInput, radioCmd?: StationId | null): SimEvent[];
  /** Fraction (0..1) of a step accumulated since the last one: blend previous → current state by it. */
  readonly alpha: number;
  /** Fixed steps run so far. */
  readonly steps: number;
  /** Called after every fixed step (to sample states for interpolation). */
  onStep: (() => void) | null;
  /**
   * Called when a server correction replaced the own state between steps (online only): the samples of the last step
   * are moved along with it, renderOffset() keeps the rendered pose where it was.
   */
  onCorrection: (() => void) | null;
  /** Added to the own figure's / car's rendered pose: position (m) and a rotation applied on top (online: a fading correction). */
  renderOffset(): RenderOffset;
  /** Online only: other players (on foot, driving, riding), cars and names as of this frame. */
  remote?(): { walkers: ReadonlyMap<string, SnapshotWalker>; cars: ReadonlyMap<string, SnapshotCar>; riders: ReadonlyMap<string, SnapshotRider> };
  /** Online only: the server tick remote() is sampled at (trains are placed by the tick: where a remote passenger's train was then). */
  readonly remoteTick?: number;
  /**
   * While the local player drives: where another player (slot) stands on the own car's roof, in the car's frame (from
   * the newest snapshot, where both are of one server tick); null if they are not on it.
   */
  onOwnRoof?(slot: number): { x: number; y: number; z: number } | null;
  roster?(): { names: ReadonlyMap<number, string>; variants: ReadonlyMap<number, number>; cars: ReadonlyMap<number, RemoteCarInfo>; /** car → slot per seat (0 the driver). */ seats?: ReadonlyMap<number, readonly (number | undefined)[]> };
  /** Online only: the city's weather, or null until the server has real data. */
  weather?(): Weather | null;
  /** Online only: the own character variant (index into CHARACTER_VARIANTS) changed. */
  setVariant?(v: number): void;
}

/** Position offset and rotation offset (quaternion, applied before the pose's own rotation). */
export type RenderOffset = { x: number; y: number; z: number; qx: number; qy: number; qz: number; qw: number };
const NO_OFFSET: RenderOffset = Object.freeze({ x: 0, y: 0, z: 0, qx: 0, qy: 0, qz: 0, qw: 1 });

/**
 * Whether the simulation may step this frame: false while the ground around the own figure is not loaded (a tiled
 * world; see TileStreamer.groundAt). The session then holds (the figure freezes) instead of letting it fall.
 */
export type StepGate = () => boolean;

/** Single player without a server: the local WorldSim is stepped directly at 60 Hz. */
export class OfflineSession implements Session {
  steps = 0;
  onStep: (() => void) | null = null;
  onCorrection: (() => void) | null = null;
  /** The last frame held (see StepGate). */
  held = false;
  private readonly stepper = new FixedStepper(TUNING.world.dt, 5);
  /** use/jump/bell pressed but not yet sent in a step. */
  private use = false;
  private jump = false;
  private bell = false;
  /** A move (dev teleport) waiting for its ground: done after the first step once `ready`. */
  private move: { at: { x: number; z: number }; ready: boolean; done: () => void; fail: (err: unknown) => void } | null = null;

  constructor(readonly sim: WorldSim, readonly me: PlayerId, private readonly gate: StepGate = () => true) {}

  /**
   * Puts the own figure at (x, z) in the first frame after `ground` (the chunks there loaded) has resolved, also out of
   * a held spot (see land). Until then the figure plays on where it is. Resolves when it stands there; rejects (the
   * figure stays) if it cannot stand there (no terrain) or the ground fails; a later moveTo replaces (rejects) an earlier
   * one that has not happened yet.
   */
  moveTo(at: { x: number; z: number }, ground: Promise<void>): Promise<void> {
    return new Promise((resolve, reject) => {
      const m = { at: { x: at.x, z: at.z }, ready: false, done: resolve, fail: reject };
      this.move?.fail(new Error('teleport: replaced by a later one'));
      this.move = m;
      ground.then(() => { m.ready = true; }, (err: unknown) => {
        if (this.move === m) this.move = null;
        reject(err);
      });
    });
  }

  get alpha(): number {
    return this.stepper.alpha;
  }

  renderOffset(): RenderOffset {
    return NO_OFFSET;
  }

  /**
   * A move whose ground is in: the figure leaves, one step runs without it (scene queries see the new colliders only
   * after a step), and it is added there; also out of a held spot. No ground there: the figure is not touched and the
   * move is rejected.
   */
  private land(m: NonNullable<OfflineSession['move']>, ev: SimEvent[]): void {
    this.move = null;
    // (decided before the figure leaves: what addPlayer asks, the need chunks around the target and terrain under it;
    // the spot it would come back to may itself be held, so it must never have to go back)
    const tw = this.sim.tiled;
    if (tw && !(tw.ready([m.at]) && tw.fields.covers(m.at.x, m.at.z))) {
      m.fail(new Error(`teleport: no ground at (${m.at.x.toFixed(1)}, ${m.at.z.toFixed(1)})`));
      return;
    }
    this.sim.removePlayer(this.me);
    for (const e of this.sim.step(new Map())) ev.push(e);
    this.sim.addPlayer(this.me, m.at);
    m.done();
    this.steps++;
    this.onStep?.();
  }

  frame(dt: number, input: PlayerInput, radioCmd?: StationId | null): SimEvent[] {
    if (radioCmd !== undefined) this.sim.setRadio(this.me, radioCmd);
    this.use ||= input.use;
    this.jump ||= input.jump;
    this.bell ||= input.bell === true;
    const ev: SimEvent[] = [];
    if (this.move?.ready) this.land(this.move, ev);
    this.held = !this.gate();
    if (this.held) {
      // (a tap during a hold must not act when it ends)
      this.use = this.jump = this.bell = false;
      return ev;
    }
    this.stepper.advance(dt, () => {
      const i: PlayerInput = { ...input, use: this.use, jump: this.jump, bell: this.bell };
      this.use = this.jump = this.bell = false;
      for (const e of this.sim.step(new Map([[this.me, i]]))) ev.push(e);
      this.steps++;
      this.onStep?.();
    });
    return ev;
  }
}
