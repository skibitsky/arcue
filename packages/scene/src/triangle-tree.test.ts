import { describe, expect, it } from "vitest";
import { closestSurfacePoint } from "./geometry";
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

function minus(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function projectionDistance(point: Vec3, a: Vec3, b: Vec3, c: Vec3): number {
  const normal = cross(minus(b, a), minus(c, a));
  const length = Math.hypot(...normal);
  let inside = length > 0;
  let nearestEdge = Infinity;
  for (const [from, to] of [
    [a, b],
    [b, c],
    [c, a],
  ] as const) {
    const edge = minus(to, from);
    const delta = minus(point, from);
    if (dot(normal, cross(edge, delta)) < 0) inside = false;
    const squared = dot(edge, edge);
    const t = squared === 0 ? 0 : Math.max(0, Math.min(1, dot(delta, edge) / squared));
    const offset = minus(delta, [t * edge[0], t * edge[1], t * edge[2]]);
    nearestEdge = Math.min(nearestEdge, Math.hypot(...offset));
  }
  return inside ? Math.abs(dot(normal, minus(point, a))) / length : nearestEdge;
}

describe("TriangleTree", () => {
  it.each([
    { seed: 7, vertices: 600, faces: 400 },
    { seed: 187, vertices: 9, faces: 12 },
    { seed: 2091, vertices: 2, faces: 7 },
  ])("agrees with projection onto every face and edge, seed $seed", ({ seed, vertices, faces }) => {
    const random = numbers(seed);
    const positions = Float32Array.from({ length: vertices * 3 }, () => random() * 2 - 1);
    const triangles = Uint32Array.from({ length: faces * 3 }, () => Math.floor(random() * vertices));
    const corner = (index: number): Vec3 => {
      const start = (triangles[index] ?? 0) * 3;
      return [positions[start] ?? 0, positions[start + 1] ?? 0, positions[start + 2] ?? 0];
    };
    const surface = Array.from(
      { length: faces },
      (_, i) => [corner(i * 3), corner(i * 3 + 1), corner(i * 3 + 2)] as const,
    );
    const tree = new TriangleTree(positions, triangles);
    for (let point = 0; point < 200; point++) {
      const at: Vec3 = [random() * 3 - 1.5, random() * 3 - 1.5, random() * 3 - 1.5];
      const distances = surface.map(([a, b, c]) => projectionDistance(at, a, b, c));
      const nearest = Math.min(...distances);
      const query = `query ${point} at [${at}]`;
      expect(tree.distance(...at), query).toBeCloseTo(nearest, 7);
      const hit = closestSurfacePoint(positions, triangles, at);
      if (!hit) throw new Error(`Missing surface point for ${query}`);
      expect(distances[hit.triangle], query).toBeCloseTo(nearest, 7);
      expect(hit.distance, query).toBeCloseTo(nearest, 7);
      expect(Math.hypot(...minus(hit.point, at)), query).toBeCloseTo(nearest, 7);
      expect(Math.min(...hit.weights), query).toBeGreaterThanOrEqual(-1e-12);
      expect(
        hit.weights.reduce((sum, weight) => sum + weight),
        query,
      ).toBeCloseTo(1, 12);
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
