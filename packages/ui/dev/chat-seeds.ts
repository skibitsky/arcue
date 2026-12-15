import type { ChatItem, ChatModel } from "@arcue/protocol";
import type { FakeChatSeed } from "./fake-core";
import { STONE_RESONATOR_PATH } from "./sample-data";

const MODELS: ChatModel[] = [
  { asset: "asset_01m4gp93004tff59tdwh9edd10", name: "StoneResonator.fbx", path: STONE_RESONATOR_PATH },
  {
    asset: "asset_01m4gp93004tff59tdwh9edd11",
    name: "BoulderBug.fbx",
    path: "/work/iza/Assets/Art/Characters/BoulderBug/Models/BoulderBug.fbx",
  },
  {
    asset: "asset_01m4gp93004tff59tdwh9edd12",
    name: "StoneStriker.fbx",
    path: "/work/iza/Assets/Art/Characters/StoneStriker/Models/StoneStriker.fbx",
  },
  {
    asset: "asset_01m4gp93004tff59tdwh9edd13",
    name: "rock-lods.fbx",
    path: "/work/iza/Assets/Art/Props/Rocks/rock-lods.fbx",
  },
  { asset: "asset_01m4gp93004tff59tdwh9edd14", name: "crate.fbx", path: "/work/iza/Assets/Art/Props/Crate/crate.fbx" },
  {
    asset: "asset_01m4gp93004tff59tdwh9edd15",
    name: "beetle.fbx",
    path: "/work/iza/Assets/Art/Characters/Beetle/beetle.fbx",
  },
  {
    asset: "asset_01m4gp93004tff59tdwh9edd16",
    name: "Moss_Golem_Final_v3_backup.fbx",
    path: "/work/iza/Assets/Art/Characters/MossGolem/Moss_Golem_Final_v3_backup.fbx",
  },
];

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
    const items: ChatItem[] = [
      { kind: "user", id: `u${n}`, text: first, comments: [], delivery: "turn" },
      { kind: "agent", id: `a${n}`, text: pick(REPLIES, random) },
    ];
    chats.push({
      id: chatId(count - n),
      title,
      preview: first,
      models,
      updatedAt: at,
      ...(n === 1 ? { status: "waiting" as const } : n === 2 ? { status: "working" as const } : {}),
      ...(n === 3 ? { unread: true } : {}),
      items: n === 2 ? items.slice(0, 1) : items,
    });
    at -= Math.floor((n < 12 ? 40 : 600) * 60_000 * (0.2 + random()));
  }
  return chats;
}
