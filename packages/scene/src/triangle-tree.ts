const LEAF_SIZE = 4;

/** A triangle whose corners lie this close to a line, relative to its edges, is measured as its edges. */
const FLAT = 1e-12;

/**
 * A bounding volume hierarchy over a mesh's triangles that finds the exact distance from a point to the nearest point
 * of the surface.
 */
export class TriangleTree {
  /** Per node: min x, y, z, then max x, y, z. */
  readonly #bounds: Float32Array;
  /** Per node: its first child, or for a leaf the start of its triangles in `#order`, as `-start - 1`. */
  readonly #first: Int32Array;
  /** Per node: how many triangles a leaf holds; 0 for an inner node. */
  readonly #count: Uint32Array;
  readonly #order: Uint32Array;
  /** Each triangle's corners, nine coordinates, in the order of `#order`. */
  readonly #corners: Float32Array;
  readonly #stack: Int32Array;
  /** The triangle nearest the last point asked about, whose distance bounds the next search. */
  #last = 0;

  /** `triangles` holds three vertex numbers per triangle, into `positions` with three coordinates per vertex. */
  constructor(positions: Float32Array, triangles: Uint32Array) {
    const count = Math.floor(triangles.length / 3);
    const capacity = Math.max(1, 2 * count);
    this.#bounds = new Float32Array(capacity * 6);
    this.#first = new Int32Array(capacity);
    this.#count = new Uint32Array(capacity);
    this.#order = new Uint32Array(count);
    const boxes = new Float32Array(count * 6);
    const centers = new Float32Array(count * 3);
    for (let triangle = 0; triangle < count; triangle++) {
      this.#order[triangle] = triangle;
      for (let axis = 0; axis < 3; axis++) {
        const a = positions[(triangles[triangle * 3] ?? 0) * 3 + axis] ?? 0;
        const b = positions[(triangles[triangle * 3 + 1] ?? 0) * 3 + axis] ?? 0;
        const c = positions[(triangles[triangle * 3 + 2] ?? 0) * 3 + axis] ?? 0;
        boxes[triangle * 6 + axis] = Math.min(a, b, c);
        boxes[triangle * 6 + 3 + axis] = Math.max(a, b, c);
        centers[triangle * 3 + axis] = (a + b + c) / 3;
      }
    }
    let used = 1;
    const spread = new Float64Array(6);
    const work: [node: number, start: number, end: number][] = [[0, 0, count]];
    for (let item = work.pop(); item; item = work.pop()) {
      const [node, start, end] = item;
      this.#fitNode(node, start, end, boxes, centers, spread);
      if (end - start <= LEAF_SIZE) {
        this.#first[node] = -start - 1;
        this.#count[node] = end - start;
        continue;
      }
      let axis = 0;
      for (let candidate = 1; candidate < 3; candidate++) {
        const width = (spread[3 + candidate] ?? 0) - (spread[candidate] ?? 0);
        if (width > (spread[3 + axis] ?? 0) - (spread[axis] ?? 0)) axis = candidate;
      }
      const cut = ((spread[axis] ?? 0) + (spread[3 + axis] ?? 0)) / 2;
      let middle = partition(this.#order, centers, axis, cut, start, end);
      if (middle === start || middle === end) middle = (start + end) >> 1;
      const left = used;
      used += 2;
      this.#first[node] = left;
      this.#count[node] = 0;
      work.push([left, start, middle], [left + 1, middle, end]);
    }
    this.#stack = new Int32Array(Math.max(64, used));
    this.#corners = new Float32Array(count * 9);
    for (let slot = 0; slot < count; slot++) {
      const triangle = this.#order[slot] ?? 0;
      for (let corner = 0; corner < 3; corner++) {
        const vertex = (triangles[triangle * 3 + corner] ?? 0) * 3;
        this.#corners.set(positions.subarray(vertex, vertex + 3), slot * 9 + corner * 3);
      }
    }
  }

  /** The distance from the point to the nearest point of the surface; Infinity for a mesh without triangles. */
  distance(x: number, y: number, z: number): number {
    if (this.#order.length === 0) return Number.POSITIVE_INFINITY;
    let best = this.#triangleDistance(this.#last, x, y, z);
    const stack = this.#stack;
    let top = 0;
    stack[top++] = 0;
    while (top > 0) {
      const node = stack[--top] ?? 0;
      if (this.#boxDistance(node, x, y, z) >= best) continue;
      const first = this.#first[node] ?? 0;
      if (first < 0) {
        const start = -first - 1;
        const end = start + (this.#count[node] ?? 0);
        for (let slot = start; slot < end; slot++) {
          const squared = this.#triangleDistance(slot, x, y, z);
          if (squared < best) {
            best = squared;
            this.#last = slot;
          }
        }
        continue;
      }
      const near = this.#boxDistance(first, x, y, z);
      const far = this.#boxDistance(first + 1, x, y, z);
      if (near <= far) {
        if (far < best) stack[top++] = first + 1;
        if (near < best) stack[top++] = first;
      } else {
        if (near < best) stack[top++] = first;
        if (far < best) stack[top++] = first + 1;
      }
    }
    return Math.sqrt(best);
  }

  /** Sets the node's box from its triangles', and `spread` to the box of their centers. */
  #fitNode(node: number, start: number, end: number, boxes: Float32Array, centers: Float32Array, spread: Float64Array) {
    const box = [
      Number.POSITIVE_INFINITY,
      Number.POSITIVE_INFINITY,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ];
    spread.set(box);
    for (let slot = start; slot < end; slot++) {
      const triangle = this.#order[slot] ?? 0;
      for (let axis = 0; axis < 3; axis++) {
        const low = boxes[triangle * 6 + axis] ?? 0;
        const high = boxes[triangle * 6 + 3 + axis] ?? 0;
        const center = centers[triangle * 3 + axis] ?? 0;
        if (low < (box[axis] ?? 0)) box[axis] = low;
        if (high > (box[axis + 3] ?? 0)) box[axis + 3] = high;
        if (center < (spread[axis] ?? 0)) spread[axis] = center;
        if (center > (spread[axis + 3] ?? 0)) spread[axis + 3] = center;
      }
    }
    this.#bounds.set(box, node * 6);
  }

  /** The squared distance from the point to the node's box. */
  #boxDistance(node: number, x: number, y: number, z: number): number {
    const at = node * 6;
    const b = this.#bounds;
    const dx = Math.max((b[at] ?? 0) - x, 0, x - (b[at + 3] ?? 0));
    const dy = Math.max((b[at + 1] ?? 0) - y, 0, y - (b[at + 4] ?? 0));
    const dz = Math.max((b[at + 2] ?? 0) - z, 0, z - (b[at + 5] ?? 0));
    return dx * dx + dy * dy + dz * dz;
  }

  /** The squared distance from the point to the triangle in a slot, after Ericson's closest point on a triangle. */
  #triangleDistance(slot: number, px: number, py: number, pz: number): number {
    const c = this.#corners;
    const at = slot * 9;
    const ax = c[at] ?? 0;
    const ay = c[at + 1] ?? 0;
    const az = c[at + 2] ?? 0;
    const bx = c[at + 3] ?? 0;
    const by = c[at + 4] ?? 0;
    const bz = c[at + 5] ?? 0;
    const cx = c[at + 6] ?? 0;
    const cy = c[at + 7] ?? 0;
    const cz = c[at + 8] ?? 0;
    const abx = bx - ax;
    const aby = by - ay;
    const abz = bz - az;
    const acx = cx - ax;
    const acy = cy - ay;
    const acz = cz - az;
    const apx = px - ax;
    const apy = py - ay;
    const apz = pz - az;
    const bcx = cx - bx;
    const bcy = cy - by;
    const bcz = cz - bz;
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;
    const area = nx * nx + ny * ny + nz * nz;
    if (area <= FLAT * (abx * abx + aby * aby + abz * abz) * (acx * acx + acy * acy + acz * acz)) {
      return Math.min(
        segmentDistance(apx, apy, apz, abx, aby, abz),
        segmentDistance(apx, apy, apz, acx, acy, acz),
        segmentDistance(px - bx, py - by, pz - bz, bcx, bcy, bcz),
      );
    }
    const d1 = abx * apx + aby * apy + abz * apz;
    const d2 = acx * apx + acy * apy + acz * apz;
    if (d1 <= 0 && d2 <= 0) return squared(apx, apy, apz);
    const bpx = px - bx;
    const bpy = py - by;
    const bpz = pz - bz;
    const d3 = abx * bpx + aby * bpy + abz * bpz;
    const d4 = acx * bpx + acy * bpy + acz * bpz;
    if (d3 >= 0 && d4 <= d3) return squared(bpx, bpy, bpz);
    const vc = d1 * d4 - d3 * d2;
    if (vc <= 0 && d1 >= 0 && d3 <= 0) return segmentDistance(apx, apy, apz, abx, aby, abz);
    const cpx = px - cx;
    const cpy = py - cy;
    const cpz = pz - cz;
    const d5 = abx * cpx + aby * cpy + abz * cpz;
    const d6 = acx * cpx + acy * cpy + acz * cpz;
    if (d6 >= 0 && d5 <= d6) return squared(cpx, cpy, cpz);
    const vb = d5 * d2 - d1 * d6;
    if (vb <= 0 && d2 >= 0 && d6 <= 0) return segmentDistance(apx, apy, apz, acx, acy, acz);
    const va = d3 * d6 - d5 * d4;
    if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) return segmentDistance(bpx, bpy, bpz, bcx, bcy, bcz);
    const denominator = va + vb + vc;
    const v = vb / denominator;
    const w = vc / denominator;
    return squared(apx - abx * v - acx * w, apy - aby * v - acy * w, apz - abz * v - acz * w);
  }
}

function squared(x: number, y: number, z: number): number {
  return x * x + y * y + z * z;
}

/** The squared distance from a point to a segment, both from the segment's start; a segment of no length is a point. */
function segmentDistance(px: number, py: number, pz: number, ex: number, ey: number, ez: number): number {
  const length = ex * ex + ey * ey + ez * ez;
  const t = length > 0 ? Math.min(1, Math.max(0, (px * ex + py * ey + pz * ez) / length)) : 0;
  return squared(px - t * ex, py - t * ey, pz - t * ez);
}

/** Moves the triangles whose centers lie below `cut` on `axis` to the front of `order[start..end)`; returns where the rest begin. */
function partition(order: Uint32Array, centers: Float32Array, axis: number, cut: number, start: number, end: number) {
  let low = start;
  let high = end - 1;
  while (low <= high) {
    const triangle = order[low] ?? 0;
    if ((centers[triangle * 3 + axis] ?? 0) < cut) {
      low++;
      continue;
    }
    order[low] = order[high] ?? 0;
    order[high] = triangle;
    high--;
  }
  return low;
}
