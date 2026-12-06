import { RESET_AFTER_S, RESET_CLEAR_RADIUS, TICK_HZ } from '../net/constants';
import type { WorldSim } from './world-sim';

const AFTER_TICKS = RESET_AFTER_S * TICK_HZ;

/**
 * Puts things back where the manifest has them once nobody used them for RESET_AFTER_S: a driverless car away from
 * its spot (and not moving), an unridden bike away from its spot (and not moving) and a lamp that lies. Nothing resets while any player is within RESET_CLEAR_RADIUS.
 * Call update() about once a second (it only reads the tick counter, no clock).
 */
export class ResetTimers {
  /**
   * Tick of the last use/movement per displaced car, per displaced bike and per lamp not standing. A car or bike not
   * displaced has no timer: a pass over every car would set its timer to the tick of each update, so one displaced
   * since the last update starts from that update's tick (or from now, if it was put into the pool after it).
   */
  private readonly car = new Map<number, number>();
  private readonly bike = new Map<number, number>();
  private readonly lamp = new Map<number, number>();
  /** Tick of the last update (null before the first), and the pools' putCount() then. */
  private last: number | null = null;
  private carMark = 0;
  private bikeMark = 0;

  /**
   * Goes over the displaced cars and bikes (CarPool.displaced, ParkedBikes.displaced: occupied, ridden, followed or
   * moved) and the lamps not standing, in id order.
   */
  update(sim: WorldSim): void {
    const now = sim.tick;
    const players = sim.playerPoints();
    const clear = (x: number, z: number) => players.every((p) => Math.hypot(p.x - x, p.z - z) > RESET_CLEAR_RADIUS);

    const cars = sim.cars, awake = new Set(cars.awake()), carIds = [...cars.displaced()];
    const first = (put: (i: number) => boolean) => (i: number) => (this.last !== null && !put(i) ? this.last : now);
    const carStart = first((i) => cars.putSince(i, this.carMark));
    for (const i of carIds) {
      const since = this.car.get(i) ?? carStart(i);
      if (cars.occupied(i) || awake.has(i) || !cars.isMoved(i)) { this.car.set(i, now); continue; }
      const p = cars.pose(i)!;
      if (now - since >= AFTER_TICKS && clear(p.x, p.z)) {
        cars.reset(i);
        this.car.set(i, now);
      } else this.car.set(i, since);
    }
    keepOnly(this.car, carIds);

    const bikes = sim.bikes, rolling = new Set(bikes.awake()), bikeIds = [...bikes.displaced()];
    const bikeStart = first((i) => bikes.putSince(i, this.bikeMark));
    for (const i of bikeIds) {
      const since = this.bike.get(i) ?? bikeStart(i);
      if (bikes.riderOf(i) !== null || rolling.has(i) || !bikes.isMoved(i)) { this.bike.set(i, now); continue; }
      const p = bikes.pose(i)!;
      if (now - since >= AFTER_TICKS && clear(p.x, p.z)) {
        bikes.reset(i);
        this.bike.set(i, now);
      } else this.bike.set(i, since);
    }
    keepOnly(this.bike, bikeIds);

    // (a standing lamp needs no timer: it starts when it is found lying)
    const down = [...sim.lampsDown()];
    for (const i of down) {
      const since = this.lamp.get(i) ?? now;
      if (sim.lampState(i) !== 'lying') { this.lamp.set(i, now); continue; }
      const p = sim.props.lampPose(i)!;
      if (now - since >= AFTER_TICKS && clear(p.x, p.z)) {
        sim.props.standUp(i);
        this.lamp.delete(i);
      } else this.lamp.set(i, since);
    }
    prune(this.lamp, down.length, (i) => !sim.props.isStanding(i));
    this.last = now;
    this.carMark = cars.putCount();
    this.bikeMark = bikes.putCount();
  }
}

/**
 * Drops the timers of the cars or bikes not among `ids` (not displaced when the update began): a pass over every one
 * would set theirs to now, the same as starting it from this update's tick when one is displaced again.
 */
function keepOnly(timers: Map<number, number>, ids: readonly number[]): void {
  if (timers.size === 0) return;
  const keep = new Set(ids);
  for (const i of [...timers.keys()]) if (!keep.has(i)) timers.delete(i);
}

/** Drops the timers of objects no longer here (only when there are more timers than objects). */
function prune(timers: Map<number, number>, here: number, has: (i: number) => boolean): void {
  if (timers.size <= here) return;
  for (const i of [...timers.keys()]) if (!has(i)) timers.delete(i);
}
