import {
  AdditiveBlending, BoxGeometry, BufferAttribute, BufferGeometry, CanvasTexture, Color, CylinderGeometry,
  DoubleSide, DynamicDrawUsage, Group, InstancedMesh, Matrix4, Mesh, MeshStandardMaterial,
  Object3D, Points, PointsMaterial, Quaternion, SRGBColorSpace, Vector3, type Scene, type Texture,
} from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { TreeLevel, TreeVariant } from './trees';
import { chunkKey, heightAt, propHash as hash, treeScale, type PropPose, type TerrainGrid, type WorldManifest } from '@nn/shared';

/** Street trees are drawn only within this distance of the camera (m)… */
export const TREE_RENDER_RADIUS = 250;
/** …and cast shadows only within this one… */
export const TREE_SHADOW_RADIUS = 80;
/** …both sets rebuilt only after the camera moved more than this since the last rebuild (m). */
export const TREE_REBUILD_MOVE = 20;

type XZ = { x: number; z: number };

/**
 * Indices (ascending) of the trees in loaded chunks (`inside`) within `shadow` of (x, z) — drawn with shadows — and
 * of those between `shadow` and `radius` — drawn without.
 */
export function treeSets(trees: readonly (readonly [number, number])[], x: number, z: number, inside: (x: number, z: number) => boolean = () => true, shadow = TREE_SHADOW_RADIUS, radius = TREE_RENDER_RADIUS): { near: number[]; far: number[] } {
  const near: number[] = [], far: number[] = [];
  trees.forEach(([tx, tz], i) => {
    const d2 = (tx - x) ** 2 + (tz - z) ** 2;
    if (d2 > radius * radius || !inside(tx, tz)) return;
    (d2 <= shadow * shadow ? near : far).push(i);
  });
  return { near, far };
}

/** Whether the tree sets must be rebuilt: never built, or the camera moved more than TREE_REBUILD_MOVE since. */
export const needsTreeRebuild = (last: XZ | null, x: number, z: number): boolean =>
  !last || Math.hypot(x - last.x, z - last.z) > TREE_REBUILD_MOVE;

/** Height of the lamp's light source above ground (m). */
export const LAMP_LIGHT_Y = 5.55;

const UP = new Vector3(0, 1, 0);
const tq = new Quaternion(), ts = new Vector3(), tp = new Vector3();

/** Ground height at (x, z), null where it is not known (a tiled world: the chunk is not loaded). */
export type Ground = (x: number, z: number) => number | null;

/** The whole terrain grid as a Ground. */
export const gridGround = (t: TerrainGrid): Ground => (x, z) => heightAt(t, x, z);

/** Instance matrix of a lamp at (x, z) standing on the ground; `light` is where its lantern glows; null without ground. */
export function lampMatrix(ground: Ground, x: number, z: number, out: Matrix4): { light: { x: number; y: number; z: number } } | null {
  const y = ground(x, z);
  if (y === null) return null;
  out.makeTranslation(x, y, z);
  return { light: { x, y: y + LAMP_LIGHT_Y, z } };
}

/**
 * Instance matrix of a tree at (x, z) on the ground: random yaw and size from the position hash (overall scale
 * treeScale, the same as the trunk collider of StreetProps); null without ground.
 */
export function treeMatrix(ground: Ground, x: number, z: number, out: Matrix4): Matrix4 | null {
  const y = ground(x, z);
  if (y === null) return null;
  const k = treeScale(x, z);
  tq.setFromAxisAngle(UP, hash(x, z, 2) * Math.PI * 2);
  return out.compose(tp.set(x, y, z), tq, ts.set(k * (0.9 + 0.2 * hash(x, z, 3)), k, k * (0.9 + 0.2 * hash(x, z, 4))));
}

type Sign = NonNullable<WorldManifest['shops'][number]['sign']>;

/**
 * Corners (bottom left, bottom right, top right, top left as seen from the street) of a w × h sign board
 * centred at (sign.x, sign.y, sign.z); sign.y already includes the building's base height.
 */
export function signCorners(sign: Sign, w: number, h: number): [number, number, number][] {
  const nx = Math.sin(sign.heading), nz = Math.cos(sign.heading);
  // local +x of a plane rotated by heading: (cos h, −sin h) — the reader's right when facing the wall
  const rx = nz, rz = -nx;
  return ([[-1, -1], [1, -1], [1, 1], [-1, 1]] as const).map(([a, b]) => [sign.x + rx * a * w / 2, sign.y + b * h / 2, sign.z + rz * a * w / 2]);
}

/** Merged, non-indexed copy of geometries (mergeGeometries needs uniform indexing). */
function merge(parts: BufferGeometry[]): BufferGeometry {
  const g = mergeGeometries(parts.map((p) => (p.index ? p.toNonIndexed() : p)));
  if (!g) throw new Error('props: geometry merge failed');
  return g;
}

/** Köln street lamp, ~6 m: base, slim mast, lantern (glass, separate mesh) and a dark cap. */
function lampGeometries(): { metal: BufferGeometry; glass: BufferGeometry } {
  const base = new CylinderGeometry(0.16, 0.2, 0.9, 8).translate(0, 0.45, 0);
  const mast = new CylinderGeometry(0.06, 0.1, 4.6, 8).translate(0, 0.9 + 2.3, 0);
  const collar = new CylinderGeometry(0.14, 0.08, 0.25, 8).translate(0, 5.6 - 0.3 - 0.12, 0);
  const cap = new CylinderGeometry(0.08, 0.36, 0.28, 8).translate(0, 5.6 + 0.28 + 0.14, 0);
  const finial = new CylinderGeometry(0.02, 0.05, 0.25, 6).translate(0, 5.6 + 0.42 + 0.12, 0);
  const glass = new CylinderGeometry(0.3, 0.17, 0.58, 8).translate(0, 5.6, 0);
  return { metal: merge([base, mast, collar, cap, finial]), glass };
}

/** Radial glow sprite for the lamp halos. */
function glowTexture(): Texture {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, 'rgba(255,230,190,1)');
  grad.addColorStop(0.25, 'rgba(255,200,130,0.45)');
  grad.addColorStop(1, 'rgba(255,170,90,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  const t = new CanvasTexture(c);
  t.colorSpace = SRGBColorSpace;
  return t;
}

/** Stop sign: German green-on-yellow H plus the stop name, as a texture. */
function stopSignTexture(name: string): Texture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 320;
  const g = c.getContext('2d')!;
  g.fillStyle = '#f1f1ec';
  g.fillRect(0, 0, 256, 320);
  g.fillStyle = '#f5c400';
  g.beginPath();
  g.arc(128, 104, 82, 0, Math.PI * 2);
  g.fill();
  g.lineWidth = 8;
  g.strokeStyle = '#1d7a3a';
  g.stroke();
  g.fillStyle = '#1d7a3a';
  g.font = 'bold 120px system-ui, sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText('H', 128, 110);
  g.fillStyle = '#1b1b1b';
  // wrap the name at '/' and spaces into at most 3 lines that fit
  const words = name.replace('/', '/ ').split(' ');
  const lines: string[] = [];
  g.font = 'bold 38px system-ui, sans-serif';
  for (const w of words) {
    const last = lines[lines.length - 1];
    if (last !== undefined && g.measureText(`${last} ${w}`).width < 232) lines[lines.length - 1] = `${last}${last.endsWith('/') ? '' : ' '}${w}`;
    else lines.push(w);
  }
  lines.slice(0, 3).forEach((l, i) => g.fillText(l, 128, 226 + i * 40, 244));
  const t = new CanvasTexture(c);
  t.colorSpace = SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

/** One tram stop: shelter (posts, roof, back glass, bench) and a sign post, open towards +z before rotation. */
function stopGroup(stop: WorldManifest['tramStops'][number], y: number, frameMat: MeshStandardMaterial, glassMat: MeshStandardMaterial): Group {
  const box = (w: number, h: number, d: number, x: number, y: number, z: number) => new BoxGeometry(w, h, d).translate(x, y, z);
  const frame = merge([
    ...[-1.9, 1.9].flatMap((x) => [box(0.08, 2.5, 0.08, x, 1.25, -0.6), box(0.08, 2.5, 0.08, x, 1.25, 0.6)]),
    box(4.2, 0.12, 1.6, 0, 2.56, 0), // roof
    box(2.4, 0.06, 0.4, 0, 0.48, -0.35), // bench seat
    box(0.06, 0.45, 0.06, -1.0, 0.24, -0.35), box(0.06, 0.45, 0.06, 1.0, 0.24, -0.35),
    box(0.07, 3.1, 0.07, 3.0, 1.55, 0.4), // sign post
  ]);
  const group = new Group();
  const f = new Mesh(frame, frameMat);
  const glass = new Mesh(merge([box(3.8, 2.1, 0.03, 0, 1.3, -0.62), box(0.03, 2.1, 1.1, -1.9, 1.3, 0)]), glassMat);
  const signMat = new MeshStandardMaterial({ map: stopSignTexture(stop.name), roughness: 0.5, side: DoubleSide });
  const sign = new Mesh(new BoxGeometry(0.62, 0.78, 0.03).translate(3.0, 2.85, 0.44), [frameMat, frameMat, frameMat, frameMat, signMat, signMat]);
  sign.name = 'stopSign';
  f.castShadow = sign.castShadow = true;
  f.receiveShadow = true;
  group.add(f, glass, sign);
  group.position.set(stop.x, y, stop.z);
  // open front (+z) faces the track, which lies left of the heading: left of (sin h, cos h) is (cos h, −sin h)
  group.rotation.y = stop.heading + Math.PI / 2;
  group.name = `stop:${stop.name}`;
  return group;
}

/** Sign board height (m); fits inside the sign band (centred at SIGN_Y above the building base, @nn/shared). */
export const SIGN_H = 0.6;
/** Sign atlas: boards 64 px high, at most 416 px wide, shelf-packed into rows 2048 px wide with 4 px gaps (mipmaps). */
const ATLAS_W = 2048, CELL_H = 64, CELL_MAX_W = 416, GAP = 4;

/** Board colours (background, ink) of the sign styles. */
const SIGN_STYLES: [string, string][] = [
  ['#1f3b2c', '#f1e7cc'], ['#5a1a22', '#f6e3b8'], ['#1c2a4a', '#f2f0e6'], ['#18181a', '#f2c46b'],
  ['#ece4d0', '#2a2622'], ['#7a4a1c', '#fbeed2'], ['#f3f1ea', '#1d4f7a'], ['#2e5a5a', '#ffffff'],
];

/** Deterministic small hash of a string. */
function strHash(t: string): number {
  let h = 2166136261;
  for (let i = 0; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 16777619);
  return h >>> 0;
}

/**
 * All shop signs as one mesh: every distinct label is drawn once into a shelf-packed canvas atlas,
 * every sign is a quad on its building's street-facing wall that maps its label's cell. The quad's front
 * (+z before rotation) faces outwards along the sign heading, so the text reads left to right from the street.
 */
export function buildShopSigns(shops: WorldManifest['shops'], material: MeshStandardMaterial): Mesh | null {
  const signed = shops.filter((s) => s.sign);
  if (!signed.length) return null;
  const labels = [...new Set(signed.map((s) => s.label))];
  const c = document.createElement('canvas');
  const g = c.getContext('2d')!;
  const style = (label: string) => {
    const h = strHash(label);
    return { colors: SIGN_STYLES[h % SIGN_STYLES.length]!, font: (h >>> 8) % 3 === 0 ? 'italic bold 37px Georgia, serif' : 'bold 35px system-ui, sans-serif' };
  };
  // measure, then shelf-pack the boards (each as wide as its text) into rows of the atlas
  const pad = 20;
  const boxes = labels.map((label) => {
    g.font = style(label).font;
    return { label, w: Math.min(CELL_MAX_W, Math.ceil(g.measureText(label).width) + pad * 2), x: 0, y: 0 };
  });
  let x = 0, y = 0;
  for (const b of boxes) {
    if (x + b.w > ATLAS_W) { x = 0; y += CELL_H + GAP; }
    b.x = x; b.y = y;
    x += b.w + GAP;
  }
  c.width = ATLAS_W;
  c.height = y + CELL_H;
  const used = new Map<string, { u0: number; u1: number; v0: number; v1: number; aspect: number }>();
  for (const { label, w, x: left, y: y0 } of boxes) {
    const { colors: [bg, ink], font } = style(label);
    g.fillStyle = bg;
    g.fillRect(left, y0, w, CELL_H);
    g.strokeStyle = ink;
    g.globalAlpha = 0.55;
    g.lineWidth = 2.5;
    g.strokeRect(left + 5.5, y0 + 5.5, w - 11, CELL_H - 11);
    g.globalAlpha = 1;
    g.font = font;
    g.fillStyle = ink;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(label, left + w / 2, y0 + CELL_H / 2 + 2, w - pad * 2);
    // half-texel inset against bleeding from neighbouring boards
    used.set(label, { u0: (left + 0.5) / c.width, u1: (left + w - 0.5) / c.width, v0: 1 - (y0 + CELL_H - 0.5) / c.height, v1: 1 - (y0 + 0.5) / c.height, aspect: w / CELL_H });
  }
  const tex = new CanvasTexture(c);
  tex.colorSpace = SRGBColorSpace;
  tex.anisotropy = 8;
  material.map = tex;
  material.emissiveMap = tex;
  material.needsUpdate = true;

  const pos = new Float32Array(signed.length * 12), nor = new Float32Array(signed.length * 12), uv = new Float32Array(signed.length * 8);
  const idx: number[] = [];
  signed.forEach((s, i) => {
    const sign = s.sign!;
    const cell = used.get(s.label)!;
    let w = SIGN_H * cell.aspect, h = SIGN_H;
    if (w > sign.width) { h *= sign.width / w; w = sign.width; }
    const nx = Math.sin(sign.heading), nz = Math.cos(sign.heading);
    const uvs = [[cell.u0, cell.v0], [cell.u1, cell.v0], [cell.u1, cell.v1], [cell.u0, cell.v1]] as const;
    signCorners(sign, w, h).forEach((corner, k) => {
      const [u, v] = uvs[k]!;
      pos.set(corner, (i * 4 + k) * 3);
      nor.set([nx, 0, nz], (i * 4 + k) * 3);
      uv.set([u, v], (i * 4 + k) * 2);
    });
    const o = i * 4;
    idx.push(o, o + 1, o + 2, o, o + 2, o + 3);
  });
  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(pos, 3));
  geo.setAttribute('normal', new BufferAttribute(nor, 3));
  geo.setAttribute('uv', new BufferAttribute(uv, 2));
  geo.setIndex(idx);
  geo.computeBoundingSphere();
  const mesh = new Mesh(geo, material);
  mesh.name = 'shopSigns';
  mesh.receiveShadow = true;
  return mesh;
}

/**
 * Street furniture: instanced lamps and tram stops in loaded chunks; trees in loaded chunks within 250 m of the
 * camera (shadows only within 80 m, updateTrees); all shop signs.
 */
export class Props {
  /** Lantern glass; Lighting drives its emissive intensity at night. */
  readonly lampGlass = new MeshStandardMaterial({ color: 0xdcd6c4, emissive: 0xffc98a, emissiveIntensity: 0, roughness: 0.2 });
  /** Additive halo sprites over the lanterns; Lighting drives the opacity. */
  readonly halo = new PointsMaterial({ size: 4, map: glowTexture(), transparent: true, depthWrite: false, blending: AdditiveBlending, opacity: 0, fog: true });
  private readonly lampMetal = new MeshStandardMaterial({ color: 0x2c3530, roughness: 0.55, metalness: 0.6 });
  private readonly stopFrame = new MeshStandardMaterial({ color: 0x4a5258, roughness: 0.5, metalness: 0.15 });
  private readonly stopGlass = new MeshStandardMaterial({ color: 0xbcd0d8, roughness: 0.05, metalness: 0.1, transparent: true, opacity: 0.25, depthWrite: false });
  /** Lantern glass of a knocked-down lamp: dark, it no longer glows. */
  private readonly deadGlass = new MeshStandardMaterial({ color: 0x6f6c62, roughness: 0.25 });
  private readonly lampGeo: { metal: BufferGeometry; glass: BufferGeometry };
  /** Knocked-down lamps by manifest index: single meshes that follow their physics bodies. */
  private readonly fallen = new Map<number, Group>();
  private loaded: ReadonlySet<string> = new Set();
  private readonly lamps: [InstancedMesh, InstancedMesh];
  /** Per tree variant, bark and leaves: trees within treeShadowRadius (casting shadows), and those beyond (not casting). */
  private readonly trees: { near: [InstancedMesh, InstancedMesh]; far: [InstancedMesh, InstancedMesh] }[];
  private lastTrees: XZ | null = null;
  private treeShadowRadius = TREE_SHADOW_RADIUS;
  private treeRadius = TREE_RENDER_RADIUS;
  private readonly haloPoints: Points;
  /** Tram shelters in the scene, by index in manifest.tramStops (names need not be unique). */
  private readonly stops = new Map<number, Group>();
  /** Shop sign boards; their lettering glows at night (setNight). */
  private readonly signMat = new MeshStandardMaterial({ color: 0xffffff, emissive: 0xffffff, emissiveIntensity: 0, roughness: 0.55 });

  /**
   * ground: the height under lamps, trees and shelters; where it is null (a tiled world: the chunk's sim tile is not
   * loaded) they are left out until a rebuild finds it.
   */
  constructor(private readonly scene: Scene, private readonly manifest: WorldManifest, private readonly ground: Ground, treeVariants: readonly TreeVariant[]) {
    const signs = buildShopSigns(manifest.shops, this.signMat);
    if (signs) scene.add(signs);
    const lg = this.lampGeo = lampGeometries();
    const n = manifest.lamps.length, t = manifest.trees.length;
    this.lamps = [new InstancedMesh(lg.metal, this.lampMetal, n), new InstancedMesh(lg.glass, this.lampGlass, n)];
    const pair = (v: TreeVariant, l: TreeLevel): [InstancedMesh, InstancedMesh] => {
      const p: [InstancedMesh, InstancedMesh] = [new InstancedMesh(l.bark, v.barkMat, t), new InstancedMesh(l.leaves, v.leafMat, t)];
      p[1].setColorAt(0, new Color()); // allocate instanceColor
      p[0].receiveShadow = p[1].receiveShadow = true;
      return p;
    };
    this.trees = treeVariants.map((v) => ({ near: pair(v, v.near), far: pair(v, v.far) }));
    const haloGeo = new BufferGeometry().setAttribute('position', new BufferAttribute(new Float32Array(n * 3), 3).setUsage(DynamicDrawUsage));
    this.haloPoints = new Points(haloGeo, this.halo);
    this.haloPoints.frustumCulled = false;
    for (const m of this.lamps) {
      m.count = 0;
      m.castShadow = true;
      m.frustumCulled = false; // instances spread over the whole loaded area
      scene.add(m);
    }
    for (const v of this.trees) {
      for (const m of [...v.near, ...v.far]) {
        m.count = 0;
        m.castShadow = v.near.includes(m);
        scene.add(m); // frustum-culled by the bounding sphere of the drawn instances
      }
    }
    scene.add(this.haloPoints);
  }

  /** night 0..1: lit shop signs after dark. */
  setNight(night: number): void {
    this.signMat.emissiveIntensity = 1.1 * night;
  }

  /** Lamp i was knocked over: it leaves the instanced (lit) set and becomes a dark single mesh; place it with syncFallen. */
  knockDown(i: number): void {
    if (this.fallen.has(i)) return;
    const g = new Group();
    const metal = new Mesh(this.lampGeo.metal, this.lampMetal);
    const glass = new Mesh(this.lampGeo.glass, this.deadGlass);
    metal.castShadow = glass.castShadow = true;
    g.add(metal, glass);
    g.name = `fallenLamp:${i}`;
    this.scene.add(g);
    this.fallen.set(i, g);
    this.rebuild(this.loaded);
  }

  /** Lamp i stands again: the dark single mesh goes, the lit instance is back. */
  standUp(i: number): void {
    const g = this.fallen.get(i);
    if (!g) return;
    this.scene.remove(g);
    this.fallen.delete(i);
    this.rebuild(this.loaded);
  }

  /** Indices of the lamps drawn knocked over. */
  fallenLamps(): number[] {
    return [...this.fallen.keys()];
  }

  /** Moves the knocked-down lamps to their physics poses (origin at the foot of the post); undefined: left where it is. */
  syncFallen(pose: (i: number) => PropPose | undefined): void {
    for (const [i, g] of this.fallen) {
      const p = pose(i);
      if (!p) continue;
      g.position.set(p.x, p.y, p.z);
      g.quaternion.set(p.qx, p.qy, p.qz, p.qw);
    }
  }

  /** Rebuilds the instance sets for the loaded chunks; call when that set changes (trees: at the last camera position). */
  rebuild(loaded: ReadonlySet<string>): void {
    this.loaded = loaded;
    const inside = (x: number, z: number) => loaded.has(chunkKey(x, z));
    const m = new Matrix4();

    const halo = this.haloPoints.geometry.getAttribute('position') as BufferAttribute;
    let i = 0;
    for (const [k, [x, z]] of this.manifest.lamps.entries()) {
      if (!inside(x, z) || this.fallen.has(k)) continue;
      const at = lampMatrix(this.ground, x, z, m);
      if (!at) continue;
      const { light } = at;
      this.lamps[0].setMatrixAt(i, m);
      this.lamps[1].setMatrixAt(i, m);
      halo.setXYZ(i, light.x, light.y, light.z);
      i++;
    }
    for (const l of this.lamps) { l.count = i; l.instanceMatrix.needsUpdate = true; }
    this.haloPoints.geometry.setDrawRange(0, i);
    halo.needsUpdate = true;

    for (const l of this.lamps) l.computeBoundingSphere();
    if (this.lastTrees) this.writeTrees(this.lastTrees.x, this.lastTrees.z);

    for (const [k, stop] of this.manifest.tramStops.entries()) {
      const y = inside(stop.x, stop.z) ? this.ground(stop.x, stop.z) : null;
      const want = y !== null;
      const have = this.stops.get(k);
      if (want && !have) {
        const g = stopGroup(stop, y, this.stopFrame, this.stopGlass);
        this.scene.add(g);
        this.stops.set(k, g);
      } else if (!want && have) {
        this.scene.remove(have);
        have.traverse((o: Object3D) => {
          const mesh = o as Mesh;
          if (!mesh.isMesh) return;
          mesh.geometry.dispose();
          if (mesh.name === 'stopSign') (mesh.material as MeshStandardMaterial[])[4]!.map?.dispose();
          if (mesh.name === 'stopSign') (mesh.material as MeshStandardMaterial[])[4]!.dispose();
        });
        this.stops.delete(k);
      }
    }
  }

  /** Trees around the camera at (x, z): rebuilt after TREE_REBUILD_MOVE of movement (call every frame). */
  updateTrees(x: number, z: number): void {
    if (needsTreeRebuild(this.lastTrees, x, z)) this.writeTrees(x, z);
  }

  /** Trees are drawn within `radius` (m) of the camera and cast shadows within `shadow` (quality level). */
  setTreeRadii(radius: number, shadow: number): void {
    if (radius === this.treeRadius && shadow === this.treeShadowRadius) return;
    this.treeRadius = radius;
    this.treeShadowRadius = shadow;
    if (this.lastTrees) this.writeTrees(this.lastTrees.x, this.lastTrees.z);
  }

  private writeTrees(x: number, z: number): void {
    this.lastTrees = { x, z };
    const loaded = this.loaded;
    const sets = treeSets(this.manifest.trees, x, z, (tx, tz) => loaded.has(chunkKey(tx, tz)), this.treeShadowRadius, this.treeRadius);
    const m = new Matrix4(), c = new Color();
    const nv = this.trees.length;
    for (const which of ['near', 'far'] as const) {
      const byVariant: number[][] = this.trees.map(() => []);
      for (const ti of sets[which]) {
        const [tx, tz] = this.manifest.trees[ti]!;
        byVariant[Math.min(nv - 1, Math.floor(hash(tx, tz, 8) * nv))]!.push(ti);
      }
      this.trees.forEach((v, vi) => {
        const [bark, leaves] = v[which];
        const idx = byVariant[vi]!;
        let i = 0;
        for (const ti of idx) {
          const [tx, tz] = this.manifest.trees[ti]!;
          if (!treeMatrix(this.ground, tx, tz, m)) continue;
          bark.setMatrixAt(i, m);
          leaves.setMatrixAt(i, m);
          // leaf texture is already green: tint only slightly (hue, brightness)
          c.setHSL(0.2 + 0.08 * hash(tx, tz, 5), 0.35 + 0.2 * hash(tx, tz, 6), 0.78 + 0.18 * hash(tx, tz, 7));
          leaves.setColorAt(i, c);
          i++;
        }
        for (const im of [bark, leaves]) {
          im.count = i;
          im.instanceMatrix.needsUpdate = true;
          im.computeBoundingSphere();
        }
        leaves.instanceColor!.needsUpdate = true;
      });
    }
  }
}
