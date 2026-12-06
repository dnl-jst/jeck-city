import { fallOf, type PropPose, type WorldSim } from '@nn/shared';
import { BikeSlowState, CarState, LampState, type NippesState } from './state';

const ENGINE = { off: 0, starting: 1, running: 2 } as const;

/** Copies a pose into a schema entry, touching only changed fields (unchanged fields cost nothing on the wire). */
export function setPose(e: Record<'x' | 'y' | 'z' | 'qx' | 'qy' | 'qz' | 'qw', number>, p: PropPose): void {
  for (const k of ['x', 'y', 'z', 'qx', 'qy', 'qz', 'qw'] as const) if (e[k] !== p[k]) e[k] = p[k];
}

/** The ids of a state map's entries and the ids the pool says changed since the last sync, ascending. */
function toLook(keys: Iterable<string>, changed: readonly number[]): number[] {
  const ids = new Set<number>(changed);
  for (const k of keys) ids.add(Number(k));
  return [...ids].sort((a, b) => a - b);
}

/**
 * Mirrors moved or driven cars, moved or ridden bikes and lying lamps into the schema state. A car or bike has an
 * entry while it is occupied (ridden) or isMoved: one gets one only after a change the pool records (takeChanged), and
 * keeps being looked at while it has one, so going over the entries and the changed ids (in id order) gives the state a
 * pass over every id gave, in the same order. Lamps: those not standing (StreetProps keeps them sorted).
 * The room is the pools' one takeChanged consumer.
 */
export function syncObjects(sim: WorldSim, state: NippesState): void {
  const cars = sim.cars;
  // (the cars here: those of loaded chunks and the displaced ones; one that left goes from the state too)
  for (const key of [...state.cars.keys()]) if (!cars.has(Number(key))) state.cars.delete(key);
  for (const i of toLook(state.cars.keys(), cars.takeChanged())) {
    if (!cars.has(i)) continue;
    const key = String(i);
    const driver = cars.driverOf(i);
    if (!cars.occupied(i) && !cars.isMoved(i)) {
      if (state.cars.has(key)) state.cars.delete(key);
      continue;
    }
    const v = cars.vehicle(i);
    let e = state.cars.get(key);
    const fresh = !e;
    if (!e) state.cars.set(key, (e = new CarState()));
    const ign = sim.ignition(i);
    const d = driver ?? -1, engine = ENGINE[ign.state], lights = ign.lightLevel() > 0, radio = cars.radioOf(i) ?? '';
    if (e.driver !== d) e.driver = d;
    if (e.engine !== engine) e.engine = engine;
    if (e.lights !== lights) e.lights = lights;
    if (e.radio !== radio) e.radio = radio;
    if (fresh || !v || v.chassis.isSleeping()) setPose(e, v ? v.pose() : cars.pose(i)!);
  }

  const bikes = sim.bikes, rolling = new Set(bikes.awake());
  for (const key of [...state.bikes.keys()]) if (!bikes.has(Number(key))) state.bikes.delete(key);
  for (const i of toLook(state.bikes.keys(), bikes.takeChanged())) {
    if (!bikes.has(i)) continue;
    const key = String(i);
    const rider = bikes.riderOf(i);
    if (rider === null && !bikes.isMoved(i)) {
      if (state.bikes.has(key)) state.bikes.delete(key);
      continue;
    }
    let e = state.bikes.get(key);
    const fresh = !e;
    if (!e) state.bikes.set(key, (e = new BikeSlowState()));
    const r = rider ?? -1;
    if (e.rider !== r) e.rider = r;
    if (fresh || (rider === null && !rolling.has(i))) {
      const p = bikes.pose(i)!;
      for (const k of ['x', 'y', 'z', 'heading'] as const) if (e[k] !== p[k]) e[k] = p[k];
      const fall = fallOf(p);
      if (e.fall !== fall) e.fall = fall;
    }
  }

  const lying = new Set<string>();
  for (const i of sim.lampsDown()) {
    if (sim.lampState(i) !== 'lying') continue;
    const key = String(i);
    lying.add(key);
    let e = state.lamps.get(key);
    if (!e) state.lamps.set(key, (e = new LampState()));
    setPose(e, sim.props.lampPose(i)!);
  }
  for (const key of [...state.lamps.keys()]) if (!lying.has(key)) state.lamps.delete(key);
}
