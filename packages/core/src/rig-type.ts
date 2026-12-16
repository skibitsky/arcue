import { restWorldMatrices, type SceneNode } from "@arcue/scene";

/** What a model's skeleton is, as its bones' names and chains show: a person's, an animal's on four legs, or another. */
export type RigType = "humanoid" | "four-legged" | "other";

type Side = "left" | "right";
type End = "front" | "hind";

interface BoneName {
  side: Side | null;
  end: End | null;
  /** The name's words without the side, the end and numbers, run together in lower case, such as "upperarm". */
  base: string;
}

interface Limb {
  kind: "arm" | "leg";
  side: Side;
  end: End | null;
  /** The bone the limb ends in, such as the hand or the foot. */
  tip: number;
  /** The limb's segment nearest the body, such as the upper arm. */
  top: number;
}

const SIDES: Readonly<Record<string, Side>> = {
  l: "left",
  left: "left",
  lft: "left",
  lf: "left",
  r: "right",
  right: "right",
  rgt: "right",
  rt: "right",
};
/** Words that name a side and an end at once, as "Leg_FL" for the front left leg. */
const CORNERS: Readonly<Record<string, [End, Side]>> = {
  fl: ["front", "left"],
  fr: ["front", "right"],
  bl: ["hind", "left"],
  br: ["hind", "right"],
  hl: ["hind", "left"],
  hr: ["hind", "right"],
  rl: ["hind", "left"],
  rr: ["hind", "right"],
};
const FRONT = /front|foreleg|forelimb|forefoot|forepaw/;
const HIND = /hind|rear|back(?=leg|foot|paw|thigh|shin|calf)/;
const HAND = /hand|wrist/;
const FOOT = /foot|ankle|paw|hoof/;
const ARM = /arm|elbow/;
const LEG = /leg|thigh|calf|shin|knee/;
const TORSO = /spine|chest|torso|pelvis|hips|neck|head/;
const UPPER_BODY = /head|neck|spine|chest|torso/;
/** How far up from a hand or foot its limb's segments are looked for. */
const LIMB_REACH = 8;
/** Front legs end this close to the ground, as a share of the skeleton's height; a person's hands end well above. */
const GROUND_SHARE = 0.25;

/**
 * Names a skeleton from its bones' names and chains, the way Unity's humanoid avatar mapping finds bones: "humanoid"
 * with a left and a right arm, each an upper and a lower segment ending in a hand, two such legs ending in feet, and a
 * spine, neck or head; "four-legged" with front and hind legs on both sides, named so or with front legs that end at
 * the ground; "other" for any other skeleton. Null without bones.
 */
export function rigType(nodes: readonly SceneNode[], bones: readonly number[]): RigType | null {
  if (bones.length === 0) return null;
  const names = new Map(bones.flatMap((index) => (nodes[index] ? [[index, boneName(nodes[index].name)]] : [])));
  const limbs = findLimbs(nodes, names);
  const legs = limbs.filter((limb) => limb.kind === "leg");
  const arms = limbs.filter((limb) => limb.kind === "arm");
  const corners = new Set(limbs.flatMap((limb) => (limb.end === null ? [] : [`${limb.end} ${limb.side}`])));
  if (corners.size === 4) return "four-legged";
  const bothSides = (list: readonly Limb[]) =>
    list.some((limb) => limb.side === "left") && list.some((limb) => limb.side === "right");
  if (bothSides(arms) && bothSides(legs)) {
    if (armsReachGround(nodes, arms, legs, bones)) return "four-legged";
    if ([...names.values()].some((name) => UPPER_BODY.test(name.base))) return "humanoid";
  }
  const sides = (side: Side) => legs.filter((limb) => limb.side === side).length;
  if (arms.length === 0 && sides("left") === 2 && sides("right") === 2) return "four-legged";
  return "other";
}

/** A bone's name read for its side, its end and its words, without a namespace such as "mixamorig:". */
function boneName(name: string): BoneName {
  const local = name.split(/[:|]/).at(-1) ?? name;
  const words = local
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "" && !/^\d+$/.test(word) && !/^bip0*1$/.test(word) && !/^(def|org|mch)$/.test(word));
  let side: Side | null = null;
  let end: End | null = null;
  const kept: string[] = [];
  for (const word of words) {
    const corner = CORNERS[word];
    if (corner) [end, side] = corner;
    else if (SIDES[word]) side = SIDES[word] ?? null;
    else kept.push(word);
  }
  const base = kept.join("").replace(/\d+/g, "");
  end ??= FRONT.test(base) ? "front" : HIND.test(base) ? "hind" : null;
  return { side, end, base };
}

/**
 * The arms and legs: a bone named as a hand or a foot, on one side, with at least two segments of an arm or a leg
 * above it on that side before the torso. A limb is found once, by its top segment, however many tips it has.
 */
function findLimbs(nodes: readonly SceneNode[], names: ReadonlyMap<number, BoneName>): Limb[] {
  const limbs = new Map<number, Limb>();
  for (const [tip, name] of names) {
    const kind = HAND.test(name.base) ? "arm" : FOOT.test(name.base) ? "leg" : null;
    if (kind === null) continue;
    const segment = kind === "arm" ? ARM : LEG;
    let side = name.side;
    let end = name.end;
    let top: number | null = null;
    let segments = 0;
    for (let index = nodes[tip]?.parent ?? -1, steps = 0; index >= 0 && steps < LIMB_REACH; steps++) {
      const above = names.get(index);
      if (above === undefined || TORSO.test(above.base)) break;
      if (above.side !== null && side !== null && above.side !== side) break;
      if (segment.test(above.base) && !(kind === "arm" ? HAND : FOOT).test(above.base)) {
        segments++;
        top = index;
        side ??= above.side;
        end ??= above.end;
      }
      index = nodes[index]?.parent ?? -1;
    }
    if (segments < 2 || side === null || top === null || limbs.has(top)) continue;
    limbs.set(top, { kind, side, end, tip, top });
  }
  return [...limbs.values()];
}

/**
 * Whether an arm on each side ends near the lowest foot, as an animal's front legs do and a person's arms never do. Its
 * other arms, such as wings, may end higher.
 */
function armsReachGround(
  nodes: readonly SceneNode[],
  arms: readonly Limb[],
  legs: readonly Limb[],
  bones: readonly number[],
): boolean {
  const worlds = restWorldMatrices(nodes);
  const heightOf = (index: number) => worlds[index]?.[13] ?? 0;
  const ground = Math.min(...legs.map((leg) => heightOf(leg.tip)));
  const top = Math.max(...bones.map(heightOf));
  const height = top - ground;
  if (!(height > 0)) return false;
  const reach = (side: Side) =>
    arms.some((arm) => arm.side === side && heightOf(arm.tip) - ground < height * GROUND_SHARE);
  return reach("left") && reach("right");
}
