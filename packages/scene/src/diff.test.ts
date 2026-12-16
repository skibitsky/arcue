import { describe, expect, it } from "vitest";
import { diffScenes } from "./diff";
import { topologyFingerprint } from "./fingerprint";
import type { Mesh } from "./mesh";
import type { SceneNode } from "./node";
import type { SceneDescription } from "./scene";
import { stripScene } from "./test-fixture";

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
  it("measures a morph-only edit on the requested frame, once per source vertex across seams", () => {
    const before = stripScene();
    const after = stripScene();
    const clip = before.clips[0];
    if (!clip) throw new Error("Missing strip clip");
    clip.tracks = clip.tracks.filter((track) => track.property !== "weights");
    expect(diffScenes(before, after).meshes[0]).toMatchObject({ change: "same", moved: 0 });
    const start = diffScenes(before, after, { clip: clip.name, frame: 0 });
    expect(start.maxDistance).toBe(0);
    const middle = diffScenes(before, after, { clip: clip.name, frame: 15 });
    expect(middle.meshes[0]).toMatchObject({ change: "moved", vertices: 6, moved: 2 });
    expect(middle.maxDistance).toBeCloseTo(0.05, 6);
    expect(middle.meshes[0]?.newer?.slice(0, 4)).toEqual(new Float32Array(4));
    const last = diffScenes(before, after, { clip: clip.name, frame: 30 });
    expect(last.maxDistance).toBeCloseTo(0.1, 6);
    expect(diffScenes(before, after).maxDistance).toBe(0);
  });

  it("uses each clip's frame rate and rejects a frame that only one version contains", () => {
    const before = stripScene();
    const after = stripScene();
    const clip = before.clips[0];
    if (!clip) throw new Error("Missing strip clip");
    clip.fps = 15;
    clip.frameCount = 16;
    expect(diffScenes(before, after, { clip: clip.name, frame: 15 }).maxDistance).toBeGreaterThan(0.5);
    expect(() => diffScenes(before, after, { clip: clip.name, frame: 16 })).toThrow(/frame/i);
    expect(() => diffScenes(before, after, { clip: "Bend", frame: 1 })).toThrow(/clip/i);
  });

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
    expect(body?.moved).toBe(2);
    expect(body?.newer?.[4]).toBeGreaterThan(0.05);
    expect(body?.older?.[4]).toBeGreaterThan(0.05);
  });

  it("measures to the exact nearest point, however the surface is cut into triangles", () => {
    const disc = (center: boolean): Mesh => {
      const sides = 12;
      const positions: number[] = center ? [0.5, 0.5, 0] : [];
      for (let side = 0; side < sides; side++) {
        const angle = (side / sides) * Math.PI * 2;
        positions.push(0.5 + 0.5 * Math.cos(angle), 0.5 + 0.5 * Math.sin(angle), 0);
      }
      const indices: number[] = [];
      for (let side = 0; side < sides; side++) {
        if (center) indices.push(0, 1 + side, 1 + ((side + 1) % sides));
        else if (side > 0 && side < sides - 1) indices.push(0, side, side + 1);
      }
      const count = positions.length / 3;
      const sourceVertex = Uint32Array.from({ length: count }, (_, vertex) => vertex);
      const index = Uint32Array.from(indices);
      return {
        restPositions: Float32Array.from(positions),
        indices: index,
        sourceVertex,
        sourceVertexCount: count,
        topology: topologyFingerprint({ indices: index, sourceVertex, sourceVertexCount: count }),
      } as Mesh;
    };
    const diff = diffScenes(scene({ Cap: disc(true) }), scene({ Cap: disc(false) }));
    expect(diff.meshes[0]).toMatchObject({ change: "remeshed", moved: 0 });
    expect(diff.maxDistance).toBeLessThan(1e-6);
  });

  it("counts geometry the newer version took away as moved", () => {
    const diff = diffScenes(scene({ Body: grid(2, (vertex) => (vertex === 4 ? 0.2 : 0)) }), scene({ Body: grid(4) }));
    const [body] = diff.meshes;
    expect(body?.change).toBe("remeshed");
    expect(body?.moved).toBeGreaterThan(0);
    expect(body?.maxDistance).toBeCloseTo(0.2, 6);
    expect(body?.older?.[4]).toBeCloseTo(0.2, 6);
  });

  it("counts a mesh without vertices in one version as added or removed", () => {
    const empty = { ...grid(1), restPositions: new Float32Array(), sourceVertexCount: 0 } as Mesh;
    const added = diffScenes(scene({ Body: empty }), scene({ Body: grid(1) }));
    const removed = diffScenes(scene({ Body: grid(1) }), scene({ Body: empty }));
    expect(added.meshes[0]).toMatchObject({ change: "added", moved: 4 });
    expect(removed.meshes[0]).toMatchObject({ change: "removed", moved: 4 });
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
