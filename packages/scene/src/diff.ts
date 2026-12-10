import { sameTopology } from "./fingerprint";
import { closestPointOnTriangle, sourceIndices } from "./geometry";
import type { Vec3 } from "./math";
import type { Mesh } from "./mesh";
import type { SceneDescription } from "./scene";
import { VertexIndex } from "./vertex-index";

/** A vertex counts as moved when it moved farther than this share of the newer model's size. */
export const MOVED_SHARE = 1e-5;

/**
 * How a mesh changed between two versions: "same" and "moved" keep its triangles, "remeshed" changed them, "added" is
 * only in the newer version and "removed" only in the older.
 */
export type MeshChange = "same" | "moved" | "remeshed" | "added" | "removed";

export interface MeshDiff {
  /** The mesh's node path in both versions. */
  mesh: string;
  change: MeshChange;
  /** Source vertices of the newer mesh, or of the older one when it was removed. */
  vertices: number;
  /** How many of those moved: all of an added or removed mesh's. */
  moved: number;
  /** The farthest a vertex moved, in meters; 0 for an added or removed mesh. */
  maxDistance: number;
  /**
   * How far each source vertex of the older mesh is from the newer mesh, and each of the newer from the older, at rest:
   * the distance to the same vertex when the triangles stayed, otherwise to the nearest surface. Null for the side
   * without the mesh.
   */
  older: Float32Array | null;
  newer: Float32Array | null;
}

export interface SceneDiff {
  /** The meshes of the newer version in its order, then the meshes only the older had. */
  meshes: MeshDiff[];
  /** The farthest any vertex of a mesh in both versions moved, in meters. */
  maxDistance: number;
  /** Distances up to this many meters count as unmoved. */
  threshold: number;
}

/**
 * What changed between two versions of a model at rest, mesh by mesh, matched by node path. Each source vertex gets
 * its distance from the other version: to the same vertex while the mesh keeps its triangles, otherwise to the nearest
 * point of the other version's surface around its nearest vertex.
 */
export function diffScenes(older: SceneDescription, newer: SceneDescription): SceneDiff {
  const threshold = MOVED_SHARE * Math.max(sizeOf(newer), sizeOf(older), 1e-3);
  const before = meshesByPath(older);
  const after = meshesByPath(newer);
  const meshes: MeshDiff[] = [];
  let maxDistance = 0;
  for (const [path, mesh] of after) {
    const previous = before.get(path);
    if (!previous) {
      const vertices = mesh.sourceVertexCount;
      meshes.push({ mesh: path, change: "added", vertices, moved: vertices, maxDistance: 0, older: null, newer: null });
      continue;
    }
    const diff = diffMesh(path, previous, mesh, threshold);
    maxDistance = Math.max(maxDistance, diff.maxDistance);
    meshes.push(diff);
  }
  for (const [path, mesh] of before) {
    if (after.has(path)) continue;
    const vertices = mesh.sourceVertexCount;
    meshes.push({ mesh: path, change: "removed", vertices, moved: vertices, maxDistance: 0, older: null, newer: null });
  }
  return { meshes, maxDistance, threshold };
}

function diffMesh(path: string, older: Mesh, newer: Mesh, threshold: number): MeshDiff {
  const kept = sameTopology(older.topology, newer.topology);
  const newerDistances = kept
    ? vertexDistances(older.restPositions, newer.restPositions)
    : surfaceDistances(newer.restPositions, older);
  const olderDistances = kept ? newerDistances : surfaceDistances(older.restPositions, newer);
  let moved = 0;
  let maxDistance = 0;
  for (const distance of newerDistances) {
    if (distance > threshold) moved++;
    if (distance > maxDistance) maxDistance = distance;
  }
  for (const distance of olderDistances) if (distance > maxDistance) maxDistance = distance;
  const change: MeshChange = !kept ? "remeshed" : moved > 0 ? "moved" : "same";
  return {
    mesh: path,
    change,
    vertices: newer.sourceVertexCount,
    moved,
    maxDistance,
    older: olderDistances,
    newer: newerDistances,
  };
}

function vertexDistances(from: Float32Array, to: Float32Array): Float32Array {
  const count = Math.min(from.length, to.length) / 3;
  const distances = new Float32Array(to.length / 3);
  for (let vertex = 0; vertex < count; vertex++) {
    const at = vertex * 3;
    distances[vertex] = Math.hypot(
      (to[at] ?? 0) - (from[at] ?? 0),
      (to[at + 1] ?? 0) - (from[at + 1] ?? 0),
      (to[at + 2] ?? 0) - (from[at + 2] ?? 0),
    );
  }
  return distances;
}

/** Each point's distance to the nearest point of `surface` on the triangles around the surface's nearest vertex. */
function surfaceDistances(points: Float32Array, surface: Mesh): Float32Array {
  const count = Math.floor(points.length / 3);
  const distances = new Float32Array(count);
  const positions = surface.restPositions;
  const index = new VertexIndex(positions);
  const triangles = sourceIndices(surface.indices, surface.sourceVertex);
  const around = trianglesAround(triangles, surface.sourceVertexCount);
  const corner = (vertex: number): Vec3 => [
    positions[vertex * 3] ?? 0,
    positions[vertex * 3 + 1] ?? 0,
    positions[vertex * 3 + 2] ?? 0,
  ];
  for (let vertex = 0; vertex < count; vertex++) {
    const point: Vec3 = [points[vertex * 3] ?? 0, points[vertex * 3 + 1] ?? 0, points[vertex * 3 + 2] ?? 0];
    const nearest = index.nearest(point);
    if (!nearest) {
      distances[vertex] = 0;
      continue;
    }
    let best = nearest.distance;
    const start = around.offsets[nearest.vertex] ?? 0;
    const end = around.offsets[nearest.vertex + 1] ?? start;
    for (let slot = start; slot < end; slot++) {
      const triangle = around.triangles[slot] ?? 0;
      const a = corner(triangles[triangle * 3] ?? 0);
      const b = corner(triangles[triangle * 3 + 1] ?? 0);
      const c = corner(triangles[triangle * 3 + 2] ?? 0);
      const [u, v, w] = closestPointOnTriangle(point, a, b, c);
      const distance = Math.hypot(
        u * a[0] + v * b[0] + w * c[0] - point[0],
        u * a[1] + v * b[1] + w * c[1] - point[1],
        u * a[2] + v * b[2] + w * c[2] - point[2],
      );
      if (distance < best) best = distance;
    }
    distances[vertex] = best;
  }
  return distances;
}

/** The triangles each source vertex is a corner of, as offsets into one list. */
function trianglesAround(
  triangles: Uint32Array,
  vertexCount: number,
): { offsets: Uint32Array; triangles: Uint32Array } {
  const offsets = new Uint32Array(vertexCount + 1);
  for (const vertex of triangles) if (vertex < vertexCount) offsets[vertex + 1] = (offsets[vertex + 1] ?? 0) + 1;
  for (let vertex = 0; vertex < vertexCount; vertex++)
    offsets[vertex + 1] = (offsets[vertex + 1] ?? 0) + (offsets[vertex] ?? 0);
  const filled = offsets.slice(0, vertexCount);
  const list = new Uint32Array(offsets[vertexCount] ?? 0);
  for (let slot = 0; slot < triangles.length; slot++) {
    const vertex = triangles[slot] ?? 0;
    if (vertex >= vertexCount) continue;
    const at = filled[vertex] ?? 0;
    list[at] = Math.floor(slot / 3);
    filled[vertex] = at + 1;
  }
  return { offsets, triangles: list };
}

function meshesByPath(scene: SceneDescription): Map<string, Mesh> {
  const meshes = new Map<string, Mesh>();
  for (const node of scene.nodes) {
    const mesh = node.mesh === null ? undefined : scene.meshes[node.mesh];
    if (mesh && !meshes.has(node.path)) meshes.set(node.path, mesh);
  }
  return meshes;
}

function sizeOf(scene: SceneDescription): number {
  const { min, max } = scene.bounds;
  const size = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
  return Number.isFinite(size) ? size : 0;
}
