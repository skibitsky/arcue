import { sameTopology } from "./fingerprint";
import { sourceIndices } from "./geometry";
import type { Mesh } from "./mesh";
import type { SceneDescription } from "./scene";
import { TriangleTree } from "./triangle-tree";
import { VertexIndex } from "./vertex-index";

/** A vertex counts as moved when it moved farther than this share of the model's size. */
export const MOVED_SHARE = 1e-5;

/** Float noise grows with the distance from the origin: no vertex counts as moved by less than this share of it. */
const NOISE_SHARE = 1e-6;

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
  /**
   * Vertices that moved: of the newer mesh while it keeps its triangles; of either version, off the other's surface,
   * when it was remeshed; all of an added or removed mesh's.
   */
  moved: number;
  /** The farthest a vertex moved, in meters; 0 for an added or removed mesh. */
  maxDistance: number;
  /**
   * How far each source vertex of the older mesh is from the newer mesh, and each of the newer from the older, at rest:
   * the distance to the same vertex when the triangles stayed, otherwise to the nearest point of the other surface.
   * Null for the side without the mesh.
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
 * point of the other version's surface. A mesh without vertices in one version counts as added or removed.
 */
export function diffScenes(older: SceneDescription, newer: SceneDescription): SceneDiff {
  const threshold = Math.max(
    MOVED_SHARE * Math.max(sizeOf(newer), sizeOf(older), 1e-3),
    NOISE_SHARE * Math.max(reachOf(newer), reachOf(older)),
  );
  const before = meshesByPath(older);
  const after = meshesByPath(newer);
  const meshes: MeshDiff[] = [];
  let maxDistance = 0;
  const whole = (path: string, mesh: Mesh, change: "added" | "removed"): MeshDiff => {
    const vertices = mesh.sourceVertexCount;
    return { mesh: path, change, vertices, moved: vertices, maxDistance: 0, older: null, newer: null };
  };
  for (const [path, mesh] of after) {
    const previous = before.get(path);
    if (!previous || previous.sourceVertexCount === 0) {
      meshes.push(whole(path, mesh, "added"));
      continue;
    }
    if (mesh.sourceVertexCount === 0) {
      meshes.push(whole(path, previous, "removed"));
      continue;
    }
    const diff = diffMesh(path, previous, mesh, threshold);
    maxDistance = Math.max(maxDistance, diff.maxDistance);
    meshes.push(diff);
  }
  for (const [path, mesh] of before) if (!after.has(path)) meshes.push(whole(path, mesh, "removed"));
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
  if (!kept) {
    for (const distance of olderDistances) {
      if (distance > threshold) moved++;
      if (distance > maxDistance) maxDistance = distance;
    }
  }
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

/**
 * Each point's distance to the nearest point of `surface`, or to its nearest vertex when it has no triangles.
 */
function surfaceDistances(points: Float32Array, surface: Mesh): Float32Array {
  const count = Math.floor(points.length / 3);
  const distances = new Float32Array(count);
  const triangles = sourceIndices(surface.indices, surface.sourceVertex);
  const tree = triangles.length >= 3 ? new TriangleTree(surface.restPositions, triangles) : null;
  const index = tree ? null : new VertexIndex(surface.restPositions);
  for (let vertex = 0; vertex < count; vertex++) {
    const x = points[vertex * 3] ?? 0;
    const y = points[vertex * 3 + 1] ?? 0;
    const z = points[vertex * 3 + 2] ?? 0;
    const distance = tree ? tree.distance(x, y, z) : (index?.nearest([x, y, z])?.distance ?? 0);
    distances[vertex] = Number.isFinite(distance) ? distance : 0;
  }
  return distances;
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

/** The farthest any corner of the scene's bounds is from the origin along an axis. */
function reachOf(scene: SceneDescription): number {
  const reach = Math.max(...scene.bounds.min.map(Math.abs), ...scene.bounds.max.map(Math.abs));
  return Number.isFinite(reach) ? reach : 0;
}
