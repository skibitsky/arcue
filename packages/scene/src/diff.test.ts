import { describe, expect, it } from "vitest";
import { diffScenes } from "./diff";
import { topologyFingerprint } from "./fingerprint";
import type { Mesh } from "./mesh";
import type { SceneNode } from "./node";
import type { SceneDescription } from "./scene";

/** A `cells` × `cells` grid on the XY plane, one meter wide, lifted by `lift(vertex)` along Z. */
function grid(cells: number, lift: (vertex: number) => number = () => 0, flip = false): Mesh {
  const side = cells + 1;
  const positions: number[] = [];
  for (let row = 0; row < side; row++) {
    for (let column = 0; column < side; column++) {
      positions.push(column / cells, row / cells, lift(row * side + column));
    }
  }
  const indices: number[] = [];
  for (let row = 0; row < cells; row++) {
    for (let column = 0; column < cells; column++) {
      const a = row * side + column;
      const b = a + 1;
      const c = a + side;
      const d = c + 1;
      if (flip) indices.push(a, b, c, b, d, c);
      else indices.push(a, b, d, a, d, c);
    }
  }
  const count = side * side;
  const sourceVertex = Uint32Array.from({ length: count }, (_, vertex) => vertex);
  const index = Uint32Array.from(indices);
  return {
    restPositions: Float32Array.from(positions),
    indices: index,
    sourceVertex,
    sourceVertexCount: count,
    topology: topologyFingerprint({ indices: index, sourceVertex, sourceVertexCount: count }),
  } as Mesh;
}

function scene(meshes: Record<string, Mesh>): SceneDescription {
  const nodes: SceneNode[] = Object.keys(meshes).map((path, index) => ({
    name: path,
    path,
    parent: -1,
    kind: "mesh",
    translation: [0, 0, 0],
    rotation: [0, 0, 0, 1],
    scale: [1, 1, 1],
    mesh: index,
  }));
  return {
    nodes,
    meshes: Object.values(meshes),
    bounds: { min: [0, 0, 0], max: [1, 1, 0] },
  } as SceneDescription;
}

describe("diffScenes", () => {
  it("measures each vertex against the same vertex while the triangles stay", () => {
    const diff = diffScenes(scene({ Body: grid(2) }), scene({ Body: grid(2, (vertex) => (vertex === 4 ? 0.02 : 0)) }));
    const [body] = diff.meshes;
    expect(body).toMatchObject({ mesh: "Body", change: "moved", vertices: 9, moved: 1 });
    expect(body?.maxDistance).toBeCloseTo(0.02, 6);
    expect(body?.newer?.[4]).toBeCloseTo(0.02, 6);
    expect(body?.newer?.[0]).toBe(0);
    expect(body?.older).toEqual(body?.newer);
    expect(diff.maxDistance).toBeCloseTo(0.02, 6);
  });

  it("counts float noise below the threshold as unmoved", () => {
    const diff = diffScenes(scene({ Body: grid(2) }), scene({ Body: grid(2, () => 1e-7) }));
    expect(diff.meshes[0]).toMatchObject({ change: "same", moved: 0 });
  });

  it("measures a remeshed mesh against the other version's surface", () => {
    const diff = diffScenes(scene({ Body: grid(2) }), scene({ Body: grid(4) }));
    const [body] = diff.meshes;
    expect(body).toMatchObject({ change: "remeshed", vertices: 25, moved: 0 });
    expect(body?.maxDistance).toBeLessThan(1e-6);
    expect(body?.older).toHaveLength(9);
    expect(body?.newer).toHaveLength(25);
  });

  it("finds a moved region on a remeshed surface", () => {
    const diff = diffScenes(
      scene({ Body: grid(2) }),
      scene({ Body: grid(2, (vertex) => (vertex === 4 ? 0.1 : 0), true) }),
    );
    const [body] = diff.meshes;
    expect(body?.change).toBe("remeshed");
    expect(body?.moved).toBe(1);
    expect(body?.newer?.[4]).toBeGreaterThan(0.05);
    expect(body?.older?.[4]).toBeGreaterThan(0.05);
  });

  it("lists added meshes in the newer order and removed ones after them", () => {
    const diff = diffScenes(scene({ Old: grid(1), Body: grid(1) }), scene({ Body: grid(1), New: grid(2) }));
    expect(diff.meshes.map(({ mesh, change, moved }) => ({ mesh, change, moved }))).toEqual([
      { mesh: "Body", change: "same", moved: 0 },
      { mesh: "New", change: "added", moved: 9 },
      { mesh: "Old", change: "removed", moved: 4 },
    ]);
  });
});
