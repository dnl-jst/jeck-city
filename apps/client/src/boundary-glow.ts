import { AdditiveBlending, BufferAttribute, BufferGeometry, Color, DoubleSide, Mesh, ShaderMaterial, Vector2, type Scene } from 'three';
import { TUNING } from '@nn/shared';

/** m, the curtain is cut into pieces at most this long, so its foot follows the terrain. */
export const GLOW_STEP = 4;
/** m, the curtain reaches this far above the ground (the invisible physics wall's height). */
export const GLOW_HEIGHT = TUNING.world.boundaryWallHeight;
/** m, the foot starts this far under the ground: no seam where the terrain dips between two samples. */
const GLOW_SINK = 0.3;
/** m, horizontal distance from the player at which the curtain starts to show / is fully lit. */
export const GLOW_FADE_FAR = 40;
export const GLOW_FADE_NEAR = 6;
/** The map's boundary gold (MAP_STYLE.boundary), a bit more saturated: it glows additively. */
const GLOW_COLOR = new Color(1.0, 0.72, 0.32);
/** s, the shader clock wraps after this; both animation speeds make whole turns per loop, so the wrap does not jump. */
const LOOP_S = 600;
const DRIFT = (2 * Math.PI * 120) / LOOP_S; // rad/s, stripes along the wall
const RISE = (2 * Math.PI * 210) / LOOP_S; // rad/s, bands up the wall

/** One piece of the ring between two of its points: ends, the ring's own heights there, metres along the ring at its start. */
export type RingSegment = { i: number; x0: number; z0: number; x1: number; z1: number; y0: number; y1: number; u0: number };

/** The pieces of the closed ring `b` (x,z pairs; heights `ys`, one per point, 0 without), repeated points left out. */
export function ringPieces(b: Float32Array, ys?: Float32Array): RingSegment[] {
  const n = b.length / 2, out: RingSegment[] = [];
  let u = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n; // the ring is closed: the last point connects back to the first
    const x0 = b[2 * i]!, z0 = b[2 * i + 1]!, x1 = b[2 * j]!, z1 = b[2 * j + 1]!;
    const len = Math.hypot(x1 - x0, z1 - z0);
    if (len < 1e-6) continue; // repeated closing point
    out.push({ i, x0, z0, x1, z1, y0: ys?.[i] ?? 0, y1: ys?.[j] ?? 0, u0: u });
    u += len;
  }
  return out;
}

/**
 * The curtain's geometry over `segs` (ring order): one vertical quad strip per run of consecutive pieces, from
 * `ground(x, z) - sink` up to `ground + height`, cut every `step` m at most. uv: u = metres along the ring, v = 0 at the
 * ground, 1 on top. Where ground is null (its tile is not loaded) the foot follows the ring's own heights (linear).
 */
export function curtainOf(segs: readonly RingSegment[], ground: (x: number, z: number) => number | null, step = GLOW_STEP, height = GLOW_HEIGHT): BufferGeometry {
  const xs: number[] = [], zs: number[] = [], us: number[] = [], rys: number[] = [], index: number[] = [];
  const close = (s: RingSegment): void => {
    xs.push(s.x1);
    zs.push(s.z1);
    us.push(s.u0 + Math.hypot(s.x1 - s.x0, s.z1 - s.z0));
    rys.push(s.y1);
  };
  segs.forEach((s, k) => {
    const len = Math.hypot(s.x1 - s.x0, s.z1 - s.z0), pieces = Math.ceil(len / step);
    for (let p = 0; p < pieces; p++) {
      const c = xs.length;
      xs.push(s.x0 + ((s.x1 - s.x0) * p) / pieces);
      zs.push(s.z0 + ((s.z1 - s.z0) * p) / pieces);
      us.push(s.u0 + (len * p) / pieces);
      rys.push(s.y0 + ((s.y1 - s.y0) * p) / pieces);
      const a = 2 * c, t = a + 1, a2 = a + 2, t2 = a + 3;
      index.push(a, a2, t, t, a2, t2);
    }
    // the run ends here (the next piece is not the next of the ring): its last column
    const next = segs[k + 1];
    if (!next || next.u0 !== s.u0 + len) close(s);
  });
  const cols = xs.length;
  const pos = new Float32Array(cols * 2 * 3), uv = new Float32Array(cols * 2 * 2);
  for (let c = 0; c < cols; c++) {
    const y = ground(xs[c]!, zs[c]!) ?? rys[c]!;
    pos.set([xs[c]!, y - GLOW_SINK, zs[c]!, xs[c]!, y + height, zs[c]!], c * 6);
    uv.set([us[c]!, -GLOW_SINK / height, us[c]!, 1], c * 4);
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(pos, 3));
  g.setAttribute('uv', new BufferAttribute(uv, 2));
  g.setIndex(index);
  g.computeBoundingSphere();
  return g;
}

/** The whole ring's curtain (see curtainOf): closed ring `b` (x,z pairs), heights `ys` where the ground is null. */
export function boundaryCurtain(
  b: Float32Array, ground: (x: number, z: number) => number | null, step = GLOW_STEP, height = GLOW_HEIGHT, ys?: Float32Array,
): BufferGeometry {
  return curtainOf(ringPieces(b, ys), ground, step, height);
}

/** m: the curtain is built for the ring within this distance of the focus (it shows within GLOW_FADE_FAR)… */
export const GLOW_REACH = 120;
/** …and built again when the focus moved this far, or the loaded ground changed (refresh). */
export const GLOW_REBUILD_MOVE = 40;
/** m: the cells the ring's pieces are sorted into. */
const CELL = 100;

/** Distance from (x, z) to the piece. */
function segmentDistance(s: RingSegment, x: number, z: number): number {
  const dx = s.x1 - s.x0, dz = s.z1 - s.z0, l2 = dx * dx + dz * dz;
  const t = l2 > 0 ? Math.min(1, Math.max(0, ((x - s.x0) * dx + (z - s.z0) * dz) / l2)) : 0;
  return Math.hypot(s.x0 + dx * t - x, s.z0 + dz * t - z);
}

/**
 * The ring's pieces sorted into CELL-sized cells, so that the pieces near a point are found without looking at the
 * others. visited: pieces looked at by the last `near` (tests).
 */
export class RingIndex {
  private readonly cells = new Map<string, number[]>();
  visited = 0;

  constructor(readonly segs: readonly RingSegment[]) {
    segs.forEach((s, k) => {
      for (let cx = Math.floor(Math.min(s.x0, s.x1) / CELL); cx <= Math.floor(Math.max(s.x0, s.x1) / CELL); cx++) {
        for (let cz = Math.floor(Math.min(s.z0, s.z1) / CELL); cz <= Math.floor(Math.max(s.z0, s.z1) / CELL); cz++) {
          const key = `${cx}_${cz}`;
          const list = this.cells.get(key);
          if (list) list.push(k);
          else this.cells.set(key, [k]);
        }
      }
    });
  }

  /** The pieces within `r` of (x, z), in ring order. */
  near(x: number, z: number, r: number): RingSegment[] {
    const hit = new Set<number>();
    this.visited = 0;
    for (let cx = Math.floor((x - r) / CELL); cx <= Math.floor((x + r) / CELL); cx++) {
      for (let cz = Math.floor((z - r) / CELL); cz <= Math.floor((z + r) / CELL); cz++) {
        for (const k of this.cells.get(`${cx}_${cz}`) ?? []) {
          if (hit.has(k)) continue;
          this.visited++;
          if (segmentDistance(this.segs[k]!, x, z) <= r) hit.add(k);
        }
      }
    }
    return [...hit].sort((a, b) => a - b).map((k) => this.segs[k]!);
  }
}

/**
 * A softly glowing light curtain along the play-area boundary, where the invisible physics walls stand. It only
 * lights up near the player (fully at GLOW_FADE_NEAR, gone beyond GLOW_FADE_FAR): seen from afar the city has no
 * wall of light over its roofs. Brightest at the foot, fading upwards; slow vertical stripes drift along it and
 * soft bands rise up it, so it reads as a barrier and not as a glass pane.
 */
export class BoundaryGlow {
  readonly mesh: Mesh;
  private readonly mat: ShaderMaterial;
  private readonly index: RingIndex;
  /** Where the curtain was last built around (null: build on the next update). */
  private builtAt: { x: number; z: number } | null = null;

  /**
   * ring: the version 3 manifest's boundary ([x, y, z] per point, closed); ground: the loaded tiles' terrain (null where
   * none is loaded: the ring's heights then). Only the ring near the focus is built (GLOW_REACH), again when the focus
   * moved GLOW_REBUILD_MOVE or refresh() says the loaded ground changed.
   */
  constructor(scene: Scene, ring: readonly (readonly [number, number, number])[], private readonly ground: (x: number, z: number) => number | null) {
    this.index = new RingIndex(ringPieces(new Float32Array(ring.flatMap(([x, , z]) => [x, z])), new Float32Array(ring.map(([, y]) => y))));
    this.mat = new ShaderMaterial({
      uniforms: {
        time: { value: 0 },
        focus: { value: new Vector2() },
        color: { value: GLOW_COLOR },
        strength: { value: 1 },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        varying vec2 vXZ;
        void main() {
          vUv = uv;
          vec4 w = modelMatrix * vec4(position, 1.0);
          vXZ = w.xz;
          gl_Position = projectionMatrix * viewMatrix * w;
        }`,
      fragmentShader: /* glsl */ `
        uniform float time;
        uniform vec2 focus;
        uniform vec3 color;
        uniform float strength;
        varying vec2 vUv;
        varying vec2 vXZ;
        void main() {
          float near = smoothstep(${GLOW_FADE_FAR.toFixed(1)}, ${GLOW_FADE_NEAR.toFixed(1)}, distance(vXZ, focus));
          if (near <= 0.0) discard;
          float v = clamp(vUv.y, 0.0, 1.0);
          float fade = pow(1.0 - v, 0.9);                                   // bright at the foot, gone at the top
          float foot = exp(-v * 14.0);                                      // a bright seam along the ground
          float stripes = 0.45 + 0.55 * sin(vUv.x * 2.4 - time * ${DRIFT.toFixed(5)});      // drifting along the wall
          float bands = 0.75 + 0.25 * sin(v * 18.0 - time * ${RISE.toFixed(5)});           // rising up it
          float a = (0.85 * fade * stripes * bands + 1.2 * foot + 0.12 * fade) * near * strength;
          gl_FragColor = vec4(color * a, 1.0);
        }`,
      transparent: true,
      blending: AdditiveBlending,
      depthWrite: false,
      side: DoubleSide,
      fog: false,
    });
    this.mesh = new Mesh(new BufferGeometry(), this.mat);
    this.mesh.frustumCulled = false; // (rebuilt around the focus: small; culling it saves nothing)
    this.mesh.renderOrder = 2; // after the opaque city and the other transparent surfaces it overlaps
    this.mesh.visible = false;
    scene.add(this.mesh);
  }

  /** The loaded ground changed: the curtain is built again on the next update. */
  refresh(): void {
    this.builtAt = null;
  }

  /** Ring pieces in the curtain now, and looked at by its last build (dev, tests). */
  stats(): { pieces: number; visited: number; columns: number } {
    return { pieces: this.pieces, visited: this.index.visited, columns: this.mesh.geometry.getAttribute('position')?.count / 2 || 0 };
  }

  private pieces = 0;

  private build(x: number, z: number): void {
    this.builtAt = { x, z };
    const segs = this.index.near(x, z, GLOW_REACH);
    this.pieces = segs.length;
    const old = this.mesh.geometry;
    this.mesh.geometry = segs.length > 0 ? curtainOf(segs, this.ground) : new BufferGeometry();
    this.mesh.visible = segs.length > 0;
    old.dispose();
  }

  /** dt: s; (x, z): where the player is; night 0..1: an additive glow needs more in the daylight to show. */
  update(dt: number, x: number, z: number, night: number): void {
    if (!this.builtAt || Math.hypot(x - this.builtAt.x, z - this.builtAt.z) > GLOW_REBUILD_MOVE) this.build(x, z);
    const u = this.mat.uniforms;
    u.time!.value = (u.time!.value + dt) % LOOP_S; // wraps: stays precise in float32 on long sessions
    (u.focus!.value as Vector2).set(x, z);
    u.strength!.value = 1.6 - 0.8 * night;
  }
}
