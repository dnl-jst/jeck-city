import { Color, Matrix4, MeshStandardMaterial, Quaternion, Vector3, type BufferGeometry, type Material, type Mesh, type Object3D, type Scene } from 'three';
import type { BikePose, BikeType, TileObjects } from '@nn/shared';
import { InstanceBlock } from '../instance-block';
import { visibleBikes } from './rig';

/** What the view needs of ParkedBikes (shared): the bikes here are ids() (a tiled world: the loaded chunks' and displaced ones). */
export type BikeSource = {
  ids(): readonly number[];
  pose(id: number): BikePose | undefined;
  typeOf(id: number): BikeType | undefined;
  colorOf(id: number): number | undefined;
  /** The bikes someone rides; ridden bikes are drawn by their rider's rig, not here. */
  riddenIds(): number[];
  activeIds(): number[];
  /** The side a bike lies on (1 left, −1 right, 0 standing); optional for sources without any. */
  fallSide?(id: number): number;
};

/**
 * A lying bike is rolled onto its side about its forward axis (77°: on the bar end and a pedal or the deck edge, not
 * flat), its left (rider's left, +x in the model) for fall 1, its right for −1, lifted so its lowest point touches the
 * ground (per model and side, see lowest).
 */
const LIE_ANGLE = Math.PI / 2 - 0.23;
/** Falling over takes FALL_S (accelerating like a toppling pole), then it bounces back BOUNCE (rad) once and settles. */
export const FALL_S = 0.45;
const BOUNCE = 0.09;
const SETTLE_S = 0.3;

/** How far over a falling bike is (0 standing … 1 lying), `t` s after it started to fall. */
export function fallFraction(t: number): number {
  if (t < FALL_S) return (t / FALL_S) ** 2;
  const u = t - FALL_S;
  if (u >= SETTLE_S) return 1;
  // one hop off the ground, damped
  return 1 - (BOUNCE / LIE_ANGLE) * Math.abs(Math.sin((u / SETTLE_S) * 2 * Math.PI)) * Math.exp(-u * 8);
}

/** Lowest y of a model's parts rolled by `roll` (rad) about its forward axis (z). */
function lowest(ps: readonly Part[], roll: number): number {
  const m = new Matrix4(), v = new Vector3(), r = new Matrix4().makeRotationZ(roll);
  let min = Infinity;
  for (const part of ps) {
    m.multiplyMatrices(r, part.local);
    const pos = part.geometry.getAttribute('position');
    if (!pos) continue;
    for (let i = 0; i < pos.count; i++) min = Math.min(min, v.fromBufferAttribute(pos, i).applyMatrix4(m).y);
  }
  return Number.isFinite(min) ? min : 0;
}

/** Rack hoops are drawn within this distance of the camera (m): the city has thousands (millions of triangles). */
export const RACK_RENDER_RADIUS = 150;
/** Parked bikes are drawn within this distance of the camera (m)… */
export const BIKE_RENDER_RADIUS = 120;
/** …the set rebuilt after the camera moved this far (m). */
export const BIKE_REBUILD_MOVE = 15;

type Part = { name: string; geometry: BufferGeometry; material: Material; local: Matrix4 };

/** Every mesh of a model with its matrix relative to the model root (one instanced mesh each). */
function parts(model: Object3D): Part[] {
  model.updateMatrixWorld(true);
  const inv = model.matrixWorld.clone().invert();
  const out: Part[] = [];
  model.traverse((o) => {
    const m = o as Mesh;
    if (!m.isMesh) return;
    for (const mat of [m.material].flat()) out.push({ name: m.name || m.parent?.name || 'part', geometry: m.geometry, material: mat, local: inv.clone().multiply(m.matrixWorld) });
  });
  return out;
}

/** Paint is white in the instanced copy: instanceColor carries each bike's frame colour. */
function instanceMaterial(m: Material): Material {
  if (!(m instanceof MeshStandardMaterial) || m.name !== 'paint') return m;
  const c = m.clone();
  c.color.set(0xffffff);
  return c;
}

/** The racks of the drawn chunks within `radius` of (x, z), with their tiles' heights (DrawTiles.near). */
export type RacksNear = (x: number, z: number, radius: number) => Iterable<TileObjects['racks'][number]>;

/**
 * Parked bikes and rack hoops as instanced meshes: one per model part and type. Bikes within BIKE_RENDER_RADIUS of the
 * camera, without the ridden ones; bikes with a physics body (pushed around) are re-placed every update. Racks of the
 * drawn chunks within RACK_RENDER_RADIUS, rebuilt with the bikes. The instance buffers follow what is drawn
 * (InstanceBlock: doubled when full, halved when a quarter is used); nothing is sized by the world.
 */
export class BikeView {
  private readonly byType = new Map<BikeType, { parts: Part[]; blocks: InstanceBlock[]; lift: { left: number; right: number } }>();
  /** Instance slot of each drawn bike in its type's meshes. */
  private slots = new Map<number, number>();
  private last: { x: number; z: number } | null = null;
  /** The ridden set at the last rebuild ('1,7': ids). */
  private lastRidden = '';
  private readonly m = new Matrix4();
  private readonly q = new Quaternion();
  private readonly p = new Vector3();
  private readonly one = new Vector3(1, 1, 1);
  private readonly up = new Vector3(0, 1, 0);
  private readonly fwd = new Vector3(0, 0, 1);
  private readonly qr = new Quaternion();
  /** Per rack kind: its model's parts, one block each. */
  private readonly rackMeshes = new Map<number, { block: InstanceBlock; local: Matrix4 }[]>();
  /** The side each drawn bike was last drawn lying on (as fallSide); a bike not in it was not drawn: a change starts a fall. */
  private shownFall = new Map<number, number>();
  /** Bikes falling over now → seconds since they started. */
  private readonly falling = new Map<number, number>();
  /** Bikes that started to fall in this update (see update). */
  private fell: { x: number; z: number }[] = [];

  /** racksNear: the racks of the drawn chunks (with their heights) around a point. */
  constructor(
    scene: Scene, models: ReadonlyMap<BikeType, Object3D>, racks: ReadonlyMap<0 | 1, Object3D>, private readonly src: BikeSource,
    private readonly racksNear: RacksNear,
  ) {
    for (const [type, model] of models) {
      const ps = parts(model);
      const blocks = ps.map((part) => new InstanceBlock(scene, part.geometry, instanceMaterial(part.material), (im) => {
        im.name = `bike_${type}_${part.name}`;
        im.castShadow = im.receiveShadow = true;
      }, part.material.name === 'paint'));
      const lift = { left: Math.max(0, -lowest(ps, -LIE_ANGLE)), right: Math.max(0, -lowest(ps, LIE_ANGLE)) };
      this.byType.set(type, { parts: ps, blocks, lift });
    }
    for (const [kind, model] of racks) {
      this.rackMeshes.set(kind, parts(model).map((part) => ({
        block: new InstanceBlock(scene, part.geometry, part.material, (im) => {
          im.name = `rack_${kind}_${part.name}`;
          im.castShadow = im.receiveShadow = true;
        }),
        local: part.local,
      })));
    }
  }

  /** Instances drawn and the capacity of their buffers, summed over the bike types (first part) and rack kinds (dev, tests). */
  stats(): { bikes: number; bikeCapacity: number; racks: number; rackCapacity: number } {
    let bikes = 0, bikeCapacity = 0, racks = 0, rackCapacity = 0;
    for (const e of this.byType.values()) if (e.blocks[0]) { bikes += e.blocks[0].mesh.count; bikeCapacity += e.blocks[0].capacity; }
    for (const ps of this.rackMeshes.values()) if (ps[0]) { racks += ps[0].block.mesh.count; rackCapacity += ps[0].block.capacity; }
    return { bikes, bikeCapacity, racks, rackCapacity };
  }

  /** The drawn chunks changed: the racks and bikes are rebuilt on the next update. */
  invalidate(): void {
    this.last = null;
  }

  /**
   * Rebuilds the drawn set when the camera moved or the ridden bikes changed; re-places bikes that have a body and
   * those falling over (dt: seconds since the last update). Returns where drawn bikes started to fall over.
   */
  update(camX: number, camZ: number, dt = 0): { x: number; z: number }[] {
    this.fell = [];
    for (const [i, t] of this.falling) {
      if (t >= FALL_S + SETTLE_S) this.falling.delete(i);
      else this.falling.set(i, t + dt);
    }
    const ridden = new Set<number>();
    for (const i of this.src.riddenIds()) ridden.add(i);
    const key = [...ridden].join();
    const moved = !this.last || Math.hypot(camX - this.last.x, camZ - this.last.z) > BIKE_REBUILD_MOVE;
    // (a drawn bike can leave the source between rebuilds: the simulation dropped its chunk)
    if (moved || key !== this.lastRidden || [...this.slots.keys()].some((i) => this.src.pose(i) === undefined)) {
      this.last = { x: camX, z: camZ };
      this.lastRidden = key;
      this.rebuild(camX, camZ, ridden);
    } else {
      const touched = new Set<BikeType>();
      for (const i of new Set([...this.src.activeIds(), ...this.falling.keys()])) {
        const t = this.src.typeOf(i);
        if (!this.slots.has(i) || t === undefined) continue;
        this.write(i);
        touched.add(t);
      }
      for (const t of touched) for (const b of this.byType.get(t)?.blocks ?? []) b.mesh.instanceMatrix.needsUpdate = true;
    }
    return this.fell;
  }

  private rebuild(x: number, z: number, ridden: ReadonlySet<number>): void {
    const r2 = RACK_RENDER_RADIUS * RACK_RENDER_RADIUS;
    const byKind = new Map<number, TileObjects['racks'][number][]>();
    for (const r of this.racksNear(x, z, RACK_RENDER_RADIUS)) {
      if ((r.x - x) ** 2 + (r.z - z) ** 2 > r2 || !this.rackMeshes.has(r.kind)) continue;
      const list = byKind.get(r.kind);
      if (list) list.push(r);
      else byKind.set(r.kind, [r]);
    }
    for (const [kind, ps] of this.rackMeshes) {
      const list = byKind.get(kind) ?? [];
      for (const { block, local } of ps) {
        block.reserve(list.length);
        list.forEach((r, k) => {
          this.m.compose(this.p.set(r.x, r.y, r.z), this.q.setFromAxisAngle(this.up, r.heading), this.one).multiply(local);
          block.mesh.setMatrixAt(k, this.m);
        });
        block.mesh.count = list.length;
        block.mesh.instanceMatrix.needsUpdate = true;
        block.mesh.computeBoundingSphere();
      }
    }
    // (a bike not drawn until now shows its fall as it is: it fell, if at all, out of sight)
    const before = this.shownFall;
    this.slots = new Map();
    this.shownFall = new Map();
    const ids = this.src.ids().filter((i) => this.src.pose(i) !== undefined);
    const shown = visibleBikes(ids.map((i) => this.src.pose(i)!), x, z, BIKE_RENDER_RADIUS, ridden, ids);
    const byType = new Map<BikeType, number[]>();
    for (const i of shown) {
      const t = this.src.typeOf(i);
      if (t === undefined || !this.byType.has(t)) continue;
      const list = byType.get(t);
      if (list) list.push(i);
      else byType.set(t, [i]);
    }
    const col = this.colour;
    for (const [t, e] of this.byType) {
      const list = byType.get(t) ?? [];
      for (const b of e.blocks) b.reserve(list.length);
      list.forEach((i, k) => {
        this.slots.set(i, k);
        const side = before.get(i);
        if (side !== undefined) this.shownFall.set(i, side);
        e.blocks.forEach((b) => { if (b.mesh.instanceColor) b.mesh.setColorAt(k, col.setHex(this.src.colorOf(i)!)); });
        this.write(i);
      });
      for (const b of e.blocks) {
        b.mesh.count = list.length;
        b.mesh.instanceMatrix.needsUpdate = true;
        if (b.mesh.instanceColor) b.mesh.instanceColor.needsUpdate = true;
        b.mesh.computeBoundingSphere();
      }
    }
  }

  private readonly colour = new Color();

  private write(i: number): void {
    const k = this.slots.get(i), type = this.src.typeOf(i), s = this.src.pose(i);
    const e = type === undefined ? undefined : this.byType.get(type);
    if (k === undefined || !e || !s) return;
    const side = Math.sign(this.src.fallSide?.(i) ?? 0);
    // a bike lying since it was first drawn just lies; one that falls (or is set down) while drawn falls over
    const shown = this.shownFall.get(i);
    if (shown !== side) {
      this.shownFall.set(i, side);
      this.falling.delete(i);
      if (shown !== undefined && side !== 0) {
        this.falling.set(i, 0);
        this.fell.push({ x: s.x, z: s.z });
      }
    }
    this.q.setFromAxisAngle(this.up, s.heading);
    let lift = 0;
    if (side !== 0) {
      const t = this.falling.get(i);
      const f = t === undefined ? 1 : fallFraction(t);
      this.q.multiply(this.qr.setFromAxisAngle(this.fwd, -side * LIE_ANGLE * f));
      // (the lowest point only reaches below the ground in the last part of the fall)
      lift = (side > 0 ? e.lift.left : e.lift.right) * f ** 4;
    }
    const base = new Matrix4().compose(this.p.set(s.x, s.y + lift, s.z), this.q, this.one);
    e.blocks.forEach((b, j) => b.mesh.setMatrixAt(k, this.m.copy(base).multiply(e.parts[j]!.local)));
  }
}
