import type { ViewState } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import { describeModel, describeView } from "./chat-context";
import { fakeScene } from "./test-support";

const scene = fakeScene({
  materials: ["Skin"],
  meshes: [
    { name: "Body", grid: 2, skin: ["Hips"], material: 0 },
    { name: "Head", grid: 1 },
  ],
  bones: [{ name: "Hips" }, { name: "Spine", parent: "Hips" }],
  clips: [
    { name: "Armature|Walk", frames: 33 },
    { name: "Armature|Death", frames: 1 },
  ],
});

function view(change: Partial<ViewState> = {}): ViewState {
  return {
    camera: { position: [0, 1, 3], target: [0, 0, 0], up: [0, 1, 0], fov: 40 },
    clip: "Armature|Walk",
    frame: 12,
    range: null,
    display: { mode: "lit", skeleton: false },
    parts: { hidden: [], shown: [], isolated: null, lod: 0 },
    outlineOpen: false,
    ...change,
  };
}

describe("chat context", () => {
  it("sums up the model's meshes, bones and clips by the names people see", () => {
    const text = describeModel(scene);
    expect(text).toContain("The model has 2 meshes, 2 triangles and 2 bones");
    expect(text).toContain('Meshes: "Body", "Head".');
    expect(text).toContain('Bones, parents first: "Hips", "Spine".');
    expect(text).toContain('Materials: "Skin".');
    expect(text).toContain('Clips: "Walk" (frames 0–32), "Death" (frames 0–0).');
  });

  it("counts the triangles the default view shows, and says how many levels of detail there are", () => {
    const lods = fakeScene({
      meshes: [
        { name: "Body_LOD0", grid: 3 },
        { name: "Body_LOD1", grid: 2 },
      ],
    });
    expect(describeModel(lods)).toContain("The model has 2 meshes, 8 triangles at LOD 0 of 2 levels of detail");
  });

  it("names the clip, frame and camera the person looks at, and how the model is drawn when it isn't the default", () => {
    expect(describeView(scene, view())).toBe(
      'The person is looking at clip "Walk" at frame 12, from the front, slightly above.',
    );
    expect(describeView(scene, view({ clip: null, display: { mode: "clay", skeleton: true } }))).toBe(
      "The person is looking at the rest pose, from the front, slightly above, in clay with the skeleton shown.",
    );
    expect(describeView(scene, null)).toBeNull();
  });
});
