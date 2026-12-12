import { DataTexture, NearestFilter, NoColorSpace, RGBAFormat, UnsignedByteType } from "three";
import type { RegionTintUniforms } from "./materials";

const MAX_WIDTH = 2048;

/** One RGBA texel per triangle: the tint color in output sRGB and its opacity. */
export class RegionTint {
  readonly uniforms: RegionTintUniforms;
  private readonly data: Uint8Array;
  private readonly width: number;
  private empty = true;
  private readonly triangleCount: number;

  constructor(triangleCount: number) {
    this.triangleCount = triangleCount;
    this.width = Math.max(1, Math.min(MAX_WIDTH, triangleCount));
    const height = Math.max(1, Math.ceil(triangleCount / this.width));
    this.data = new Uint8Array(this.width * height * 4);
    const texture = new DataTexture(this.data, this.width, height, RGBAFormat, UnsignedByteType);
    texture.minFilter = NearestFilter;
    texture.magFilter = NearestFilter;
    texture.generateMipmaps = false;
    texture.colorSpace = NoColorSpace;
    texture.needsUpdate = true;
    this.uniforms = { regionTint: { value: texture }, regionTintWidth: { value: this.width } };
  }

  /** Clears every tint. Returns whether anything was tinted before. */
  clear(): boolean {
    const wasEmpty = this.empty;
    if (!wasEmpty) this.data.fill(0);
    this.empty = true;
    return !wasEmpty;
  }

  paint(triangles: Iterable<number>, rgba: readonly [number, number, number, number]): void {
    for (const triangle of triangles) {
      if (triangle < 0 || triangle >= this.triangleCount) continue;
      this.data.set(rgba, triangle * 4);
      this.empty = false;
    }
  }

  /** Tints one triangle. */
  set(triangle: number, rgba: readonly [number, number, number, number]): void {
    if (triangle < 0 || triangle >= this.triangleCount) return;
    this.data.set(rgba, triangle * 4);
    this.empty = false;
  }

  /** Tints every triangle. */
  fill(rgba: readonly [number, number, number, number]): void {
    for (let triangle = 0; triangle < this.triangleCount; triangle++) this.data.set(rgba, triangle * 4);
    this.empty = this.triangleCount === 0;
  }

  /** A copy of the tints for `restore`, or null when nothing is tinted. */
  snapshot(): Uint8Array | null {
    return this.empty ? null : this.data.slice();
  }

  /** Puts back the tints of a `snapshot`. */
  restore(snapshot: Uint8Array | null): void {
    if (!snapshot || snapshot.length !== this.data.length) {
      this.clear();
      return;
    }
    this.data.set(snapshot);
    this.empty = false;
  }

  upload(): void {
    this.uniforms.regionTint.value.needsUpdate = true;
  }

  dispose(): void {
    this.uniforms.regionTint.value.dispose();
  }
}
