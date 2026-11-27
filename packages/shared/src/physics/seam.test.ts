import { describe, expect, test } from 'vitest';
import { heightAt, type TerrainGrid } from '../assets/terrain';
import {
  ANG_TOL, BANK_Z, compare, haveRealTerrain, inWorld, POS_TOL, realCutout, runScript, scenarios, subGrid, synthTerrain, windowRuns,
  type Deviation, type Layout, type Run, type Sample,
} from './seam.test-util';
import { TERRAIN_RING } from '../world/simtile';
import { terrainCollider } from './world';

/**
 * Chunk seams (tiled world, stage 2; the spike's report: .superpowers/sdd/2026-11-27-tiled-world-stage-2-tiles/
 * seam-spike-report.md).
 *
 * The layout that holds, as TerrainFields builds it: one heightfield per 200 m chunk reaching TERRAIN_RING cells
 * beyond its border, and every dynamic body (a car's chassis) in contact with one field only, the one of the chunk its
 * centre is in, switching FIELD_HYSTERESIS m past the border. Fields that only share the border row and column are
 * enough for walking, riding and the cars' ray-cast wheels, but not where a body itself touches the ground across a
 * seam (see the third test).
 *
 * How it is measured: scripted walks, rides and drives over seams, along an edge and over a corner run once in the
 * world of one heightfield (today), recording inputs and states. Then prediction-like windows (K ticks from every
 * STRIDE-th recorded state, with the recorded inputs) run in that world and in the layout under test, and are compared
 * tick by tick. The tolerance is the prediction's (1 cm, 0.002 rad), but on rough ground some cases already deviate
 * more than that between two single heightfields that differ only in where they are centred (float rounding in the
 * field's local frame: the bike's character controller and a car body landing on a step are that sensitive). Those
 * controls give each case its noise floor; a layout passes a case if it stays within the tolerance or within twice
 * the floor.
 *
 * Experiments: SEAM_OVERLAP=n (plain fields, no owner), SEAM_WINDOW=r or SEAM_CROP=n pick another layout;
 * SEAM_ONLY=text filters the cases; SEAM_REPORT=1 prints every case (and the long-run deviation without windows).
 */
const RECOMMENDED: Layout = { kind: 'fields' };
const env = process.env;
const LAYOUT: Layout = env.SEAM_CROP
  ? { kind: 'single', crop: Number(env.SEAM_CROP) }
  : env.SEAM_WINDOW
    ? { kind: 'window', r: Number(env.SEAM_WINDOW) }
    : env.SEAM_OVERLAP
      ? { kind: 'chunks', overlap: Number(env.SEAM_OVERLAP) }
      : RECOMMENDED;
const VERBOSE = !!env.SEAM_REPORT;
/** Prediction-like windows: K ticks (250 ms) from the reference state, one every STRIDE ticks. */
const K = 15, STRIDE = 5;
/** The controls: the one heightfield without its last n columns and rows (centred elsewhere, no seam). */
const CONTROLS = [20, 50, 110];

type Result = { name: string; d: Deviation; floor: { pos: number; ang: number } };

const cm = (m: number) => `${(m * 100).toFixed(2)} cm`;
const mrad = (r: number) => `${(r * 1000).toFixed(2)} mrad`;

/** Per terrain and case: the reference run, its windows in the reference world, and the controls' noise floor. */
type Base = { ref: Run; base: Sample[]; floor: { pos: number; ang: number } };
const bases = new Map<string, Base>();

async function measure(t: TerrainGrid, ox: number, oz: number, layout: Layout, bankZ?: number): Promise<Result[]> {
  const out: Result[] = [];
  for (const { name, script } of scenarios(ox, oz, bankZ)) {
    if (env.SEAM_ONLY && !name.includes(env.SEAM_ONLY)) continue;
    const key = `${t.x0},${t.z0},${t.cols},${t.rows}:${name}`;
    let b = bases.get(key);
    if (!b) {
      const ref = await inWorld(t, { kind: 'single' }, (pw) => runScript(pw, t, script));
      const base = await inWorld(t, { kind: 'single' }, (pw) => windowRuns(pw, t, script, ref, K, STRIDE));
      const floor = { pos: 0, ang: 0 };
      for (const crop of CONTROLS) {
        const c = compare(base, await inWorld(t, { kind: 'single', crop }, (pw) => windowRuns(pw, t, script, ref, K, STRIDE)));
        floor.pos = Math.max(floor.pos, c.pos);
        floor.ang = Math.max(floor.ang, c.ang);
      }
      bases.set(key, (b = { ref, base, floor }));
    }
    const { ref, base, floor } = b;
    const d = compare(base, await inWorld(t, layout, (pw) => windowRuns(pw, t, script, ref, K, STRIDE)));
    out.push({ name, d, floor });
    if (VERBOSE) {
      const long = compare(ref.samples, (await inWorld(t, layout, (pw) => runScript(pw, t, script, ref.inputs))).samples);
      process.stdout.write(`| ${name} | ${cm(d.pos)} | ${mrad(d.ang)} | ${cm(floor.pos)} | ${mrad(floor.ang)} | ${cm(long.pos)} | ${mrad(long.ang)} |\n`);
    }
  }
  return out;
}

/** Cases beyond both the tolerance and twice their noise floor. */
const failures = (res: Result[]) =>
  res
    .filter((r) => r.d.pos > Math.max(POS_TOL, 2 * r.floor.pos) || r.d.ang > Math.max(ANG_TOL, 2 * r.floor.ang))
    .map((r) => `${r.name}: ${cm(r.d.pos)} ${mrad(r.d.ang)} (floor ${cm(r.floor.pos)} ${mrad(r.floor.ang)})`);

describe('chunk seams: one heightfield per chunk drives like one heightfield', () => {
  test('synthetic terrain (slopes, an oblique ridge and a steep bank over the seams, 1 cm heights)', async () => {
    expect(failures(await measure(synthTerrain(), 0, 0, LAYOUT, BANK_Z))).toEqual([]);
  }, 300_000);

  test.skipIf(!haveRealTerrain)('real terrain (from the sim tiles) cut out around the hilliest chunk corner (-800, 1000)', async () => {
    const t = realCutout(-800, 1000, 400);
    expect(t).not.toBeNull();
    expect(failures(await measure(t!, -800, 1000, LAYOUT))).toEqual([]);
  }, 300_000);

  test('shared border samples alone are not enough: a car body on the ground across the seam jolts', async () => {
    // (pins why the fields overlap and a body owns one: should Rapier ever handle this, the simpler layout would do)
    const res = await measure(synthTerrain(), 0, 0, { kind: 'chunks', overlap: 0 }, BANK_Z);
    const bank = res.find((r) => r.name === 'car body on the bank')!;
    expect(bank.d.ang).toBeGreaterThan(5 * ANG_TOL);
    expect(bank.floor.ang).toBeLessThan(ANG_TOL / 10);
    // everything without the car body on the ground holds with shared border samples alone
    expect(failures(res.filter((r) => !r.name.includes('bank')))).toEqual([]);
  }, 300_000);

  test('the order the fields were added in does not matter: reverse order changes a window by at most 1 cm', async () => {
    const t = synthTerrain();
    const worst = { pos: 0, ang: 0 };
    for (const { name, script } of scenarios(0, 0, BANK_Z)) {
      if (!/over the corner|bank|along the edge/.test(name) || (env.SEAM_ONLY && !name.includes(env.SEAM_ONLY))) continue;
      const ref = await inWorld(t, { kind: 'single' }, (pw) => runScript(pw, t, script));
      const a = await inWorld(t, RECOMMENDED, (pw) => windowRuns(pw, t, script, ref, K, STRIDE));
      const b = await inWorld(t, { kind: 'fields', reverse: true }, (pw) => windowRuns(pw, t, script, ref, K, STRIDE));
      const d = compare(a, b);
      worst.pos = Math.max(worst.pos, d.pos);
      worst.ang = Math.max(worst.ang, d.ang);
      if (VERBOSE) process.stdout.write(`load order | ${name} | ${cm(d.pos)} | ${mrad(d.ang)}\n`);
    }
    expect(worst.pos).toBeLessThanOrEqual(POS_TOL);
    expect(worst.ang).toBeLessThanOrEqual(ANG_TOL);
  }, 300_000);

  test('vertical rays on and next to the seams hit as on the single field', async () => {
    const t = synthTerrain();
    for (const layout of [{ kind: 'single' }, { kind: 'chunks', overlap: 0 }, RECOMMENDED] as Layout[]) {
      const bad = await inWorld(t, layout, (pw) => {
        const R = pw.rapier, out: string[] = [];
        const probe = (x: number, z: number) => {
          const hit = pw.world.castRay(new R.Ray({ x, y: 100, z }, { x: 0, y: -1, z: 0 }), 300, true);
          const y = hit ? 100 - hit.timeOfImpact : NaN;
          if (!(Math.abs(y - heightAt(t, x, z)) <= 1e-3)) out.push(`(${x}, ${z}): ${y}`);
        };
        // on the seam lines x = 0 and z = 0 between the samples (a ray exactly through a sample point can miss any
        // heightfield, one or many: see the report), and a hair beside them
        for (let k = 0; k < 400; k++) {
          const f = -150 + k * 0.75 + 0.13;
          for (const e of [0, 1e-4, -1e-4]) {
            probe(e, f);
            probe(f, e);
          }
        }
        return out;
      });
      expect(bad, JSON.stringify(layout)).toEqual([]);
    }
  });

  test('adding and removing one chunk field is cheap (the server streams them)', async () => {
    const t = realCutout(-800, 1000, 400) ?? synthTerrain();
    await inWorld(t, { kind: 'single' }, (pw) => {
      const body = pw.world.createRigidBody(pw.rapier.RigidBodyDesc.fixed());
      const med = (a: number[]) => a.sort((x, y) => x - y)[a.length >> 1]!;
      for (const [what, n] of [['shared border', 201], [`${TERRAIN_RING} m overlap`, 201 + 2 * TERRAIN_RING], ['3×3 chunk window', 601]] as const) {
        const add: number[] = [], step: number[] = [], remove: number[] = [];
        for (let i = 0; i < 20; i++) {
          const t0 = performance.now();
          const c = pw.world.createCollider(terrainCollider(subGrid(t, (i * 7) % 50, (i * 11) % 50, n, n)), body);
          const t1 = performance.now();
          pw.world.step(); // the broad phase takes it in
          const t2 = performance.now();
          pw.world.removeCollider(c, false);
          pw.world.step();
          const t3 = performance.now();
          add.push(t1 - t0);
          step.push(t2 - t1);
          remove.push(t3 - t2);
        }
        if (VERBOSE) {
          process.stdout.write(`${what} (${n}²): build + add ${med(add).toFixed(2)} ms (max ${Math.max(...add).toFixed(2)}), `
            + `first step ${med(step).toFixed(2)} ms, remove + step ${med(remove).toFixed(2)} ms\n`);
        }
        if (n < 300) expect(med(add)).toBeLessThan(100); // generous: a few ms on a desktop
      }
    });
  }, 120_000);
});
