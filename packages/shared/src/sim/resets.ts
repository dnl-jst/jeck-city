import { RESET_AFTER_S, RESET_CLEAR_RADIUS, TICK_HZ } from '../net/constants';
import type { WorldSim } from './world-sim';

const AFTER_TICKS = RESET_AFTER_S * TICK_HZ;

/**
 * Puts things back where the manifest has them once nobody used them for RESET_AFTER_S: a driverless car away from
 * its spot (and not moving), an unridden bike away from its spot (and not moving) and a lamp that lies. Nothing resets while any player is within RESET_CLEAR_RADIUS.
 * Call update() about once a second (it only reads the tick counter, no clock).
 */
export class ResetTimers {
  /** Tick of the last use/movement per car, per bike and per lamp (only for those here: see prune). */
  private readonly car = new Map<number, number>();
  private readonly bike = new Map<number, number>();
  private readonly lamp = new Map<number, number>();

  /**
   * Goes over the cars and bikes here (loaded chunks and displaced ones) and the lamps not standing; an object seen for
   * the first time starts its timer now.
   */
  update(sim: WorldSim): void {
    const now = sim.tick;
    const players = sim.playerPoints();
    const clear = (x: number, z: number) => players.every((p) => Math.hypot(p.x - x, p.z - z) > RESET_CLEAR_RADIUS);

    const cars = sim.cars, awake = new Set(cars.awake()), carIds = cars.ids();
    for (const i of carIds) {
      const since = this.car.get(i) ?? now;
      if (cars.occupied(i) || awake.has(i) || !cars.isMoved(i)) { this.car.set(i, now); continue; }
      const p = cars.pose(i)!;
      if (now - since >= AFTER_TICKS && clear(p.x, p.z)) {
        cars.reset(i);
        this.car.set(i, now);
      } else this.car.set(i, since);
    }
    prune(this.car, carIds.length, (i) => cars.has(i));

    const bikes = sim.bikes, rolling = new Set(bikes.awake()), bikeIds = bikes.ids();
    for (const i of bikeIds) {
      const since = this.bike.get(i) ?? now;
      if (bikes.riderOf(i) !== null || rolling.has(i) || !bikes.isMoved(i)) { this.bike.set(i, now); continue; }
      const p = bikes.pose(i)!;
      if (now - since >= AFTER_TICKS && clear(p.x, p.z)) {
        bikes.reset(i);
        this.bike.set(i, now);
      } else this.bike.set(i, since);
    }
    prune(this.bike, bikeIds.length, (i) => bikes.has(i));

    // (a standing lamp needs no timer: it starts when it is found lying)
    const down = sim.lampsDown();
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
  }
}

/** Drops the timers of objects no longer here (only when there are more timers than objects). */
function prune(timers: Map<number, number>, here: number, has: (i: number) => boolean): void {
  if (timers.size <= here) return;
  for (const i of [...timers.keys()]) if (!has(i)) timers.delete(i);
}
