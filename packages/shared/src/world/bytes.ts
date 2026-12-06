// Little-endian byte writer and reader of the tile codecs (simtile.ts, objtile.ts).

/** Growable little-endian byte writer. */
export class Writer {
  private buf = new ArrayBuffer(256);
  private view = new DataView(this.buf);
  length = 0;
  private room(n: number): number {
    if (this.length + n > this.buf.byteLength) {
      const next = new ArrayBuffer(Math.max(2 * this.buf.byteLength, this.length + n));
      new Uint8Array(next).set(new Uint8Array(this.buf, 0, this.length));
      this.buf = next;
      this.view = new DataView(next);
    }
    const at = this.length;
    this.length += n;
    return at;
  }
  // (room() may replace this.view, so it runs before this.view is read)
  u8(v: number, what: string): void {
    if (!Number.isInteger(v) || v < 0 || v > 255) throw new Error(`${what} ${v} is not an integer 0..255`);
    const at = this.room(1);
    this.view.setUint8(at, v);
  }
  u16(v: number): void {
    const at = this.room(2);
    this.view.setUint16(at, v, true);
  }
  u32(v: number, what = 'count'): void {
    if (!Number.isInteger(v) || v < 0 || v > 0xffffffff) throw new Error(`${what} ${v} is not a uint32`);
    const at = this.room(4);
    this.view.setUint32(at, v, true);
  }
  i32(v: number): void {
    const at = this.room(4);
    this.view.setInt32(at, v, true);
  }
  f32(v: number, what: string): void {
    if (!Number.isFinite(v)) throw new Error(`non-finite ${what}`);
    const at = this.room(4);
    this.view.setFloat32(at, v, true);
  }
  f64(v: number, what: string): void {
    if (!Number.isFinite(v)) throw new Error(`non-finite ${what}`);
    const at = this.room(8);
    this.view.setFloat64(at, v, true);
  }
  /** Position component as int32 millimetres. */
  mm(v: number, what: string): void {
    const q = Math.round(v * 1000);
    if (!Number.isFinite(v) || q < -0x80000000 || q > 0x7fffffff) throw new Error(`${what} ${v} out of range`);
    this.i32(q);
  }
  str(s: string): void {
    const b = new TextEncoder().encode(s);
    if (b.length > 0xffff) throw new Error('string longer than 65535 bytes');
    this.u16(b.length);
    this.bytes(b);
  }
  bytes(b: Uint8Array): void {
    const at = this.room(b.length);
    new Uint8Array(this.buf).set(b, at);
  }
  done(): Uint8Array { return new Uint8Array(this.buf, 0, this.length); }
}

/** Bounds-checked little-endian reader over one section. */
export class Reader {
  private o: number;
  private readonly end: number;
  constructor(private readonly view: DataView, offset: number, length: number, private readonly what: string) {
    this.o = offset;
    this.end = offset + length;
  }
  private take(n: number): number {
    if (this.o + n > this.end) throw new Error(`${this.what} section truncated`);
    const at = this.o;
    this.o += n;
    return at;
  }
  u8(): number { return this.view.getUint8(this.take(1)); }
  u16(): number { return this.view.getUint16(this.take(2), true); }
  u32(): number { return this.view.getUint32(this.take(4), true); }
  i32(): number { return this.view.getInt32(this.take(4), true); }
  f32(): number { return this.view.getFloat32(this.take(4), true); }
  f64(): number { return this.view.getFloat64(this.take(8), true); }
  mm(): number { return this.i32() / 1000; }
  str(): string {
    const n = this.u16();
    return new TextDecoder().decode(new Uint8Array(this.view.buffer, this.view.byteOffset + this.take(n), n));
  }
  /** At least n·size bytes are left (guards counts before allocating). */
  fits(n: number, size: number): void { if (this.o + n * size > this.end) throw new Error(`${this.what} section truncated`); }
  finish(): void { if (this.o !== this.end) throw new Error(`${this.what} section has ${this.end - this.o} bytes left over`); }
}
