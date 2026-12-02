/// <reference types="node" />
/**
 * Chunk seams (tiled world, stage 2): the same terrain as one heightfield and as one heightfield per CHUNK_SIZE
 * chunk (TerrainFields, or the spike's other layouts), and scripted walks, rides and drives run in both, sampled every
 * tick.
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import { existsSync, readFileSync } from 'node:fs';
import { CHUNK_SIZE, chunkKey, parseManifestV3 } from '../assets/manifest';
import { MANIFEST_FILE } from '../assets/world-index';
import { heightAt, type TerrainGrid } from '../assets/terrain';
import { ChunkDirectory } from '../world/directory';
import { TerrainFields } from '../world/fields';
import { decodeSimTile, TERRAIN_RING, type SimTile } from '../world/simtile';
import { RiddenBike, type BikeInput, type BikeState } from './bike';
import { Character, type CharacterInput, type CharacterState } from './character';
import { Vehicle, type VehicleInput, type VehicleState } from './vehicle';
import { createPhysicsWorld, onBeforeStep, terrainCollider, type PhysicsWorld } from './world';
import { NO_CITY, testWorld } from './world.test-util';

export { NO_CITY };

const KMH = 1 / 3.6;

/** Heights quantised to 1 cm as the sim tiles store them (base + cm / 100, as float32). */
export function grid(x0: number, z0: number, cols: number, rows: number, h: (x: number, z: number) => number): TerrainGrid {
  const heights = new Float32Array(cols * rows);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) heights[r * cols + c] = Math.round(h(x0 + c, z0 + r) * 100) / 100;
  return { x0, z0, cols, rows, datum: 0, heights };
}

/** The synthetic ridge: its crest runs through (0, RIDGE_Z) at RIDGE_ANGLE to the x axis. */
const RIDGE_Z = 60, RIDGE_ANGLE = (25 * Math.PI) / 180;
/** The synthetic bank: its middle crosses x = 0 at z = BANK_Z, BANK_ANGLE off the x axis. */
export const BANK_Z = 150;
const BANK_ANGLE = (10 * Math.PI) / 180;

/**
 * Synthetic test terrain, x −400..400, z −200..400 (4 × 3 chunks; seams at x = −200, 0, 200 and z = 0, 200, the
 * corner of four chunks at the origin): a tilted plane (3 % east, 2 % north), gentle waves, and a 2.5 m ridge
 * crossing the seam x = 0 at z = 60 obliquely (25° to the x axis), a steep 2.5 m bank across it at z ≈ 150, all
 * quantised to 1 cm.
 */
export function synthTerrain(): TerrainGrid {
  const s = Math.sin(RIDGE_ANGLE), c = Math.cos(RIDGE_ANGLE);
  return grid(-400, -200, 801, 601, (x, z) => {
    const d = -s * x + c * (z - RIDGE_Z);
    // a steep bank (2.5 m, up to ~43°) across the seam at z ≈ 150, 10° off the x axis: where a car's body touches the ground
    const b = Math.min(1, Math.max(0, (z - BANK_Z - Math.tan(BANK_ANGLE) * x + 2) / 4));
    return 0.03 * x + 0.02 * z + 0.6 * Math.sin(x / 23) * Math.cos(z / 31) + 2.5 * Math.exp(-((d / 14) ** 2)) + 2.5 * b * b * (3 - 2 * b);
  });
}

/** The pipeline's world in apps/client/public/world (not versioned): its manifest and sim tiles. */
const WORLD = new URL('../../../../apps/client/public/world/', import.meta.url);
const readWorld = (file: string) => readFileSync(new URL(file, WORLD));
/** Whether that world is a tiled one (a version 3 manifest). */
export const haveRealTerrain = existsSync(new URL(MANIFEST_FILE, WORLD)) && (() => {
  try {
    parseManifestV3(JSON.parse(readWorld(MANIFEST_FILE).toString('utf8')));
    return true;
  } catch {
    return false;
  }
})();

/**
 * The real terrain's samples in x cx ± half, z cz ± half, read from the sim tiles (each sample from the tile of the
 * chunk it lies in; decoded bit-identically to the pipeline's terrain), or null if the world is missing or does not
 * cover that.
 */
export function realCutout(cx: number, cz: number, half: number): TerrainGrid | null {
  if (!haveRealTerrain) return null;
  const dir = new ChunkDirectory(parseManifestV3(JSON.parse(readWorld(MANIFEST_FILE).toString('utf8'))).chunks);
  const tiles = new Map<string, SimTile | null>();
  const tileAt = (x: number, z: number): SimTile | null => {
    const key = chunkKey(x, z);
    if (!tiles.has(key)) {
      const e = dir.entry(key);
      const b = e ? readWorld(e.sim.file) : null;
      tiles.set(key, b ? decodeSimTile(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer, e!.sim.file) : null);
    }
    return tiles.get(key)!;
  };
  const n = 2 * half + 1, x0 = cx - half, z0 = cz - half, heights = new Float32Array(n * n);
  let datum = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      const x = x0 + c, z = z0 + r, g = tileAt(x, z)?.terrain;
      const gc = g ? x - g.x0 : -1, gr = g ? z - g.z0 : -1;
      if (!g || gc < 0 || gr < 0 || gc >= g.cols || gr >= g.rows) return null;
      heights[r * n + c] = g.heights[gr * g.cols + gc]!;
      datum = g.datum;
    }
  }
  return { x0, z0, cols: n, rows: n, datum, heights };
}

/** Samples [c0, c0 + cols) × [r0, r0 + rows) of t as a grid of its own. */
export function subGrid(t: TerrainGrid, c0: number, r0: number, cols: number, rows: number): TerrainGrid {
  const heights = new Float32Array(cols * rows);
  for (let r = 0; r < rows; r++) heights.set(t.heights.subarray((r0 + r) * t.cols + c0, (r0 + r) * t.cols + c0 + cols), r * cols);
  return { x0: t.x0 + c0, z0: t.z0 + r0, cols, rows, datum: t.datum, heights };
}

/**
 * The terrain layout under test.
 * - single: one heightfield over the whole grid (today). crop: without the last `crop` columns and rows, i.e. the same
 *   field centred elsewhere (the control: what rounding alone does, no seam).
 * - fields: TerrainFields with tiles cut from the grid (TERRAIN_RING cells beyond each chunk, one owning field per
 *   dynamic body): the layout the game uses. reverse: the tiles added in reverse order.
 * - chunks: one plain heightfield per chunk, no owner. overlap: each reaches this many 1 m cells beyond its chunk's
 *   border (0: neighbours share exactly the border row and column).
 * - window: one heightfield over the (2r+1)² chunks around the chunk the moving body is in, rebuilt when it changes
 *   chunk (the field that moves with the active set).
 */
export type Layout =
  | { kind: 'single'; crop?: number }
  | { kind: 'fields'; reverse?: boolean }
  | { kind: 'chunks'; overlap: number }
  | { kind: 'window'; r: number };

/** Chunk ix, iz's samples plus `overlap` cells beyond on every side, clamped to t (null if nothing is left). */
function chunkGrid(t: TerrainGrid, ix0: number, iz0: number, ix1: number, iz1: number, overlap: number, size: number): TerrainGrid | null {
  const c0 = Math.max(0, ix0 * size - overlap - t.x0), c1 = Math.min(t.cols - 1, (ix1 + 1) * size + overlap - t.x0);
  const r0 = Math.max(0, iz0 * size - overlap - t.z0), r1 = Math.min(t.rows - 1, (iz1 + 1) * size + overlap - t.z0);
  return c1 - c0 < 1 || r1 - r0 < 1 ? null : subGrid(t, c0, r0, c1 - c0 + 1, r1 - r0 + 1);
}

/**
 * One fixed heightfield collider per chunk of `size` m (x0/z0 of t must be whole metres), each covering its chunk's
 * samples including the border row and column, plus `overlap` cells beyond on every side (clamped to t).
 */
export function addChunkFields(pw: PhysicsWorld, t: TerrainGrid, overlap = 0, size = CHUNK_SIZE): void {
  const body = pw.world.createRigidBody(pw.rapier.RigidBodyDesc.fixed());
  for (const { ix, iz } of chunksOf(t, size)) {
    const g = chunkGrid(t, ix, iz, ix, iz, overlap, size);
    if (g) pw.world.createCollider(terrainCollider(g), body);
  }
}

/** The chunks (ix, iz) with cells of t (x0/z0 of t whole metres). */
function chunksOf(t: TerrainGrid, size = CHUNK_SIZE): { ix: number; iz: number }[] {
  const out: { ix: number; iz: number }[] = [];
  const x1 = t.x0 + t.cols - 1, z1 = t.z0 + t.rows - 1;
  for (let iz = Math.floor(t.z0 / size); iz * size < z1; iz++) for (let ix = Math.floor(t.x0 / size); ix * size < x1; ix++) out.push({ ix, iz });
  return out;
}

/** t cut into sim tiles' terrain, as the pipeline cuts it: each chunk's cells plus TERRAIN_RING on every side, clipped to t. */
export function tilesOf(t: TerrainGrid): { ix: number; iz: number; terrain: TerrainGrid }[] {
  return chunksOf(t).map(({ ix, iz }) => ({
    ix, iz,
    terrain: chunkGrid(t, ix, iz, ix, iz, TERRAIN_RING, CHUNK_SIZE) ?? { x0: ix * CHUNK_SIZE, z0: iz * CHUNK_SIZE, cols: 0, rows: 0, datum: t.datum, heights: new Float32Array(0) },
  }));
}

/**
 * One heightfield over the (2r+1)² chunks around the chunk of the (first) moving body, rebuilt before the step in which
 * that body is in another chunk. Returns the build times (ms). Naive on purpose (it measured badly, see the report): the
 * new field is swapped in right before the step, so the wheel rays cast in the vehicle's own before-step hook see no
 * terrain in that step (scene queries see a new collider only after a step), and a body on a border rebuilds every step.
 */
export function windowField(pw: PhysicsWorld, t: TerrainGrid, r: number, size = CHUNK_SIZE): number[] {
  const body = pw.world.createRigidBody(pw.rapier.RigidBodyDesc.fixed());
  let field: RAPIER.Collider | null = null, key = '';
  const times: number[] = [];
  const place = (x: number, z: number) => {
    const ix = Math.floor(x / size), iz = Math.floor(z / size), k = `${ix},${iz}`;
    if (k === key) return;
    const t0 = performance.now();
    const g = chunkGrid(t, ix - r, iz - r, ix + r, iz + r, 0, size)!;
    const next = pw.world.createCollider(terrainCollider(g), body);
    if (field) pw.world.removeCollider(field, false);
    field = next;
    key = k;
    times.push(performance.now() - t0);
  };
  place(t.x0 + t.cols / 2, t.z0 + t.rows / 2);
  onBeforeStep(pw, () => {
    let p: RAPIER.Vector | null = null;
    pw.world.forEachRigidBody((b) => {
      if (!p && !b.isFixed()) p = b.translation();
    });
    if (p) place((p as RAPIER.Vector).x, (p as RAPIER.Vector).z);
  });
  return times;
}

/** A world with only the terrain, laid out as `layout`; scene queries see it right away. */
export async function terrainWorld(t: TerrainGrid, layout: Layout): Promise<PhysicsWorld> {
  if (layout.kind === 'single') {
    const k = layout.crop ?? 0;
    // (one heightfield of the whole grid; testWorld steps once after it, as the chunked world below)
    return testWorld(NO_CITY, k ? subGrid(t, 0, 0, t.cols - k, t.rows - k) : t);
  }
  const pw = await createPhysicsWorld();
  if (layout.kind === 'window') windowField(pw, t, layout.r);
  else if (layout.kind === 'chunks') addChunkFields(pw, t, layout.overlap);
  else {
    const fields = new TerrainFields(pw);
    const tiles = tilesOf(t);
    if (layout.reverse) tiles.reverse();
    for (const tile of tiles) fields.add(tile.ix, tile.iz, tile.terrain);
  }
  pw.world.step(); // broad phase, so queries see the new fields
  return pw;
}

/** fn on a fresh terrain world, freed afterwards (hundreds of worlds in one process would exhaust Rapier's memory). */
export async function inWorld<T>(t: TerrainGrid, layout: Layout, fn: (pw: PhysicsWorld) => T): Promise<T> {
  const pw = await terrainWorld(t, layout);
  const out = fn(pw); // (on a throw the world is left as it is: freeing it then would hide the error)
  try {
    pw.world.free();
  } catch {
    // rapier.js 0.21 now and then refuses ("attempted to take ownership of Rust value while it was borrowed"): it leaks
  }
  return out;
}

/**
 * One tick of a trajectory: position (m); orientation (quaternion, cars); further simulated angles (rad: a bike's
 * heading); the bike's shown pitch (rad, display only: two rays down at the wheels); the full state to restore from.
 */
export type Sample = {
  p: [number, number, number]; q?: [number, number, number, number]; a?: number[]; pitch?: number; grounded?: boolean; st: unknown;
};

type Start = { x: number; z: number; heading: number };

/** What drives a run: the input for a tick from the vehicle's current sample (recorded in the reference world). */
export type Script =
  | { kind: 'walk'; start: Start; ticks: number; input: (tick: number, s: Sample) => CharacterInput }
  | { kind: 'bike'; start: Start; ticks: number; input: (tick: number, s: Sample, speed: number) => BikeInput }
  | { kind: 'car'; start: Start; ticks: number; input: (tick: number, s: Sample, speed: number) => VehicleInput };

export type Run = { inputs: unknown[]; samples: Sample[] };

/** A simulated thing driven by one script kind: one step's input, its sample, its state put back. */
type Driven = { step(input: unknown): void; sample(): Sample; restore(st: unknown): void; dispose(): void };

function drive(pw: PhysicsWorld, t: TerrainGrid, script: Script): Driven {
  const { start } = script;
  const y0 = heightAt(t, start.x, start.z);
  if (script.kind === 'walk') {
    const c = new Character(pw, { x: start.x, y: y0 + 0.05, z: start.z });
    return {
      step: (i) => c.applyInput(i as CharacterInput), restore: (st) => c.restoreState(st as CharacterState), dispose: () => c.dispose(),
      sample: () => {
        const p = c.position();
        return { p: [p.x, p.y, p.z], grounded: c.isGrounded(), st: c.saveState() };
      },
    };
  }
  if (script.kind === 'bike') {
    const b = new RiddenBike(pw, 'road', { x: start.x, y: y0, z: start.z, heading: start.heading });
    return {
      step: (i) => b.applyInput(i as BikeInput), restore: (st) => b.restoreState(st as BikeState), dispose: () => b.dispose(),
      sample: () => {
        const s = b.state();
        return { p: [s.x, s.y, s.z], a: [s.heading], pitch: b.groundPose().pitch, grounded: s.grounded, st: s };
      },
    };
  }
  const v = new Vehicle(pw, { x: start.x, z: start.z, heading: start.heading, y: y0 });
  v.setOccupied(true);
  return {
    step: (i) => v.applyInput(i as VehicleInput), restore: (st) => v.restoreState(st as VehicleState), dispose: () => v.dispose(),
    sample: () => {
      const p = v.pose();
      return { p: [p.x, p.y, p.z], q: [p.qx, p.qy, p.qz, p.qw], a: [v.steer()], grounded: v.wheelsInContact() === 4, st: v.saveState() };
    },
  };
}

/** The script's input for tick i (speed: the bike's or car's signed speed, m/s). */
function scriptInput(script: Script, i: number, s: Sample): unknown {
  const st = s.st as { speed?: number; vx?: number; vz?: number; qy?: number; qw?: number };
  if (script.kind === 'walk') return script.input(i, s);
  if (script.kind === 'bike') return script.input(i, s, st.speed!);
  // the car's speed along its heading from the saved velocity (the controller's own speed is not part of the state)
  const h = 2 * Math.atan2(st.qy!, st.qw!);
  return script.input(i, s, st.vx! * Math.sin(h) + st.vz! * Math.cos(h));
}

/**
 * Runs `script` in pw on terrain t, one sample per tick. Without `replay` the inputs come from the script (and are
 * recorded); with it, exactly the recorded inputs are fed again.
 */
export function runScript(pw: PhysicsWorld, t: TerrainGrid, script: Script, replay?: readonly unknown[]): Run {
  const d = drive(pw, t, script);
  const inputs: unknown[] = [];
  const samples: Sample[] = [];
  let s = d.sample();
  for (let i = 0; i < script.ticks; i++) {
    const input = replay ? replay[i] : scriptInput(script, i, s);
    inputs.push(input);
    d.step(input);
    pw.step();
    samples.push((s = d.sample()));
  }
  d.dispose();
  return { inputs, samples };
}

/**
 * Short replays, as client prediction does them: from the reference run's state after every `stride`-th tick, put
 * back into pw, the next `k` recorded inputs. Returns the windows' samples one after another (k per window), so two
 * worlds' results compare tick by tick without the chaos of one long run (a 1e-6 m difference that grows over seconds
 * of contact-rich driving is no jolt).
 */
export function windowRuns(pw: PhysicsWorld, t: TerrainGrid, script: Script, ref: Run, k: number, stride: number): Sample[] {
  const d = drive(pw, t, script);
  const out: Sample[] = [];
  for (let i = 0; i + k <= ref.samples.length; i += stride) {
    if (i > 0) d.restore(ref.samples[i - 1]!.st);
    for (let j = 0; j < k; j++) {
      d.step(ref.inputs[i + j]);
      pw.step();
      out.push(d.sample());
    }
  }
  d.dispose();
  return out;
}

/** Largest per-tick deviation of b from a: position (m), angle (rad), shown pitch (rad), where, grounded mismatches. */
export type Deviation = {
  pos: number; ang: number; pitch: number; posTick: number; angTick: number; firstBad: number; groundedDiff: number;
  /** First tick where the runs differ at all (> 0.1 mm or 1e-4 rad), and where the reference was then. */
  firstDiff: number; at?: [number, number, number];
};

export const POS_TOL = 0.01, ANG_TOL = 0.002;

/** Angle (rad) of the rotation between two unit quaternions (atan2 form: exact for tiny angles, unlike acos). */
function quatAngle(a: readonly number[], b: readonly number[]): number {
  // r = conj(a) · b
  const [ax, ay, az, aw] = [-a[0]!, -a[1]!, -a[2]!, a[3]!], [bx, by, bz, bw] = b as [number, number, number, number];
  const x = aw * bx + ax * bw + ay * bz - az * by, y = aw * by - ax * bz + ay * bw + az * bx, z = aw * bz + ax * by - ay * bx + az * bw;
  const w = aw * bw - ax * bx - ay * by - az * bz;
  return 2 * Math.atan2(Math.hypot(x, y, z), Math.abs(w));
}

export function compare(a: readonly Sample[], b: readonly Sample[]): Deviation {
  const d: Deviation = { pos: 0, ang: 0, pitch: 0, posTick: -1, angTick: -1, firstBad: -1, groundedDiff: 0, firstDiff: -1 };
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const sa = a[i]!, sb = b[i]!;
    const pos = Math.hypot(sa.p[0] - sb.p[0], sa.p[1] - sb.p[1], sa.p[2] - sb.p[2]);
    let ang = sa.q && sb.q ? quatAngle(sa.q, sb.q) : 0;
    for (let k = 0; k < (sa.a?.length ?? 0); k++) {
      const x = sa.a![k]! - sb.a![k]!;
      ang = Math.max(ang, Math.abs(Math.atan2(Math.sin(x), Math.cos(x))));
    }
    d.pitch = Math.max(d.pitch, Math.abs((sa.pitch ?? 0) - (sb.pitch ?? 0)));
    if (pos > d.pos) { d.pos = pos; d.posTick = i; }
    if (ang > d.ang) { d.ang = ang; d.angTick = i; }
    if (d.firstDiff < 0 && (pos > 1e-4 || ang > 1e-4)) { d.firstDiff = i; d.at = sa.p; }
    if (d.firstBad < 0 && (pos > POS_TOL || ang > ANG_TOL)) d.firstBad = i;
    if (sa.grounded !== sb.grounded) d.groundedDiff++;
  }
  return d;
}

/** Scripted cases around a seam corner (ox, oz): seams run along x = ox and z = oz; four chunks meet at the corner. */
export function scenarios(ox: number, oz: number, bankZ?: number): { name: string; script: Script }[] {
  const out: { name: string; script: Script }[] = [];
  /** Start `back` m before (x, z) on a heading, then `ticks` ticks. */
  const at = (x: number, z: number, heading: number, back: number): Start => ({ x: x - Math.sin(heading) * back, z: z - Math.cos(heading) * back, heading });
  const E = Math.PI / 2, deg = Math.PI / 180;
  // crossing the seam x = ox (60 m north of the corner: over the synthetic ridge), straight and at a shallow angle (10°
  // to the seam); along the seam x = ox on the edge itself; across the corner diagonally
  const paths: { name: string; x: number; z: number; h: number }[] = [
    { name: 'across', x: ox, z: oz + 60, h: E },
    { name: 'shallow 10°', x: ox, z: oz + 60, h: 10 * deg },
    { name: 'along the edge', x: ox, z: oz + 60, h: 0 },
    { name: 'over the corner', x: ox, z: oz, h: 45 * deg },
    { name: 'corner, shallow', x: ox, z: oz, h: 80 * deg },
  ];
  for (const p of paths) {
    for (const run of [false, true]) {
      const speed = run ? 5.5 : 1.6, back = speed * 2;
      // along the edge: start on it (x = ox exactly) and keep on it
      const start = p.name === 'along the edge' ? { x: ox, z: p.z - back, heading: p.h } : at(p.x, p.z, p.h, back);
      out.push({ name: `walk ${run ? 'run' : 'walk'} ${p.name}`, script: { kind: 'walk', start, ticks: 240, input: () => ({ forward: 1, right: 0, run, yaw: p.h }) } });
    }
  }
  for (const p of paths) {
    for (const kmh of [10, 40]) {
      const sprint = kmh > 30, ticks = kmh > 30 ? 600 : 420, back = kmh > 30 ? 60 : 15;
      const start = p.name === 'along the edge' ? { x: ox, z: p.z - back, heading: p.h } : at(p.x, p.z, p.h, back);
      out.push({
        name: `bike ${kmh} km/h ${p.name}`,
        script: { kind: 'bike', start, ticks, input: (_, __, v) => ({ pedal: v < kmh * KMH ? 1 : 0, steer: 0, sprint, hop: false }) },
      });
    }
  }
  // braking on the seam: hard brake once the bike's centre is past the seam line (x = ox; along the edge: z = oz + 60)
  for (const p of paths.slice(0, 4)) {
    const back = 50, along = p.name === 'along the edge';
    const start = along ? { x: ox, z: p.z - back, heading: p.h } : at(p.x, p.z, p.h, back);
    out.push({
      name: `bike brake ${p.name}`,
      script: {
        kind: 'bike', start, ticks: 600, input: (_, s, v) => {
          const past = along ? s.p[2] >= p.z : s.p[0] >= p.x - 0.3 && (p.name !== 'over the corner' || s.p[2] >= p.z - 0.3);
          return past ? { pedal: -1, steer: 0, sprint: false, hop: false } : { pedal: v < 30 * KMH ? 1 : 0, steer: 0, sprint: true, hop: false };
        },
      },
    });
  }
  for (const p of paths) {
    for (const kmh of [15, 80]) {
      const fast = kmh > 30, ticks = fast ? 900 : 480, back = fast ? 160 : 20;
      const start = p.name === 'along the edge' ? { x: ox, z: p.z - back, heading: p.h } : at(p.x, p.z, p.h, back);
      out.push({
        name: `car ${kmh} km/h ${p.name}`,
        script: { kind: 'car', start, ticks, input: (_, __, v) => ({ throttle: v < kmh * KMH ? 1 : 0, steer: 0, brake: false }) },
      });
    }
  }
  for (const p of paths.slice(0, 4)) {
    const along = p.name === 'along the edge', back = 120;
    const start = along ? { x: ox, z: p.z - back, heading: p.h } : at(p.x, p.z, p.h, back);
    out.push({
      name: `car brake ${p.name}`,
      script: {
        kind: 'car', start, ticks: 900, input: (_, s, v) => {
          const past = along ? s.p[2] >= p.z : s.p[0] >= p.x - 1 && (p.name !== 'over the corner' || s.p[2] >= p.z - 1);
          return past ? { throttle: -1, steer: 0, brake: false } : { throttle: v < 60 * KMH ? 1 : 0, steer: 0, brake: false };
        },
      },
    });
  }
  if (bankZ !== undefined) {
    // the car's body on the ground across the seam: put sideways onto the steep bank (it slides and tips down), and
    // driven into it along the seam
    out.push({ name: 'car body on the bank', script: { kind: 'car', start: { x: ox, z: bankZ, heading: Math.PI / 2 }, ticks: 300, input: () => ({ throttle: 0, steer: 0, brake: false }) } });
    for (const kmh of [10, 30]) {
      out.push({
        name: `car ${kmh} km/h into the bank`,
        script: { kind: 'car', start: { x: ox, z: bankZ - 25, heading: 0 }, ticks: 420, input: (_, __, v) => ({ throttle: v < kmh * KMH ? 1 : 0, steer: 0, brake: false }) },
      });
    }
  }
  return out;
}
