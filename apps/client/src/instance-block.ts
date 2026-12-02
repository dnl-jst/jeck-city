import { Color, InstancedMesh, type BufferGeometry, type Material, type Object3D } from 'three';

/** Smallest capacity of an InstanceBlock. */
export const MIN_INSTANCES = 16;

/** The capacity for `n` instances starting from `cap`: doubled until n fits, halved while n fills a quarter or less. */
export function blockCapacity(cap: number, n: number): number {
  let c = Math.max(MIN_INSTANCES, cap);
  while (c < n) c *= 2;
  while (c > MIN_INSTANCES && n <= c / 4) c /= 2;
  return c;
}

/**
 * One InstancedMesh whose capacity follows what is drawn: an InstancedMesh cannot grow, so `reserve` swaps it for one
 * twice as large when the instances do not fit, and for one half as large when they fill a quarter or less (the old
 * one's instance buffers are freed; geometry and material are shared and stay). After a swap every instance must be
 * written again (the callers rebuild their whole set anyway). Nothing here is sized by the world.
 */
export class InstanceBlock {
  mesh: InstancedMesh;

  constructor(
    private readonly parent: Object3D, private readonly geometry: BufferGeometry, private readonly material: Material,
    private readonly setup: (im: InstancedMesh) => void = () => {}, private readonly colors = false,
  ) {
    this.mesh = this.make(MIN_INSTANCES);
  }

  get capacity(): number {
    return this.mesh.instanceMatrix.count;
  }

  /** Room for n instances (see blockCapacity); true if the mesh was swapped (rewrite every instance). */
  reserve(n: number): boolean {
    const cap = blockCapacity(this.capacity, n);
    if (cap === this.capacity) return false;
    const old = this.mesh;
    this.mesh = this.make(cap);
    this.mesh.count = 0;
    this.parent.remove(old);
    old.dispose();
    return true;
  }

  /** Takes the mesh out of the scene and frees its instance buffers (geometry and material are not its own). */
  dispose(): void {
    this.parent.remove(this.mesh);
    this.mesh.dispose();
  }

  private make(cap: number): InstancedMesh {
    const im = new InstancedMesh(this.geometry, this.material, cap);
    im.count = 0;
    if (this.colors) im.setColorAt(0, new Color()); // allocate instanceColor
    this.setup(im);
    this.parent.add(im);
    return im;
  }
}
