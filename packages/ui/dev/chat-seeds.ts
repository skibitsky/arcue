import type { ChatItem, ChatModel } from "@arcue/protocol";
import type { FakeChatSeed } from "./fake-core";
import { STONE_RESONATOR_PATH } from "./sample-data";

/** The key a dev model has, in the shape of a real one. */
function key(n: number): string {
  return `asset_01kc${String(n).padStart(22, "0")}`;
}

const MODELS: ChatModel[] = [
  { asset: key(1), name: "StoneResonator.fbx", path: STONE_RESONATOR_PATH },
  { asset: key(2), name: "BoulderBug.fbx", path: "/work/iza/Assets/Art/Characters/BoulderBug/Models/BoulderBug.fbx" },
  {
    asset: key(3),
    name: "StoneStriker.fbx",
    path: "/work/iza/Assets/Art/Characters/StoneStriker/Models/StoneStriker.fbx",
  },
  { asset: key(4), name: "rock-lods.fbx", path: "/work/iza/Assets/Art/Props/Rocks/rock-lods.fbx" },
  { asset: key(5), name: "crate.fbx", path: "/work/iza/Assets/Art/Props/Crate/crate.fbx" },
  { asset: key(6), name: "beetle.fbx", path: "/work/iza/Assets/Art/Characters/Beetle/beetle.fbx" },
  {
    asset: key(7),
    name: "Moss_Golem_Final_v3_backup.fbx",
    path: "/work/iza/Assets/Art/Characters/MossGolem/Moss_Golem_Final_v3_backup.fbx",
  },
];

const [RESONATOR, BOULDER_BUG] = MODELS;

const ASKS = [
  "Wider shoulders",
  "Rename bones for Unity",
  "Lighter LODs for the cliff",
  "Stone texture for the beetle",
  "Heavier landing in Jump",
  "Chipped crate edges",
  "Beetle walk cycle",
  "Fix the hand weights",
  "Fewer triangles on the rocks",
  "Crate UVs for baking",
  "Idle breathing",
  "Shell color variations",
  "Moss on the big rock",
  "Golem proportions pass",
  "Crate as a prop set",
  "Tighter elbow deformation",
  "Slower charge wind-up",
  "Cleaner foot contacts in Walk",
  "Bake the ambient occlusion again",
  "Smaller head on the striker",
];

const FIRST_MESSAGES = [
  "The shoulders feel too narrow for his size. Widen them a bit.",
  "The knees pop through the shell at frame 40 of the walk, can you look at the weights around them and keep the shell rigid?",
  "Make the death fall heavier, it floats for too long before it hits the ground.",
  "Can you merge the three rock LODs into one file with the right names?",
  "The crate's corners look too sharp next to the rocks.",
  "Lower the tail so it doesn't clip through the ground when he turns.",
];

const FOLLOW_UPS = [
  "Now do the same on this one.",
  "Match the proportions of the other model here.",
  "Use the same stone texture on this one, keep the legs dark.",
  "Check the weights here too.",
];

const REPLIES = [
  "I widened the shoulders by about 2 cm on each side and kept the arms where they were. Open the comparison to see the change.",
  "I moved the weights of the knee vertices to the thigh bone, so the shell stays rigid through the walk.",
  "I made the fall heavier: he now hits the ground at frame 38 instead of 52, and the bounce after it is half as high.",
  "Done. The rocks now have LOD0 to LOD2 in one file, named the way Unity expects.",
];

/** Whether a model the dev chats worked on is gone, as the models outside the sample set are. */
export function devChatModelGone(path: string): boolean {
  return MODELS.some((model) => model.path === path) && !GOOD.has(path);
}

const GOOD = new Set(MODELS.slice(0, 3).map((model) => model.path));

/** A random number generator that gives the same numbers on every page load. */
function seeded(start: number): () => number {
  let state = start;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return state / 4_294_967_296;
  };
}

function pick<T>(items: readonly T[], random: () => number): T {
  const item = items[Math.floor(random() * items.length)];
  if (item === undefined) throw new Error("Nothing to pick from.");
  return item;
}

function chatId(n: number): string {
  return `chat_01kc${String(n).padStart(22, "0")}`;
}

/**
 * A few hundred chats for the dev page, newest first: a few that work, wait or finished unread at the top, some with
 * a name and some with only their first message, about one to three models each.
 */
export function devChats(now: number, count = 320): FakeChatSeed[] {
  const random = seeded(7);
  const chats: FakeChatSeed[] = [];
  let at = now - 4 * 60_000;
  for (let n = 0; n < count; n++) {
    const first = pick(FIRST_MESSAGES, random);
    const named = random() < 0.8;
    const ask = pick(ASKS, random);
    const title = named
      ? `${ask}${n >= ASKS.length && !ask.endsWith("again") && random() < 0.3 ? " again" : ""}`
      : null;
    const models: ChatModel[] = [];
    const modelCount = random() < 0.7 ? 1 : random() < 0.7 ? 2 : 3;
    while (models.length < modelCount) {
      const model = pick(MODELS, random);
      if (!models.includes(model)) models.push(model);
    }
    const items: ChatItem[] = [...models].reverse().flatMap((model, index): ChatItem[] => [
      { kind: "model", id: `m${n}-${index}`, asset: model.asset, name: model.name },
      {
        kind: "user",
        id: `u${n}-${index}`,
        text: index === 0 ? first : pick(FOLLOW_UPS, random),
        comments: [],
        delivery: "turn",
        asset: model.asset,
      },
      { kind: "agent", id: `a${n}-${index}`, text: pick(REPLIES, random) },
    ]);
    chats.push({
      id: chatId(count - n),
      title,
      preview: first,
      models,
      updatedAt: at,
      ...(n === 1 ? { status: "waiting" as const } : n === 2 ? { status: "working" as const } : {}),
      ...(n === 3 ? { unread: true } : {}),
      items: n === 2 ? items.slice(0, -1) : items,
    });
    at -= Math.floor((n < 12 ? 40 : 600) * 60_000 * (0.2 + random()));
  }
  const first = chats[0];
  if (first && RESONATOR && BOULDER_BUG) chats[0] = { ...first, ...stoneForTheBug(first.id, first.updatedAt) };
  const sixth = chats[5];
  if (sixth) chats[5] = { ...sixth, ...withoutModel() };
  return chats;
}

/** A dev chat started on a tab without a model, so it is about none. */
function withoutModel(): Omit<FakeChatSeed, "id" | "updatedAt"> {
  return {
    title: "Triangle budget for mobile",
    preview: "How many triangles should a character have on mobile?",
    models: [],
    items: [
      {
        kind: "user",
        id: "u-none",
        text: "How many triangles should a character have on mobile?",
        comments: [],
        delivery: "turn",
      },
      {
        kind: "agent",
        id: "a-none",
        text: "Between 3,000 and 10,000 for a main character, and under 2,000 for ones that appear in crowds. Open a model and I can tell you where its triangles go.",
      },
    ],
  };
}

/**
 * The newest dev chat: comments sent on the Stone Resonator, then a message on the Boulder Bug, so its first message's
 * comments are on a model other than the chat's.
 */
function stoneForTheBug(id: string, updatedAt: number): FakeChatSeed {
  const resonator = RESONATOR as ChatModel;
  const bug = BOULDER_BUG as ChatModel;
  return {
    id,
    title: "Stone texture for the bug",
    preview: "I like this stone. Can you reuse it on other models?",
    models: [bug, resonator],
    updatedAt,
    items: [
      { kind: "model", id: "m0-0", asset: resonator.asset, name: resonator.name },
      {
        kind: "user",
        id: "u0-0",
        text: "I like this stone. Can you reuse it on other models?",
        comments: ["c4", "c5"],
        round: 3,
        delivery: "turn",
        asset: resonator.asset,
      },
      {
        kind: "agent",
        id: "a0-0",
        text: "Yes. The stone is one material with a color map and a roughness map, so it moves to another model as it is. Open the model you want it on and tell me where.",
      },
      { kind: "model", id: "m0-1", asset: bug.asset, name: bug.name },
      {
        kind: "user",
        id: "u0-1",
        text: "Put it on the shell. Keep the legs dark.",
        comments: [],
        delivery: "turn",
        asset: bug.asset,
      },
      {
        kind: "agent",
        id: "a0-1",
        text: "The bug's **shell** now uses the stone, scaled down to fit its size. The legs keep their dark tint.\n\nOpen the comparison to see the change.",
      },
    ],
  };
}
