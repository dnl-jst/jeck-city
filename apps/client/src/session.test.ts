import { describe, expect, test } from 'vitest';
import { ChunkDirectory, NEUTRAL_INPUT, WorldSim, type PlayerInput, type SimEvent } from '@nn/shared';
import { OfflineSession } from './session';
import { ClientTileSource, decodeHere, HOLD_MARGIN, TileStreamer } from './sim-tiles';
import { tileFiles } from './tile-world.test-util';

/** Records the inputs of every step; enough of WorldSim for a session. */
function fakeSim(): { sim: WorldSim; steps: PlayerInput[] } {
  const steps: PlayerInput[] = [];
  const sim = {
    step(inputs: ReadonlyMap<number, PlayerInput>): SimEvent[] {
      steps.push(inputs.get(7)!);
      return [{ t: 'lamp', i: steps.length }];
    },
    setRadio() {},
  } as unknown as WorldSim;
  return { sim, steps };
}

test('offline session steps the sim at 60 Hz', () => {
  const { sim, steps } = fakeSim();
  const s = new OfflineSession(sim, 7);
  const ev = s.frame(0.05, { ...NEUTRAL_INPUT(1), forward: 1 });
  expect(steps).toHaveLength(3);
  expect(s.steps).toBe(3);
  expect(steps.every((i) => i.forward === 1 && i.yaw === 1)).toBe(true);
  expect(ev).toEqual([{ t: 'lamp', i: 1 }, { t: 'lamp', i: 2 }, { t: 'lamp', i: 3 }]);
  expect(s.alpha).toBeCloseTo(0, 6);
  s.frame(0.01, NEUTRAL_INPUT(0));
  expect(steps).toHaveLength(3);
  expect(s.alpha).toBeCloseTo(0.6, 6);
});

test('jump is consumed once', () => {
  const { sim, steps } = fakeSim();
  const s = new OfflineSession(sim, 7);
  // pressed in a frame without a step: held over to the next step, then true for exactly that one step
  s.frame(0.005, { ...NEUTRAL_INPUT(0), jump: true, use: true });
  expect(steps).toHaveLength(0);
  s.frame(0.05, NEUTRAL_INPUT(0));
  expect(steps.map((i) => i.jump)).toEqual([true, false, false]);
  expect(steps.map((i) => i.use)).toEqual([true, false, false]);
  s.frame(0.05, { ...NEUTRAL_INPUT(0), jump: true });
  expect(steps.slice(3).map((i) => i.jump)).toEqual([true, false, false]);
  expect(steps.slice(3).map((i) => i.use)).toEqual([false, false, false]);
});

test('onStep runs after every step', () => {
  const { sim } = fakeSim();
  const s = new OfflineSession(sim, 7);
  const seen: number[] = [];
  s.onStep = () => seen.push(s.steps);
  s.frame(1 / 30, NEUTRAL_INPUT(0));
  expect(seen).toEqual([1, 2]);
});

describe('offline session on tiles', () => {
  /** The strip as a players-mode sim, its tiles coming from a source that answers only once released. */
  async function tiled(at = { x: 0, z: 0 }) {
    const w = tileFiles(), dir = new ChunkDirectory(w.manifest.chunks);
    let open = true;
    const waiting: (() => void)[] = [];
    const gate = () => (open ? Promise.resolve() : new Promise<void>((r) => waiting.push(r)));
    const src = new ClientTileSource(async (f) => { await gate(); return w.files.get(f)!.slice(0); }, dir, decodeHere);
    const sim = await WorldSim.create({ manifest: w.manifest, source: src }, { active: 'players' });
    sim.addPlayer(7, at);
    const streamer = new TileStreamer(sim);
    const s = new OfflineSession(sim, 7, () => streamer.groundAt(sim.player(7).pos.x, sim.player(7).pos.z));
    return { sim, s, streamer, stall: () => { open = false; }, release: () => { open = true; for (const r of waiting.splice(0)) r(); } };
  }
  const tick = () => new Promise((r) => setTimeout(r, 0));

  test('a teleport far away waits for its ground, then lands the figure there after one step (no fall, no jump back)', async () => {
    const { sim, s, streamer, stall, release } = await tiled();
    stall();
    const target = { x: 1300, z: 0 };
    const unfocus = streamer.focus(target);
    let landed = false;
    const moved = s.moveTo(target, streamer.settle()).then(() => { landed = true; unfocus(); });
    for (let i = 0; i < 5; i++) {
      s.frame(1 / 60, NEUTRAL_INPUT(0));
      await tick();
    }
    // the ground there is still loading: the figure plays on where it was
    expect(landed).toBe(false);
    expect(sim.player(7).pos.x).toBeCloseTo(0, 0);
    release();
    await tick();
    await tick();
    expect(sim.tiled!.loaded('6_0')).toBe(true);
    const steps = s.steps;
    s.frame(1 / 60, NEUTRAL_INPUT(0)); // the first step after the ground came: then the figure goes there
    await moved;
    expect(s.steps).toBe(steps + 2); // (one step without the figure, then the frame's own)
    expect(sim.player(7).pos.x).toBeCloseTo(1300, 0);
    for (let i = 0; i < 60; i++) {
      s.frame(1 / 60, NEUTRAL_INPUT(0));
      streamer.update();
      await tick();
    }
    const p = sim.player(7);
    expect([Math.round(p.pos.x), p.char.grounded, Math.abs(p.pos.y) < 0.2]).toEqual([1300, true, true]);
  }, 60_000);

  test('walking towards ground that does not load: the simulation holds before its edge instead of letting the figure fall', async () => {
    const { sim, s, streamer, stall } = await tiled({ x: 0, z: -60 }); // (beside car 0's row)
    stall(); // nothing the sim has not fetched yet arrives (as a tile that keeps failing)
    const run: PlayerInput = { ...NEUTRAL_INPUT(Math.PI / 2), forward: 1, run: true };
    for (let i = 0; i < 2000 && !s.held; i++) {
      s.frame(1 / 12, run); // (5 steps a frame)
      streamer.update();
      await tick();
    }
    const at = sim.player(7).pos, steps = s.steps;
    expect(s.held).toBe(true);
    // loaded: the chunks 0_* (needed around the spawn) and 1_* (want, fetched ahead at the start); it stopped
    // HOLD_MARGIN before x = 400, on the ground
    expect(at.x).toBeGreaterThan(400 - HOLD_MARGIN - 3);
    expect(at.x).toBeLessThan(400 - HOLD_MARGIN + 1);
    expect(sim.player(7).char.grounded).toBe(true);
    for (let i = 0; i < 30; i++) s.frame(1 / 60, run);
    expect(s.steps).toBe(steps);
    expect(sim.player(7).pos).toEqual(at);
  }, 60_000);

  test('held at the edge of loaded ground: taps then do nothing afterwards, and a teleport onto loaded ground lands', async () => {
    const { sim, s, streamer, stall } = await tiled({ x: 0, z: -60 });
    stall();
    const run: PlayerInput = { ...NEUTRAL_INPUT(Math.PI / 2), forward: 1, run: true };
    for (let i = 0; i < 2000 && !s.held; i++) {
      s.frame(1 / 12, run);
      streamer.update();
      await tick();
    }
    expect(s.held).toBe(true);
    // E pressed while held (beside nothing); then a teleport beside car 0 (loaded ground): the press must not get it in
    for (let i = 0; i < 10; i++) s.frame(1 / 60, { ...NEUTRAL_INPUT(0), use: true });
    const target = { x: 190, z: -2.5 };
    const release = streamer.focus(target);
    const moved = s.moveTo(target, streamer.settleAt(target)).then(() => 'moved', (e: unknown) => String(e));
    const events: string[] = [];
    for (let i = 0; i < 120; i++) {
      for (const e of s.frame(1 / 60, NEUTRAL_INPUT(0))) events.push(e.t);
      streamer.update();
      await tick();
    }
    release();
    expect(await moved).toBe('moved');
    const p = sim.player(7);
    expect([Math.round(p.pos.x), Math.round(p.pos.z + 0.5), p.mode, s.held]).toEqual([190, -2, 'walk', false]);
    expect(events).not.toContain('enter');
  }, 60_000);

  test('held at the edge, teleported to a spot without terrain: rejected, the figure untouched and still held, frame() never throws', async () => {
    const { sim, s, streamer, stall } = await tiled({ x: 0, z: -60 });
    stall();
    const run: PlayerInput = { ...NEUTRAL_INPUT(Math.PI / 2), forward: 1, run: true };
    for (let i = 0; i < 2000 && !s.held; i++) {
      s.frame(1 / 12, run);
      streamer.update();
      await tick();
    }
    expect(s.held).toBe(true);
    const at = sim.player(7).pos;
    // in loaded chunk 0_0 but beyond the strip's terrain (z −100 … 100): its ground is "ready", there is no terrain
    const target = { x: 100, z: 150 };
    expect(sim.tiled!.ready([target])).toBe(true);
    const moved = s.moveTo(target, streamer.settleAt(target)).then(() => 'moved', (e: unknown) => String(e));
    for (let i = 0; i < 10; i++) {
      expect(() => s.frame(1 / 60, NEUTRAL_INPUT(0))).not.toThrow();
      streamer.update();
      await tick();
    }
    expect(await moved).toMatch(/no ground/);
    expect(sim.hasPlayer(7)).toBe(true);
    expect(sim.player(7).pos).toEqual(at);
    expect(s.held).toBe(true);
  }, 60_000);

  test('a teleport replaced by a later one is rejected (its focus can be released)', async () => {
    const { s, streamer, stall } = await tiled();
    stall();
    const first = s.moveTo({ x: 1300, z: 0 }, streamer.settleAt({ x: 1300, z: 0 })).then(() => 'moved', (e: unknown) => String(e));
    void s.moveTo({ x: 1000, z: 0 }, new Promise(() => {}));
    expect(await first).toMatch(/replaced/);
  });

  test('a teleport beyond the terrain fails and leaves the figure where it was', async () => {
    const { sim, s, streamer } = await tiled();
    const target = { x: 1650, z: 0 }; // (the strip's terrain ends at x = 1600)
    const unfocus = streamer.focus(target);
    const moved = s.moveTo(target, streamer.settle()).then(() => 'moved', (e: unknown) => String(e));
    for (let i = 0; i < 5; i++) {
      s.frame(1 / 60, NEUTRAL_INPUT(0));
      await tick();
    }
    expect(await moved).toMatch(/no ground/);
    unfocus();
    expect(sim.player(7).pos.x).toBeCloseTo(0, 0);
    s.frame(1 / 60, NEUTRAL_INPUT(0));
  }, 60_000);
});
