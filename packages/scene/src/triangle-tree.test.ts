import { describe, expect, it } from "vitest";
import { closestPointOnTriangle } from "./geometry";
import type { Vec3 } from "./math";
import { TriangleTree } from "./triangle-tree";

/** A deterministic stream of numbers in [0, 1). */
function numbers(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function bruteDistance(positions: Float32Array, triangles: Uint32Array, point: Vec3): number {
  let best = Number.POSITIVE_INFINITY;
  const corner = (index: number): Vec3 => {
    const vertex = triangles[index] ?? 0;
    return [positions[vertex * 3] ?? 0, positions[vertex * 3 + 1] ?? 0, positions[vertex * 3 + 2] ?? 0];
  };
  for (let triangle = 0; triangle < triangles.length / 3; triangle++) {
    const [a, b, c] = [corner(triangle * 3), corner(triangle * 3 + 1), corner(triangle * 3 + 2)];
    const [u, v, w] = closestPointOnTriangle(point, a, b, c);
    const x = u * a[0] + v * b[0] + w * c[0];
    const y = u * a[1] + v * b[1] + w * c[1];
    const z = u * a[2] + v * b[2] + w * c[2];
    best = Math.min(best, Math.hypot(x - point[0], y - point[1], z - point[2]));
  }
  return best;
}

describe("TriangleTree", () => {
  it("finds the same distance to the nearest triangle as checking every one", () => {
    const random = numbers(7);
    const vertices = 600;
    const positions = Float32Array.from({ length: vertices * 3 }, () => random() * 2 - 1);
    const triangles = Uint32Array.from({ length: 400 * 3 }, () => Math.floor(random() * vertices));
    const tree = new TriangleTree(positions, triangles);
    for (let point = 0; point < 200; point++) {
      const at: Vec3 = [random() * 3 - 1.5, random() * 3 - 1.5, random() * 3 - 1.5];
      expect(tree.distance(...at)).toBeCloseTo(bruteDistance(positions, triangles, at), 5);
    }
  });

  it("measures to a triangle whose corners meet as to its edges", () => {
    const line = new TriangleTree(new Float32Array([0, 0, 0, 0, 0, 0, 0, 1, 0]), new Uint32Array([0, 1, 2]));
    expect(line.distance(1, 0.5, 0)).toBeCloseTo(1, 6);
    expect(line.distance(0, 2, 0)).toBeCloseTo(1, 6);
    const point = new TriangleTree(new Float32Array([1, 1, 1, 1, 1, 1, 1, 1, 1]), new Uint32Array([0, 1, 2]));
    expect(point.distance(1, 1, 3)).toBeCloseTo(2, 6);
  });

  it("is infinitely far from a point when it has no triangles", () => {
    expect(new TriangleTree(new Float32Array(9), new Uint32Array()).distance(0, 0, 0)).toBe(Number.POSITIVE_INFINITY);
  });
});
