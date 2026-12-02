import type { MapLayers } from './tiles';
import { worldToScreen, type MapView } from './view';

export type Label = { text: string; sx: number; sy: number; angle: number; kind: 'road' | 'square' | 'stop' }; // angle in rad, centre of the text

const TEXT_H = 14;
const MARGIN = 4;
const SAME_NAME_DIST = 300;
const FIT = 1.2;
const STOP_OFFSET = 10;

const MAIN = new Set(['primary', 'secondary']);
const MINOR_ROADS = new Set(['tertiary', 'residential', 'unclassified']);

/** Smallest scale (px/m) at which labels of this kind are shown. Road kinds are OSM highway values. */
export function minScaleFor(kind: string): number {
  if (kind === 'square') return 0.8;
  if (kind === 'stop') return 1.0;
  if (MAIN.has(kind)) return 0;
  if (MINOR_ROADS.has(kind)) return 0.6;
  return 1.5;
}

const rank = (kind: string): number => (MAIN.has(kind) ? (kind === 'primary' ? 0 : 1) : MINOR_ROADS.has(kind) ? 2 : 3);

type Box = { x: number; y: number; hw: number; hh: number; c: number; s: number };

function boxOf(sx: number, sy: number, angle: number, textW: number): Box {
  return { x: sx, y: sy, hw: textW / 2 + MARGIN / 2, hh: TEXT_H / 2 + MARGIN / 2, c: Math.cos(angle), s: Math.sin(angle) };
}

/** Separating-axis test for two oriented boxes. */
function intersects(a: Box, b: Box): boolean {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  for (const [ax, ay] of [[a.c, a.s], [-a.s, a.c], [b.c, b.s], [-b.s, b.c]] as const) {
    const proj = (q: Box) => q.hw * Math.abs(q.c * ax + q.s * ay) + q.hh * Math.abs(-q.s * ax + q.c * ay);
    if (Math.abs(dx * ax + dy * ay) > proj(a) + proj(b)) return false;
  }
  return true;
}

/** Direction of a segment folded into (-PI/2, PI/2] so text is never upside down. */
function readableAngle(dx: number, dy: number): number {
  let a = Math.atan2(dy, dx);
  if (a > Math.PI / 2) a -= Math.PI;
  else if (a <= -Math.PI / 2) a += Math.PI;
  return a;
}

const MAX_TURN = Math.PI / 6;

/**
 * Longest "Teilstück": a run of consecutive segments whose direction stays within MAX_TURN of the run's start-to-end
 * direction. Returns its midpoint (by length), angle and the road's total screen length; null if no run reaches minLen.
 */
function bestRun(
  pts: { sx: number; sy: number }[], minLen: number, onScreen: (sx: number, sy: number) => boolean,
): { sx: number; sy: number; angle: number; total: number } | null {
  const n = pts.length - 1;
  const segLen: number[] = [];
  const segAng: number[] = [];
  let total = 0;
  for (let k = 0; k < n; k++) {
    const dx = pts[k + 1]!.sx - pts[k]!.sx;
    const dy = pts[k + 1]!.sy - pts[k]!.sy;
    segLen.push(Math.hypot(dx, dy));
    segAng.push(Math.atan2(dy, dx));
    total += segLen[k]!;
  }
  let best: { i: number; j: number; len: number } | null = null;
  for (let i = 0; i < n; i++) {
    let len = 0;
    for (let j = i; j < n; j++) {
      len += segLen[j]!;
      const dir = Math.atan2(pts[j + 1]!.sy - pts[i]!.sy, pts[j + 1]!.sx - pts[i]!.sx);
      let ok = true;
      for (let k = i; k <= j && ok; k++) {
        if (segLen[k]! === 0) continue;
        let d = Math.abs(segAng[k]! - dir) % (2 * Math.PI);
        if (d > Math.PI) d = 2 * Math.PI - d;
        ok = d <= MAX_TURN;
      }
      if (!ok) break;
      if (len >= minLen && (!best || len > best.len)) {
        const mid = midpoint(pts, segLen, i, j, len / 2);
        if (onScreen(mid.sx, mid.sy)) best = { i, j: j + 1, len };
      }
    }
  }
  if (!best) return null;
  const mid = midpoint(pts, segLen, best.i, best.j - 1, best.len / 2);
  const a = pts[best.i]!;
  const b = pts[best.j]!;
  return { ...mid, angle: readableAngle(b.sx - a.sx, b.sy - a.sy), total };
}

function midpoint(pts: { sx: number; sy: number }[], segLen: number[], i: number, j: number, half: number): { sx: number; sy: number } {
  let acc = 0;
  for (let k = i; k <= j; k++) {
    const l = segLen[k]!;
    if (acc + l >= half && l > 0) {
      const t = (half - acc) / l;
      return { sx: pts[k]!.sx + (pts[k + 1]!.sx - pts[k]!.sx) * t, sy: pts[k]!.sy + (pts[k + 1]!.sy - pts[k]!.sy) * t };
    }
    acc += l;
  }
  return { sx: pts[j + 1]!.sx, sy: pts[j + 1]!.sy };
}

type Candidate = { text: string; sx: number; sy: number; angle: number; w: number; kind: Label['kind']; rank: number; len: number };

/** Labels of the roads, squares and tram stops in `data` (what lies in the view), most important first, none overlapping. */
export function placeLabels(data: Pick<MapLayers, 'roads' | 'squares' | 'tramStops'>, v: MapView, measure: (text: string) => number): Label[] {
  const onScreen = (sx: number, sy: number) => sx >= 0 && sy >= 0 && sx <= v.w && sy <= v.h;
  const cands: Candidate[] = [];

  if (v.scale >= minScaleFor('stop')) {
    for (const s of data.tramStops) {
      if (!s.name) continue;
      const p = worldToScreen(v, s.x, s.z);
      if (onScreen(p.sx, p.sy)) cands.push({ text: s.name, sx: p.sx, sy: p.sy - STOP_OFFSET, angle: 0, w: measure(s.name), kind: 'stop', rank: -2, len: 0 });
    }
  }

  if (v.scale >= minScaleFor('square')) {
    for (const sq of data.squares) {
      if (!sq.name || sq.pts.length < 2) continue;
      let mx = 0, mz = 0;
      const n = sq.pts.length / 2;
      for (let k = 0; k < sq.pts.length; k += 2) { mx += sq.pts[k]!; mz += sq.pts[k + 1]!; }
      const p = worldToScreen(v, mx / n, mz / n);
      if (onScreen(p.sx, p.sy)) cands.push({ text: sq.name, sx: p.sx, sy: p.sy, angle: 0, w: measure(sq.name), kind: 'square', rank: -1, len: 0 });
    }
  }

  for (const r of data.roads) {
    if (!r.name || r.pts.length < 4 || v.scale < minScaleFor(r.kind)) continue;
    const w = measure(r.name);
    const pts: { sx: number; sy: number }[] = [];
    for (let k = 0; k < r.pts.length; k += 2) pts.push(worldToScreen(v, r.pts[k]!, r.pts[k + 1]!));
    const best = bestRun(pts, FIT * w, onScreen);
    if (best) cands.push({ text: r.name, sx: best.sx, sy: best.sy, angle: best.angle, w, kind: 'road', rank: rank(r.kind), len: best.total });
  }

  cands.sort((a, b) => a.rank - b.rank || b.len - a.len);

  const placed: Label[] = [];
  const boxes: Box[] = [];
  const byName = new Map<string, Label[]>();
  for (const c of cands) {
    if (c.kind === 'road' && byName.get(c.text)?.some((o) => Math.hypot(o.sx - c.sx, o.sy - c.sy) < SAME_NAME_DIST)) continue;
    const box = boxOf(c.sx, c.sy, c.angle, c.w);
    if (boxes.some((b) => intersects(b, box))) continue;
    const label: Label = { text: c.text, sx: c.sx, sy: c.sy, angle: c.angle, kind: c.kind };
    placed.push(label);
    boxes.push(box);
    if (c.kind === 'road') (byName.get(c.text) ?? byName.set(c.text, []).get(c.text)!).push(label);
  }
  return placed;
}
