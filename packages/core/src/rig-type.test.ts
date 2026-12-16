import type { SceneNode } from "@arcue/scene";
import { describe, expect, it } from "vitest";
import { rigType } from "./rig-type";

/** Bones by name, each under the one before it unless it names its parent, placed at `at` from its parent. */
function rig(
  bones: readonly (readonly [name: string, parent?: string | null, at?: readonly [number, number, number]])[],
): {
  nodes: SceneNode[];
  bones: number[];
} {
  const nodes: SceneNode[] = [];
  for (const [index, [name, parent, at]] of bones.entries()) {
    const parentIndex =
      parent === null ? -1 : parent === undefined ? index - 1 : nodes.findIndex((node) => node.name === parent);
    nodes.push({
      name,
      path: name,
      parent: parentIndex,
      kind: "bone",
      translation: at ? [at[0], at[1], at[2]] : [0, 0.1, 0],
      rotation: [0, 0, 0, 1],
      scale: [1, 1, 1],
      mesh: null,
    });
  }
  return { nodes, bones: nodes.map((_, index) => index) };
}

function typeOf(bones: Parameters<typeof rig>[0]): ReturnType<typeof rigType> {
  const { nodes, bones: indices } = rig(bones);
  return rigType(nodes, indices);
}

/** A biped named as `name` names each bone, standing with its arms out at shoulder height. */
function biped(name: (bone: string, side?: "L" | "R") => string): Parameters<typeof rig>[0] {
  const side = (s: "L" | "R") => (s === "L" ? 1 : -1);
  return [
    [name("Hips"), null, [0, 1, 0]],
    [name("Spine"), name("Hips"), [0, 0.2, 0]],
    [name("Chest"), name("Spine"), [0, 0.2, 0]],
    [name("Neck"), name("Chest"), [0, 0.2, 0]],
    [name("Head"), name("Neck"), [0, 0.1, 0]],
    ...(["L", "R"] as const).flatMap((s) => [
      [name("Shoulder", s), name("Chest"), [side(s) * 0.1, 0.15, 0]] as const,
      [name("UpperArm", s), name("Shoulder", s), [side(s) * 0.1, 0, 0]] as const,
      [name("LowerArm", s), name("UpperArm", s), [side(s) * 0.3, 0, 0]] as const,
      [name("Hand", s), name("LowerArm", s), [side(s) * 0.3, 0, 0]] as const,
      [name("Index1", s), name("Hand", s), [side(s) * 0.05, 0, 0]] as const,
      [name("UpperLeg", s), name("Hips"), [side(s) * 0.1, -0.05, 0]] as const,
      [name("LowerLeg", s), name("UpperLeg", s), [0, -0.45, 0]] as const,
      [name("Foot", s), name("LowerLeg", s), [0, -0.45, 0]] as const,
      [name("Toe", s), name("Foot", s), [0, -0.05, 0.1]] as const,
    ]),
  ];
}

const MIXAMO: Readonly<Record<string, string>> = {
  Chest: "Spine2",
  UpperArm: "Arm",
  LowerArm: "ForeArm",
  UpperLeg: "UpLeg",
  LowerLeg: "Leg",
  Index1: "HandIndex1",
  Toe: "ToeBase",
};
const UNREAL: Readonly<Record<string, string>> = {
  Hips: "pelvis",
  Spine: "spine_01",
  Chest: "spine_02",
  Neck: "neck_01",
  Head: "head",
  Shoulder: "clavicle",
  UpperArm: "upperarm",
  LowerArm: "lowerarm",
  Hand: "hand",
  Index1: "index_01",
  UpperLeg: "thigh",
  LowerLeg: "calf",
  Foot: "foot",
  Toe: "ball",
};
const RIGIFY: Readonly<Record<string, string>> = {
  Hips: "spine",
  Spine: "spine.001",
  Chest: "spine.002",
  Neck: "spine.004",
  Head: "spine.006",
  Shoulder: "shoulder",
  UpperArm: "upper_arm",
  LowerArm: "forearm",
  Hand: "hand",
  Index1: "f_index.01",
  UpperLeg: "thigh",
  LowerLeg: "shin",
  Foot: "foot",
  Toe: "toe",
};

describe("rig type", () => {
  it("finds a humanoid in the rigs people export, whatever names their tools give the bones", () => {
    expect(
      typeOf(
        biped((bone, s) => `mixamorig:${s === undefined ? "" : s === "L" ? "Left" : "Right"}${MIXAMO[bone] ?? bone}`),
      ),
    ).toBe("humanoid");
    expect(typeOf(biped((bone, s) => `${UNREAL[bone] ?? bone}${s === undefined ? "" : `_${s.toLowerCase()}`}`))).toBe(
      "humanoid",
    );
    expect(typeOf(biped((bone, s) => `DEF-${RIGIFY[bone] ?? bone}${s === undefined ? "" : `.${s}`}`))).toBe("humanoid");
    expect(
      typeOf(
        biped(
          (bone, s) =>
            `Bip01${s === undefined ? "" : ` ${s}`} ${bone === "LowerArm" ? "Forearm" : bone === "LowerLeg" ? "Calf" : bone === "UpperLeg" ? "Thigh" : bone}`,
        ),
      ),
    ).toBe("humanoid");
    expect(typeOf(biped((bone, s) => `${s === undefined ? "" : s === "L" ? "lf_" : "rt_"}${bone}`))).toBe("humanoid");
    expect(typeOf(biped((bone, s) => `${s === undefined ? "" : s === "L" ? "Lf" : "Rt"}${bone}`))).toBe("humanoid");
  });

  it("finds four legs by their names, front and hind on both sides", () => {
    const legs = (end: "Front" | "Back", side: "L" | "R") => [
      [`Leg_${end}_Upper_${side}`, "Spine", [0, -0.1, 0]] as const,
      [`Leg_${end}_Lower_${side}`, undefined, [0, -0.3, 0]] as const,
      [`Paw_${end}_${side}`, undefined, [0, -0.3, 0]] as const,
    ];
    expect(
      typeOf([
        ["Root", null, [0, 0.7, 0]],
        ["Spine"],
        ["Neck"],
        ["Head"],
        ...legs("Front", "L"),
        ...legs("Front", "R"),
        ...legs("Back", "L"),
        ...legs("Back", "R"),
      ]),
    ).toBe("four-legged");
    const corner = (where: "FL" | "FR" | "BL" | "BR") => [
      [`Thigh_${where}`, "Pelvis"] as const,
      [`Shin_${where}`] as const,
      [`Hoof_${where}`] as const,
    ];
    expect(typeOf([["Pelvis", null], ...corner("FL"), ...corner("FR"), ...corner("BL"), ...corner("BR")])).toBe(
      "four-legged",
    );
  });

  it("finds four legs where the front legs are named as arms but end at the ground, with or without wings", () => {
    const side = (s: "L" | "R") => (s === "L" ? 0.2 : -0.2);
    const animal: Parameters<typeof rig>[0] = [
      ["Hips", null, [0, 0.8, -0.5]],
      ["Spine", "Hips", [0, 0, 0.5]],
      ["Chest", "Spine", [0, 0, 0.5]],
      ["Neck", "Chest", [0, 0.2, 0.2]],
      ["Head", "Neck", [0, 0.1, 0.1]],
      ...(["L", "R"] as const).flatMap((s) => [
        [`UpperArm.${s}`, "Chest", [side(s), -0.1, 0]] as const,
        [`ForeArm.${s}`, `UpperArm.${s}`, [0, -0.35, 0]] as const,
        [`Hand.${s}`, `ForeArm.${s}`, [0, -0.35, 0]] as const,
        [`Thigh.${s}`, "Hips", [side(s), -0.1, 0]] as const,
        [`Calf.${s}`, `Thigh.${s}`, [0, -0.35, 0]] as const,
        [`Foot.${s}`, `Calf.${s}`, [0, -0.35, 0]] as const,
      ]),
    ];
    expect(typeOf(animal)).toBe("four-legged");
    const wings = (["L", "R"] as const).flatMap((s) => [
      [`WingArm.${s}`, "Chest", [side(s), 0.3, 0]] as const,
      [`WingForeArm.${s}`, `WingArm.${s}`, [side(s) * 4, 0.3, 0]] as const,
      [`WingHand.${s}`, `WingForeArm.${s}`, [side(s) * 4, 0.1, 0]] as const,
    ]);
    expect(typeOf([...animal, ...wings])).toBe("four-legged");
    const angel = biped((bone, s) => `${bone}${s === undefined ? "" : `.${s}`}`);
    expect(typeOf([...angel, ...wings])).toBe("humanoid");
  });

  it("names other skeletons other, and none without bones", () => {
    expect(typeOf([["Root", null], ["Tail1"], ["Tail2"], ["Tail3"]])).toBe("other");
    const legs = Array.from({ length: 8 }, (_, index) => [
      [`Leg${index}_Upper_${index % 2 === 0 ? "L" : "R"}`, "Body"] as const,
      [`Leg${index}_Lower_${index % 2 === 0 ? "L" : "R"}`] as const,
      [`Foot${index}_${index % 2 === 0 ? "L" : "R"}`] as const,
    ]).flat();
    expect(typeOf([["Body", null], ...legs])).toBe("other");
    expect(typeOf(biped((bone, s) => `${bone}${s ?? ""}`).filter(([name]) => !name.startsWith("UpperLeg")))).toBe(
      "other",
    );
    expect(rigType([], [])).toBeNull();
  });

  it("keeps a limb to its side, so a chain that crosses to the other side is no limb", () => {
    expect(
      typeOf([
        ["Hips", null],
        ["Spine"],
        ["Head"],
        ["UpperArm_L", "Spine"],
        ["LowerArm_R"],
        ["Hand_L"],
        ["UpperArm_R", "Spine"],
        ["LowerArm_R2"],
        ["Hand_R"],
        ["UpperLeg_L", "Hips"],
        ["LowerLeg_L"],
        ["Foot_L"],
        ["UpperLeg_R", "Hips"],
        ["LowerLeg_R"],
        ["Foot_R"],
      ]),
    ).toBe("other");
  });
});
