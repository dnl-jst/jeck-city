import {
  AdditiveBlending, BoxGeometry, BufferAttribute, BufferGeometry, CanvasTexture, Color, CylinderGeometry,
  DoubleSide, DynamicDrawUsage, Group, type InstancedMesh, Matrix4, Mesh, MeshStandardMaterial,
  type Object3D, Points, PointsMaterial, Quaternion, SRGBColorSpace, Vector3, type Scene, type Texture,
} from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { TreeLevel, TreeVariant } from './trees';
import { propHash as hash, treeScale, type PropPose, type TileObjects } from '@nn/shared';
import type { ChunkIndex } from './draw-tiles';
import { blockCapacity, InstanceBlock, MIN_INSTANCES } from './instance-block';

/** Street trees are drawn only within this distance of the camera (m)… */
export const TREE_RENDER_RADIUS = 250;
/** …and cast shadows only within this one… */
export const TREE_SHADOW_RADIUS = 80;
/** …both sets rebuilt only after the camera moved more than this since the last rebuild (m). */
export const TREE_REBUILD_MOVE = 20;

type XZ = { x: number; z: number };

type XYZ = { x: number; y: number; z: number };

/**
 * The trees of `chunks` (the tree lists of drawn chunks near (x, z)) within `shadow` of (x, z) — drawn with shadows —
 * and those between `shadow` and `radius` — drawn without.
 */
export function treeSets(chunks: Iterable<readonly XYZ[]>, x: number, z: number, shadow = TREE_SHADOW_RADIUS, radius = TREE_RENDER_RADIUS): { near: XYZ[]; far: XYZ[] } {
  const near: XYZ[] = [], far: XYZ[] = [];
  for (const trees of chunks) {
    for (const t of trees) {
      const d2 = (t.x - x) ** 2 + (t.z - z) ** 2;
      if (d2 > radius * radius) continue;
      (d2 <= shadow * shadow ? near : far).push(t);
    }
  }
  return { near, far };
}

/** Whether the tree sets must be rebuilt: never built, or the camera moved more than TREE_REBUILD_MOVE since. */
export const needsTreeRebuild = (last: XZ | null, x: number, z: number): boolean =>
  !last || Math.hypot(x - last.x, z - last.z) > TREE_REBUILD_MOVE;

/** Height of the lamp's light source above ground (m). */
export const LAMP_LIGHT_Y = 5.55;

const UP = new Vector3(0, 1, 0);
const tq = new Quaternion(), ts = new Vector3(), tp = new Vector3();

/** Instance matrix of a lamp standing at its tile's spot (x, y, z: the foot of the post); returns where its lantern glows. */
export function lampMatrix(l: XYZ, out: Matrix4): XYZ {
  out.makeTranslation(l.x, l.y, l.z);
  return { x: l.x, y: l.y + LAMP_LIGHT_Y, z: l.z };
}

/**
 * Instance matrix of a tree at its tile's spot (foot at y): random yaw and size from the position hash (overall scale
 * treeScale, the same as the trunk collider of StreetProps).
 */
export function treeMatrix(t: XYZ, out: Matrix4): Matrix4 {
  const { x, z } = t;
  const k = treeScale(x, z);
  tq.setFromAxisAngle(UP, hash(x, z, 2) * Math.PI * 2);
  return out.compose(tp.set(x, t.y, z), tq, ts.set(k * (0.9 + 0.2 * hash(x, z, 3)), k, k * (0.9 + 0.2 * hash(x, z, 4))));
}

type Sign = NonNullable<TileObjects['shops'][number]['sign']>;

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
function stopGroup(stop: TileObjects['tramStops'][number], frameMat: MeshStandardMaterial, glassMat: MeshStandardMaterial): Group {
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
  group.position.set(stop.x, stop.y, stop.z);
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
 * The shop signs of one chunk as one mesh with its own atlas (a CanvasTexture: dispose both with the chunk): every
 * distinct label is drawn once into a shelf-packed canvas atlas (no wider than its boards need),
 * every sign is a quad on its building's street-facing wall that maps its label's cell. The quad's front
 * (+z before rotation) faces outwards along the sign heading, so the text reads left to right from the street.
 */
export function buildShopSigns(shops: TileObjects['shops'], material: MeshStandardMaterial): Mesh | null {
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
  const width = Math.min(ATLAS_W, boxes.reduce((n, b) => n + b.w + GAP, 0));
  let x = 0, y = 0;
  for (const b of boxes) {
    if (x + b.w > width) { x = 0; y += CELL_H + GAP; }
    b.x = x; b.y = y;
    x += b.w + GAP;
  }
  c.width = width;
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

/** A fallen lamp without a pose lies about this axis (+y turns to +z), lifted by its cap's radius (m). */
const LYING_AXIS = new Vector3(1, 0, 0);
export const LYING_LIFT = 0.36;

/** Lamps of the drawn chunks near a point: id (the sim's), foot of the post. */
export type LampAt = { id: number; x: number; y: number; z: number };

type Chunk = { o: TileObjects; firstLamp: number; signs: Mesh | null; stops: Group[] };

/**
 * Street furniture of the drawn chunks (WorldLoader's chunks with their tiles' objects, see DrawTiles): instanced lamps
 * with halos, tram stops and shop signs (one atlas per chunk) everywhere they are drawn; trees within 250 m of the
 * camera (shadows only within 80 m, updateTrees). The instance buffers grow and shrink with what is drawn
 * (InstanceBlock), the per-chunk meshes come and go with their chunk: nothing is sized by the world.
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
  /** Lamps reported down (by id), drawn fallen while their chunk is drawn: single meshes that follow their physics poses. */
  private readonly down = new Set<number>();
  private readonly fallen = new Map<number, Group>();
  /** The drawn chunks. */
  private readonly chunks = new Map<string, Chunk>();
  private readonly lamps: [InstanceBlock, InstanceBlock];
  /** Per tree variant, bark and leaves: trees within treeShadowRadius (casting shadows), and those beyond (not casting). */
  private readonly trees: { near: [InstanceBlock, InstanceBlock]; far: [InstanceBlock, InstanceBlock] }[];
  private lastTrees: { x: number; z: number } | null = null;
  private treeShadowRadius = TREE_SHADOW_RADIUS;
  private treeRadius = TREE_RENDER_RADIUS;
  private readonly haloPoints: Points;
  /** Shop sign materials, one per chunk with signs (its own atlas); their lettering glows at night (setNight). */
  private readonly signMats = new Set<MeshStandardMaterial>();
  private night = 0;

  /** dir: the chunk directory (lamp ids, and the chunks near the camera for the trees). */
  constructor(private readonly scene: Scene, treeVariants: readonly TreeVariant[], private readonly dir: ChunkIndex) {
    const lg = this.lampGeo = lampGeometries();
    const lamp = (im: InstancedMesh): void => {
      im.castShadow = true;
      im.frustumCulled = false; // instances spread over the whole drawn area
    };
    this.lamps = [new InstanceBlock(scene, lg.metal, this.lampMetal, lamp), new InstanceBlock(scene, lg.glass, this.lampGlass, lamp)];
    const pair = (v: TreeVariant, l: TreeLevel, shadow: boolean): [InstanceBlock, InstanceBlock] => {
      // (frustum-culled by the bounding sphere of the drawn instances)
      const setup = (im: InstancedMesh): void => { im.receiveShadow = true; im.castShadow = shadow; };
      return [new InstanceBlock(scene, l.bark, v.barkMat, setup), new InstanceBlock(scene, l.leaves, v.leafMat, setup, true)];
    };
    this.trees = treeVariants.map((v) => ({ near: pair(v, v.near, true), far: pair(v, v.far, false) }));
    this.haloPoints = new Points(new BufferGeometry(), this.halo);
    this.haloPoints.frustumCulled = false;
    this.haloCapacity(MIN_INSTANCES);
    scene.add(this.haloPoints);
  }

  /** night 0..1: lit shop signs after dark. */
  setNight(night: number): void {
    this.night = night;
    for (const m of this.signMats) m.emissiveIntensity = 1.1 * night;
  }

  /**
   * Lamp `id` was knocked over: it leaves the instanced (lit) set and is drawn as a dark single mesh (placed by
   * syncFallen) while its chunk is drawn; a lamp whose chunk is not drawn is remembered and drawn fallen when it comes.
   */
  knockDown(id: number): void {
    if (this.down.has(id)) return;
    this.down.add(id);
    if (this.chunkOfLamp(id)) this.redraw();
  }

  /** Lamp `id` stands again: the dark single mesh goes, the lit instance is back. */
  standUp(id: number): void {
    if (!this.down.delete(id)) return;
    if (this.chunkOfLamp(id)) this.redraw();
  }

  /** Ids of the lamps reported down (drawn fallen where their chunk is drawn). */
  fallenLamps(): number[] {
    return [...this.down];
  }

  /** Ids of the lamps drawn fallen now (dev, tests). */
  drawnFallen(): number[] {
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

  /** The drawn chunks are now `drawn` (DrawTiles.drawn): per-chunk meshes for new ones, freed for gone ones; instances rewritten. */
  rebuild(drawn: ReadonlyMap<string, TileObjects>): void {
    for (const [key, c] of this.chunks) if (drawn.get(key) !== c.o) this.dropChunk(key, c);
    for (const [key, o] of drawn) if (!this.chunks.has(key)) this.addChunk(key, o);
    this.redraw();
  }

  private addChunk(key: string, o: TileObjects): void {
    const e = this.dir.entry(key);
    const c: Chunk = { o, firstLamp: e && e.lamps > 0 ? this.dir.firstId('lamp', key) : 0, signs: null, stops: [] };
    const mat = new MeshStandardMaterial({ color: 0xffffff, emissive: 0xffffff, emissiveIntensity: 1.1 * this.night, roughness: 0.55 });
    c.signs = buildShopSigns(o.shops, mat);
    if (c.signs) {
      c.signs.name = `shopSigns:${key}`;
      this.signMats.add(mat);
      this.scene.add(c.signs);
    } else mat.dispose();
    for (const stop of o.tramStops) {
      const g = stopGroup(stop, this.stopFrame, this.stopGlass);
      this.scene.add(g);
      c.stops.push(g);
    }
    this.chunks.set(key, c);
  }

  private dropChunk(key: string, c: Chunk): void {
    if (c.signs) {
      this.scene.remove(c.signs);
      c.signs.geometry.dispose();
      const mat = c.signs.material as MeshStandardMaterial;
      mat.map?.dispose(); // (the atlas: map and emissiveMap are the same texture)
      mat.dispose();
      this.signMats.delete(mat);
    }
    for (const g of c.stops) {
      this.scene.remove(g);
      g.traverse((o: Object3D) => {
        const mesh = o as Mesh;
        if (!mesh.isMesh) return;
        mesh.geometry.dispose();
        if (mesh.name === 'stopSign') {
          const sign = (mesh.material as MeshStandardMaterial[])[4]!;
          sign.map?.dispose();
          sign.dispose();
        }
      });
    }
    this.chunks.delete(key);
  }

  /** The drawn chunk holding lamp `id`, if it is drawn. */
  private chunkOfLamp(id: number): Chunk | undefined {
    try {
      return this.chunks.get(this.dir.locate('lamp', id).key);
    } catch {
      return undefined;
    }
  }

  /** Rewrites the lamp instances, halos and fallen lamps of the drawn chunks, and the trees at the last camera position. */
  private redraw(): void {
    let n = 0;
    for (const c of this.chunks.values()) n += c.o.lamps.length;
    for (const b of this.lamps) b.reserve(n);
    this.haloCapacity(blockCapacity(this.haloCap, n));
    const halo = this.haloPoints.geometry.getAttribute('position') as BufferAttribute;
    const m = new Matrix4();
    let i = 0;
    const fallenNow = new Set<number>();
    for (const c of this.chunks.values()) {
      c.o.lamps.forEach((l, k) => {
        const id = c.firstLamp + k;
        if (this.down.has(id)) {
          fallenNow.add(id);
          if (!this.fallen.has(id)) this.addFallen(id, l);
          return;
        }
        const light = lampMatrix(l, m);
        this.lamps[0].mesh.setMatrixAt(i, m);
        this.lamps[1].mesh.setMatrixAt(i, m);
        halo.setXYZ(i, light.x, light.y, light.z);
        i++;
      });
    }
    for (const [id, g] of this.fallen) {
      if (fallenNow.has(id)) continue;
      this.scene.remove(g);
      this.fallen.delete(id);
    }
    for (const b of this.lamps) {
      b.mesh.count = i;
      b.mesh.instanceMatrix.needsUpdate = true;
      b.mesh.computeBoundingSphere();
    }
    this.haloPoints.geometry.setDrawRange(0, i);
    halo.needsUpdate = true;
    if (this.lastTrees) this.writeTrees(this.lastTrees.x, this.lastTrees.z);
  }

  /**
   * A dark single lamp mesh for lamp `id`, where syncFallen puts it; until a pose comes (the sim does not hold the lamp:
   * its chunk is drawn, not simulated) it lies at its spot, along +z.
   */
  private addFallen(id: number, l: XYZ): void {
    const g = new Group();
    const metal = new Mesh(this.lampGeo.metal, this.lampMetal);
    const glass = new Mesh(this.lampGeo.glass, this.deadGlass);
    metal.castShadow = glass.castShadow = true;
    g.add(metal, glass);
    g.position.set(l.x, l.y + LYING_LIFT, l.z);
    g.quaternion.setFromAxisAngle(LYING_AXIS, Math.PI / 2);
    g.name = `fallenLamp:${id}`;
    this.scene.add(g);
    this.fallen.set(id, g);
  }

  private haloCap = 0;
  private haloCapacity(cap: number): void {
    if (cap === this.haloCap) return;
    this.haloCap = cap;
    const old = this.haloPoints.geometry;
    this.haloPoints.geometry = new BufferGeometry().setAttribute('position', new BufferAttribute(new Float32Array(cap * 3), 3).setUsage(DynamicDrawUsage));
    old.dispose();
  }

  /** Standing lamps of the drawn chunks within `radius` of (x, z) (one directory grid lookup), for the light pool. */
  lampsNear(x: number, z: number, radius: number): LampAt[] {
    const out: LampAt[] = [], r2 = radius * radius;
    for (const e of this.dir.near(x, z, radius)) {
      const c = this.chunks.get(e.key);
      if (!c) continue;
      c.o.lamps.forEach((l, k) => {
        const id = c.firstLamp + k;
        if (!this.down.has(id) && (l.x - x) ** 2 + (l.z - z) ** 2 <= r2) out.push({ id, x: l.x, y: l.y, z: l.z });
      });
    }
    return out;
  }

  /** What is drawn now (dev, tests): chunks, instances and the capacity of their buffers, sign atlases alive. */
  stats(): { chunks: number; lamps: number; lampCapacity: number; trees: number; treeCapacity: number; signTextures: number; stops: number } {
    let trees = 0, treeCapacity = 0, stops = 0;
    for (const v of this.trees) for (const b of [v.near[0], v.far[0]]) { trees += b.mesh.count; treeCapacity += b.capacity; }
    for (const c of this.chunks.values()) stops += c.stops.length;
    return {
      chunks: this.chunks.size, lamps: this.lamps[0].mesh.count, lampCapacity: this.lamps[0].capacity, trees, treeCapacity,
      signTextures: this.signMats.size, stops,
    };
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
    const lists: XYZ[][] = [];
    for (const e of this.dir.near(x, z, this.treeRadius)) {
      const c = this.chunks.get(e.key);
      if (c && c.o.trees.length > 0) lists.push(c.o.trees);
    }
    const sets = treeSets(lists, x, z, this.treeShadowRadius, this.treeRadius);
    const m = new Matrix4(), c = new Color();
    const nv = this.trees.length;
    for (const which of ['near', 'far'] as const) {
      const byVariant: XYZ[][] = this.trees.map(() => []);
      for (const t of sets[which]) byVariant[Math.min(nv - 1, Math.floor(hash(t.x, t.z, 8) * nv))]!.push(t);
      this.trees.forEach((v, vi) => {
        const [bark, leaves] = v[which];
        const list = byVariant[vi]!;
        bark.reserve(list.length);
        leaves.reserve(list.length);
        list.forEach((t, i) => {
          treeMatrix(t, m);
          bark.mesh.setMatrixAt(i, m);
          leaves.mesh.setMatrixAt(i, m);
          // leaf texture is already green: tint only slightly (hue, brightness)
          c.setHSL(0.2 + 0.08 * hash(t.x, t.z, 5), 0.35 + 0.2 * hash(t.x, t.z, 6), 0.78 + 0.18 * hash(t.x, t.z, 7));
          leaves.mesh.setColorAt(i, c);
        });
        for (const b of [bark, leaves]) {
          b.mesh.count = list.length;
          b.mesh.instanceMatrix.needsUpdate = true;
          b.mesh.computeBoundingSphere();
        }
        leaves.mesh.instanceColor!.needsUpdate = true;
      });
    }
  }
}
