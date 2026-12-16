import { type FakeCodex, FakeRpcError, type TurnScript } from "@arcue/agents/testing";
import type { ChatItem, EventPayload } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import {
  type ChatTest,
  modelLine,
  newChatId,
  pump,
  restartChat,
  secondChatCore,
  setupChat,
  storedChat,
  userTexts,
} from "./chat-test-support";
import { fakeAsset, HERO, heroSpec, looseComment, openAsset, pinComment } from "./test-support";

const ROCK = "/work/props/Rock.fbx";
const PROPS = { "/work/props/.git/HEAD": "ref: refs/heads/main", [ROCK]: fakeAsset(heroSpec) };
const STRIKER = "/work/game/Assets/Art/Striker.fbx";
/** A model in the hero's repository, so a message about it can go into a turn on the hero. */
const NEAR_ROCK = "/work/game/Assets/Props/Rock.fbx";
const NEAR = { [NEAR_ROCK]: fakeAsset(heroSpec) };
const STRIKER_REVIEW = "/work/game/.arcue/reviews/Assets/Art/Striker.fbx";

/** What Arcue added to each message the agent got, in order, of every Codex the test started. */
function contexts(test: ChatTest): string[] {
  return test.fakes
    .flatMap((fake) => [...fake.keptCalls("turn/start"), ...fake.calls("turn/steer")])
    .map((call) => (call.params as { input: { text?: string }[] }).input[1]?.text ?? "");
}

function turnContexts(fake: FakeCodex): string[] {
  return fake
    .keptCalls("turn/start")
    .map((call) => (call.params as { input: { text?: string }[] }).input[1]?.text ?? "");
}

function lines(items: readonly ChatItem[]): string[] {
  return items.flatMap((item) => (item.kind === "model" ? [item.name] : []));
}

/** The ids of the model lines and messages, in order. */
function shownIds(items: readonly ChatItem[]): string[] {
  return items.flatMap((item) => (item.kind === "model" || item.kind === "user" ? [item.id] : []));
}

/** A setup whose turns wait for `finish`, and whose chats are named at once. */
async function held(more: Parameters<typeof setupChat>[0] = {}): Promise<{ test: ChatTest; finish(): void }> {
  const turns: TurnScript[] = [];
  const test = await setupChat({
    ...more,
    prepare: (fake) => {
      fake.onTurn = (turn) => {
        turns.push(turn);
      };
      more.prepare?.(fake);
    },
  });
  return {
    test,
    finish: () => {
      for (const turn of turns.splice(0)) turn.complete();
    },
  };
}

describe("a chat across models", () => {
  it("shows a model line before the first message, and before each message on another model than the one before", async () => {
    const test = await setupChat({ files: PROPS });
    const rock = await openAsset(test, ROCK);
    const sends: [string, string][] = [
      ["One", test.assetId],
      ["Two", test.assetId],
      ["Three", rock],
      ["Four", test.assetId],
    ];
    for (const [text, assetId] of sends) {
      await test.send(text, { assetId, itemId: `arcue:user:${text}` });
      await test.untilIdle();
    }
    const hero = await test.core.assetKey(test.assetId);
    const rockKey = await test.core.assetKey(rock);
    const state = await test.state();
    expect(state.items.filter((item) => item.kind === "model" || item.kind === "user")).toEqual([
      modelLine("arcue:user:One", hero),
      expect.objectContaining({ kind: "user", text: "One", asset: hero }),
      expect.objectContaining({ kind: "user", text: "Two", asset: hero }),
      modelLine("arcue:user:Three", rockKey, "Rock.fbx"),
      expect.objectContaining({ kind: "user", text: "Three", asset: rockKey }),
      modelLine("arcue:user:Four", hero),
      expect.objectContaining({ kind: "user", text: "Four", asset: hero }),
    ]);
    expect(state.model).toEqual({ asset: hero, name: "Hero.fbx", path: HERO });
    const models = test.changes.flatMap((change) =>
      change.type === "state" && change.model !== undefined ? [change.model?.name ?? null] : [],
    );
    expect(models).toEqual(["Hero.fbx", "Rock.fbx", "Hero.fbx"]);
    expect(storedChat(test.sql(), test.chatId)?.head).toMatchObject({ asset: hero, path: HERO, cwd: "/work/game" });

    const later = await restartChat(test);
    expect((await later.state()).model).toEqual({ asset: hero, name: "Hero.fbx", path: HERO });
    await later.send("Five", { itemId: "arcue:user:Five" });
    expect(lines((await later.untilIdle()).items)).toEqual(["Hero.fbx", "Rock.fbx", "Hero.fbx"]);
  });

  it("sends a message with no model on screen without comments or a model line, where the chat worked last", async () => {
    const test = await setupChat();
    await expect(test.send("  ", { assetId: null })).rejects.toThrow("Write a message or add comments to send.");
    await test.core.client.execute("comment.create", pinComment(test.assetId));
    await test.send("What can you do?", { assetId: null });
    let state = await test.untilIdle();
    expect(state.items[0]).toEqual(expect.objectContaining({ kind: "user", text: "What can you do?", comments: [] }));
    expect(state.items[0]).not.toHaveProperty("asset");
    expect(state.model).toBeNull();
    expect((await test.core.client.query("review.get", { assetId: test.assetId })).queue).toHaveLength(1);
    const fake = test.fake();
    expect(fake.keptCalls("thread/start")[0]?.params).toMatchObject({ cwd: "/app-data", sandbox: "read-only" });
    expect(fake.turns.at(-1)).toMatchObject({ cwd: "/app-data", sandbox: { type: "readOnly" } });
    expect(contexts(test)[0]).toBe(
      '<arcue-review>\nNo model is on the person\'s screen.\n\nOpen in other tabs: "Hero.fbx" ("/work/game/Assets/Art/Hero.fbx").\n</arcue-review>',
    );
    expect(state.items.some((item) => item.kind === "notice")).toBe(false);

    await test.send("Fix this", { itemId: "arcue:user:fix" });
    await test.untilIdle();
    await test.send("And now without", { assetId: null });
    state = await test.untilIdle();
    expect(lines(state.items)).toEqual(["Hero.fbx"]);
    expect(state.model).toMatchObject({ name: "Hero.fbx" });
    expect(fake.turns.map((turn) => turn.cwd)).toEqual(["/app-data", "/work/game", "/work/game"]);
    expect(fake.turns.at(-1)?.sandbox).toMatchObject({ type: "workspaceWrite" });
    expect(contexts(test)[2]).toBe("<arcue-review>\nNo model is on the person's screen.\n</arcue-review>");
    expect(fake.keptCalls("thread/start")).toHaveLength(1);
    expect(fake.calls("thread/resume")).toEqual([]);
  });

  it("sends a waiting message on a model that closed meanwhile with its text, its model line and that folder", async () => {
    const { test, finish } = await held({ files: PROPS });
    const rock = await openAsset(test, ROCK);
    await test.send("On the hero");
    await test.settle();
    await test.core.client.execute("comment.create", looseComment(rock));
    await expect(test.send("On the rock", { assetId: rock, when: "queue" })).resolves.toEqual({ delivered: "queue" });
    await test.window.client.execute("asset.close", { assetId: rock });
    await test.settle();
    finish();
    await test.settle();
    const state = await test.state();
    expect(lines(state.items)).toEqual(["Hero.fbx", "Rock.fbx"]);
    expect(state.items.at(-1)).toMatchObject({ kind: "user", text: "On the rock", comments: [] });
    expect(state.model).toMatchObject({ name: "Rock.fbx", path: ROCK });
    expect(test.fake().turns.map((turn) => turn.cwd)).toEqual(["/work/game", "/work/props"]);
    expect(contexts(test)[1]).toContain(`The person sent this about "Rock.fbx" ("${ROCK}"), which is closed now.`);
    finish();
    await test.untilIdle();
  });

  it("gives a steer on another model its own model line, and takes it back with the steer when Codex never took it", async () => {
    const { test, finish } = await held({ files: NEAR });
    const rock = await openAsset(test, NEAR_ROCK);
    await test.send("On the hero", { itemId: "arcue:user:hero" });
    await test.settle();
    await expect(test.send("Also the rock", { assetId: rock, itemId: "arcue:user:rock" })).resolves.toEqual({
      delivered: "steer",
    });
    const hero = await test.core.assetKey(test.assetId);
    const rockKey = await test.core.assetKey(rock);
    let state = await test.state();
    expect(state.items.filter((item) => item.kind === "model").map((item) => item.id)).toEqual([
      "arcue:user:hero:model",
      "arcue:user:rock:model",
    ]);
    expect(state.model).toMatchObject({ asset: rockKey, name: "Rock.fbx" });
    expect(contexts(test)[1]).toMatch(
      /^<arcue-review>\nThe person is looking at "Rock.fbx" \("\/work\/game\/Assets\/Props\/Rock.fbx"\)/,
    );
    expect(contexts(test)[1]).toContain('"Rock.fbx", as its file describes it:');
    test.clock.advance(2_000);
    await test.settle();
    expect(storedChat(test.sql(), test.chatId)?.head.working).toEqual([hero, rockKey]);

    test.fake().steerArrives = false;
    await expect(test.send("And the hero", { itemId: "arcue:user:again" })).resolves.toEqual({ delivered: "steer" });
    state = await test.state();
    expect(lines(state.items)).toEqual(["Hero.fbx", "Rock.fbx", "Hero.fbx"]);
    expect(state.model).toMatchObject({ asset: hero });
    const seen = test.changes.length;
    finish();
    await test.settle();
    const takenBack = test.changes
      .slice(seen)
      .find((change) => change.type === "reset" && !change.state.items.some((item) => item.id === "arcue:user:again"));
    expect(takenBack?.type === "reset" ? lines(takenBack.state.items) : null).toEqual(["Hero.fbx", "Rock.fbx"]);
    expect(takenBack?.type === "reset" ? takenBack.state.model : null).toMatchObject({ asset: rockKey });
    state = await test.state();
    expect(state.items.filter((item) => item.id === "arcue:user:again")).toHaveLength(1);
    expect(state.items.slice(-2)).toMatchObject([
      { kind: "model", id: "arcue:user:again:model", asset: hero },
      { kind: "user", text: "And the hero", delivery: "turn" },
    ]);
    finish();
    await test.untilIdle();
    expect(storedChat(test.sql(), test.chatId)?.head).not.toHaveProperty("working");
    expect(turnContexts(test.fake()).at(-1)).toContain(`The person is looking at "Hero.fbx" ("${HERO}")`);
    expect(turnContexts(test.fake()).at(-1)).not.toContain("as its file describes it");
  });

  it("sends a steer Codex never took again with its round and what Arcue adds to it, once and as it is then", async () => {
    const { test, finish } = await held({ files: NEAR });
    const rock = await openAsset(test, NEAR_ROCK);
    await test.send("On the hero", { itemId: "arcue:user:hero" });
    await test.settle();
    const { commentId } = await test.core.client.execute("comment.create", pinComment(rock));
    test.fake().steerArrives = false;
    await expect(test.send("Also the rock", { assetId: rock, itemId: "arcue:user:rock" })).resolves.toEqual({
      delivered: "steer",
    });
    const steered = contexts(test).at(-1) ?? "";
    expect(steered).toContain('"Rock.fbx", as its file describes it:');
    expect(steered).not.toContain("in wireframe");
    await test.window.client.execute("view.reportState", {
      assetId: rock,
      state: {
        camera: { position: [3, 0, 0], target: [0, 0, 0], up: [0, 1, 0], fov: 40 },
        clip: null,
        frame: 0,
        range: null,
        display: { mode: "wireframe", skeleton: false },
        parts: { hidden: [], shown: [], isolated: null, lod: 0 },
        outlineOpen: false,
      },
    });
    finish();
    await test.settle();
    const again = turnContexts(test.fake()).at(-1) ?? "";
    const times = (part: string) => again.split(part).length - 1;
    expect(times("The person is looking at")).toBe(1);
    expect(again).toContain("in wireframe");
    expect(times('"Rock.fbx", as its file describes it:')).toBe(1);
    expect(times("<arcue-review>")).toBe(1);
    expect(times(commentId)).toBe(1);
    finish();
    const state = await test.untilIdle();
    expect(state.items.find((item) => item.id === "arcue:user:rock")).toMatchObject({
      comments: [commentId],
      round: 1,
    });
  });

  it("waits with a message about a model in another folder until the running turn ends, then starts a turn there", async () => {
    const { test, finish } = await held({ files: PROPS });
    const rock = await openAsset(test, ROCK);
    await test.send("On the hero", { itemId: "arcue:user:hero" });
    await test.settle();
    const { commentId } = await test.core.client.execute("comment.create", pinComment(rock));
    await expect(test.send("Now the rock", { assetId: rock, itemId: "arcue:user:rock" })).resolves.toEqual({
      delivered: "queue",
    });
    const rockKey = await test.core.assetKey(rock);
    let state = await test.state();
    expect(test.fake().calls("turn/steer")).toHaveLength(0);
    expect(state.queue).toMatchObject([{ text: "Now the rock", asset: rockKey }]);
    expect(lines(state.items)).toEqual(["Hero.fbx"]);
    finish();
    await test.settle();
    finish();
    state = await test.untilIdle();
    expect(test.fake().turns.map((turn) => turn.cwd)).toEqual(["/work/game", "/work/props"]);
    expect(lines(state.items)).toEqual(["Hero.fbx", "Rock.fbx"]);
    expect(state.items.find((item) => item.kind === "user" && item.text === "Now the rock")).toMatchObject({
      delivery: "turn",
      comments: [commentId],
      asset: rockKey,
    });
  });

  it("gives a message after a failed one on another model a line of its own model, which stays when that one goes", async () => {
    const test = await setupChat({ files: PROPS });
    const rock = await openAsset(test, ROCK);
    const hero = await test.core.assetKey(test.assetId);
    await test.send("One", { itemId: "arcue:user:one" });
    await test.untilIdle();
    test.fake().refuseTurn = () => new FakeRpcError(-32603, "Codex had a problem.");
    await test.send("On the rock", { assetId: rock, itemId: "arcue:user:rock" });
    let state = await test.untilIdle();
    expect(lines(state.items)).toEqual(["Hero.fbx", "Rock.fbx"]);
    expect(state.model).toMatchObject({ asset: hero });
    test.fake().refuseTurn = () => null;
    await test.send("Two", { itemId: "arcue:user:two" });
    state = await test.untilIdle();
    expect(shownIds(state.items)).toEqual([
      "arcue:user:one:model",
      "arcue:user:one",
      "arcue:user:rock:model",
      "arcue:user:rock",
      "arcue:user:two:model",
      "arcue:user:two",
    ]);
    expect(state.items.find((item) => item.id === "arcue:user:two:model")).toEqual(modelLine("arcue:user:two", hero));
    expect(state.model).toMatchObject({ asset: hero });

    await test.window.client.execute("chat.unqueue", { chatId: test.chatId, id: "arcue:user:rock" });
    state = await test.state();
    expect(shownIds(state.items)).toEqual([
      "arcue:user:one:model",
      "arcue:user:one",
      "arcue:user:two:model",
      "arcue:user:two",
    ]);
    expect(state.model).toMatchObject({ asset: hero });
    await test.send("Three", { itemId: "arcue:user:three" });
    await test.send("On the rock again", { assetId: rock, itemId: "arcue:user:rock2" });
    state = await test.untilIdle();
    expect(lines(state.items)).toEqual(["Hero.fbx", "Hero.fbx", "Rock.fbx"]);
    expect(state.model).toMatchObject({ name: "Rock.fbx" });
  });

  it("moves a failed message to the end with its line when it is sent again, after a message with a line of its own", async () => {
    const test = await setupChat({ files: PROPS });
    const rock = await openAsset(test, ROCK);
    await test.send("One", { itemId: "arcue:user:one" });
    await test.untilIdle();
    test.fake().refuseTurn = () => new FakeRpcError(-32603, "Codex had a problem.");
    await test.send("On the rock", { assetId: rock, itemId: "arcue:user:rock" });
    await test.untilIdle();
    test.fake().refuseTurn = () => null;
    await test.send("Two", { itemId: "arcue:user:two" });
    await test.untilIdle();
    await test.window.client.execute("chat.resume", { chatId: test.chatId, itemId: "arcue:user:rock" });
    const state = await test.untilIdle();
    expect(shownIds(state.items)).toEqual([
      "arcue:user:one:model",
      "arcue:user:one",
      "arcue:user:two:model",
      "arcue:user:two",
      "arcue:user:rock:model",
      "arcue:user:rock",
    ]);
    expect(state.model).toMatchObject({ name: "Rock.fbx" });
  });

  it("gives a message on a failed message's model a line of its own, which it keeps as the chat opens again and that one moves", async () => {
    const test = await setupChat({ files: PROPS });
    const rock = await openAsset(test, ROCK);
    const rockKey = await test.core.assetKey(rock);
    await test.send("One", { itemId: "arcue:user:one" });
    await test.untilIdle();
    test.fake().refuseTurn = () => new FakeRpcError(-32603, "Codex had a problem.");
    await test.send("On the rock", { assetId: rock, itemId: "arcue:user:rock" });
    await test.untilIdle();
    test.fake().refuseTurn = () => null;
    await test.send("Rock two", { assetId: rock, itemId: "arcue:user:rock2" });
    let state = await test.untilIdle();
    expect(shownIds(state.items)).toEqual([
      "arcue:user:one:model",
      "arcue:user:one",
      "arcue:user:rock:model",
      "arcue:user:rock",
      "arcue:user:rock2:model",
      "arcue:user:rock2",
    ]);
    expect(state.items.find((item) => item.id === "arcue:user:rock2:model")).toEqual(
      modelLine("arcue:user:rock2", rockKey, "Rock.fbx"),
    );
    await test.send("Rock three", { assetId: rock, itemId: "arcue:user:rock3" });
    state = await test.untilIdle();
    expect(state.items.some((item) => item.id === "arcue:user:rock3:model")).toBe(false);

    const later = await restartChat(test);
    state = await later.state();
    expect(shownIds(state.items)).toEqual([
      "arcue:user:one:model",
      "arcue:user:one",
      "arcue:user:rock2:model",
      "arcue:user:rock2",
      "arcue:user:rock3",
      "arcue:user:rock:model",
      "arcue:user:rock",
    ]);
    await later.window.client.execute("chat.resume", { chatId: test.chatId, itemId: "arcue:user:rock" });
    state = await later.untilIdle();
    expect(shownIds(state.items)).toEqual([
      "arcue:user:one:model",
      "arcue:user:one",
      "arcue:user:rock2:model",
      "arcue:user:rock2",
      "arcue:user:rock3",
      "arcue:user:rock",
    ]);
    expect(state.model).toMatchObject({ asset: rockKey });
  });

  it("names the model each waiting message is about, in the chat's queue and as it is taken out", async () => {
    const { test, finish } = await held({ files: PROPS });
    const rock = await openAsset(test, ROCK);
    await test.send("Start");
    await test.settle();
    await test.send("On the rock", { assetId: rock, when: "queue" });
    await test.send("With no model", { assetId: null, when: "queue" });
    await test.send("On the hero", { when: "queue" });
    const rockKey = await test.core.assetKey(rock);
    const hero = await test.core.assetKey(test.assetId);
    const { queue } = await test.state();
    expect(queue.map(({ text, asset }) => ({ text, asset }))).toEqual([
      { text: "On the rock", asset: rockKey },
      { text: "With no model", asset: undefined },
      { text: "On the hero", asset: hero },
    ]);
    const taken = await test.window.client.execute("chat.unqueue", { chatId: test.chatId, id: queue[0]?.id ?? "" });
    expect(taken.queued).toEqual({ id: queue[0]?.id, text: "On the rock", asset: rockKey });
    finish();
    await test.settle();
    finish();
    await test.settle();
    finish();
    await test.untilIdle();
  });

  it("follows a model renamed between messages, in the chat and the list, without a new model line", async () => {
    const test = await setupChat();
    const moved: EventPayload<"chat.model">[] = [];
    test.window.client.subscribe("chat.model", (event) => moved.push(event));
    await test.send("One");
    await test.untilIdle();
    const key = await test.core.assetKey(test.assetId);
    await test.platform.rename(HERO, STRIKER);
    for (let round = 0; round < 40 && !(await test.platform.exists(STRIKER_REVIEW)); round++) {
      await pump(test, 300, 1);
    }
    await test.settle();
    const striker = { asset: key, name: "Striker.fbx", path: STRIKER };
    expect(moved).toEqual([{ model: striker }]);
    expect((await test.state()).model).toEqual(striker);
    expect(test.changes).toContainEqual(expect.objectContaining({ type: "state", model: striker }));
    expect((await test.window.client.query("chat.list", {})).chats[0]?.models).toEqual([striker]);
    await test.send("Two");
    const state = await test.untilIdle();
    expect(lines(state.items)).toEqual(["Hero.fbx"]);
    expect(turnContexts(test.fake()).at(-1)).toContain(`The person is looking at "Striker.fbx" ("${STRIKER}")`);
    expect(storedChat(test.sql(), test.chatId)?.head).toMatchObject({ asset: key, path: STRIKER });
  });

  it("shows a model another core renamed where it is now, in that core's chats and list", async () => {
    const test = await setupChat();
    await test.send("One");
    await test.untilIdle();
    const second = await secondChatCore(test);
    const moved: EventPayload<"chat.model">[] = [];
    second.window.client.subscribe("chat.model", (event) => moved.push(event));
    expect((await second.state()).model).toMatchObject({ name: "Hero.fbx" });
    await second.window.client.query("chat.list", {});
    await second.window.client.execute("asset.close", { assetId: second.assetId });
    await test.settle();
    await test.platform.rename(HERO, STRIKER);
    for (let round = 0; round < 40 && !(await test.platform.exists(STRIKER_REVIEW)); round++) {
      await pump(test, 300, 1);
    }
    await pump(test, 500, 6);
    await test.settle();
    const key = await test.core.assetKey(test.assetId);
    const striker = { asset: key, name: "Striker.fbx", path: STRIKER };
    expect(moved).toEqual([{ model: striker }]);
    expect((await second.state()).model).toEqual(striker);
  });
});

describe("what the agent hears of models", () => {
  it("tells the agent a model's facts once a conversation, again after Codex summarized it, and the other open models when they change", async () => {
    let compact = false;
    const test = await setupChat({
      files: PROPS,
      prepare: (fake) => {
        fake.onTurn = (turn) => {
          if (compact) {
            turn.item({ type: "contextCompaction", id: "compact-1" }, "started");
            turn.item({ type: "contextCompaction", id: "compact-1" }, "completed");
          }
          turn.complete();
        };
      },
    });
    const send = async (text: string) => {
      await test.send(text);
      await test.untilIdle();
    };
    await send("One");
    const rock = await openAsset(test, ROCK);
    await send("Two");
    await test.window.client.execute("asset.close", { assetId: rock });
    await test.settle();
    compact = true;
    await send("Three");
    compact = false;
    await send("Four");
    const later = await restartChat(test);
    await later.send("Five");
    await later.untilIdle();
    const all = contexts(test);
    expect(all.map((context) => context.includes('"Hero.fbx", as its file describes it:'))).toEqual([
      true,
      false,
      false,
      true,
      false,
    ]);
    expect(
      all.map((context) => /Open in other tabs: .*|No model is open in another tab\./.exec(context)?.[0] ?? null),
    ).toEqual([null, `Open in other tabs: "Rock.fbx" ("${ROCK}").`, "No model is open in another tab.", null, null]);
    const stored = storedChat(test.sql(), test.chatId)?.head;
    expect(stored).toMatchObject({ compactions: 1, open: { conversation: "thread-1#1", models: HERO } });
    const key = await later.core.assetKey(later.assetId);
    const briefed = test
      .sql()
      .get("SELECT briefed_version FROM chat_model WHERE chat_id = ? AND asset_id = ?", [test.chatId, key]);
    expect(JSON.parse(String(briefed?.briefed_version))).toMatchObject({
      conversation: "thread-1#1",
      version: (await later.core.client.query("asset.list", {})).assets[0]?.version,
      facts: { meshes: { count: 1, names: ["Body"] }, rig: null },
    });
  });

  it("tells the agent what changed of the comments it heard of, without counting the ones a message carries", async () => {
    const test = await setupChat();
    await test.core.client.execute("comment.create", pinComment(test.assetId));
    await test.send("Fix it");
    await test.untilIdle();
    await test.send("How is it going?");
    await test.untilIdle();
    await test.window.client.execute("comment.resolve", {
      assetId: test.assetId,
      commentId: (await test.core.client.query("review.get", { assetId: test.assetId })).comments[0]?.id ?? "",
    });
    await test.send("And now?");
    await test.untilIdle();
    const all = contexts(test);
    expect(all[0]).not.toContain("sent before");
    expect(all[1]).not.toContain("Comments sent before");
    expect(all[2]).toContain(
      'What changed for "Hero.fbx" since you last heard of it:\nComments sent before and not resolved: 0 (was 1).',
    );
  });
});

describe("two chats on one model", () => {
  it("tells the second chat's agent and the person once a turn, and the first chat nothing", async () => {
    const { test, finish } = await held();
    const second = newChatId();
    await test.send("First chat");
    await test.settle();
    await test.send("Second chat", { chatId: second });
    await test.settle();
    await test.send("Second chat again", { chatId: second });
    await test.settle();
    const notices = (items: readonly ChatItem[]) =>
      items.flatMap((item) => (item.kind === "notice" ? [`${item.tone}: ${item.text}`] : []));
    expect(notices((await test.state(second)).items)).toEqual(["warning: Another chat is also working on Hero.fbx."]);
    expect((await test.state(second)).items.map((item) => item.kind)).toEqual(["model", "user", "notice", "user"]);
    expect(notices((await test.state()).items)).toEqual([]);
    const all = contexts(test);
    const shared = 'Another chat is also working on "Hero.fbx" now, so its files may change while you work.';
    expect(all.map((context) => context.includes(shared))).toEqual([false, true, false]);
    finish();
    await test.untilIdle();
    await test.untilIdle(second);
    await test.send("Second chat alone", { chatId: second });
    await test.settle();
    expect(turnContexts(test.fake()).at(-1)).not.toContain(shared);
    expect(notices((await test.state(second)).items)).toHaveLength(1);
    finish();
  });

  it("tells the agent and the person again in a turn that a message sent as the last turn ended starts", async () => {
    const turns: TurnScript[] = [];
    const test = await setupChat({
      prepare: (fake) => {
        fake.onTurn = (turn) => {
          turns.push(turn);
        };
      },
    });
    const second = newChatId();
    await test.send("First chat");
    await test.settle();
    await test.send("Second chat", { chatId: second });
    await test.settle();
    await test.core.client.execute("comment.create", looseComment(test.assetId));
    test.platform.beforeWrite = (path) => {
      if (!path.endsWith("review.json")) return;
      test.platform.beforeWrite = null;
      turns[1]?.complete();
      return pump(test);
    };
    await expect(test.send("Second chat again", { chatId: second })).resolves.toEqual({ delivered: "turn" });
    await test.settle();
    const shared = 'Another chat is also working on "Hero.fbx" now, so its files may change while you work.';
    expect(turnContexts(test.fake()).map((context) => context.includes(shared))).toEqual([false, true, true]);
    expect((await test.state(second)).items.map((item) => item.kind)).toEqual([
      "model",
      "user",
      "notice",
      "turn",
      "user",
      "notice",
    ]);
    for (const turn of turns.splice(0)) turn.complete();
    await test.untilIdle();
    await test.untilIdle(second);
  });

  it("tells a chat in one core that a chat another core runs works on its model", async () => {
    const { test, finish } = await held();
    const other = newChatId();
    const second = await secondChatCore(test);
    await second.send("In the other Arcue", { chatId: other });
    await test.settle();
    expect(storedChat(test.sql(), other)?.head.working).toEqual([await test.core.assetKey(test.assetId)]);
    await test.send("Here");
    await test.settle();
    expect((await test.state()).items.filter((item) => item.kind === "notice")).toMatchObject([
      { tone: "warning", text: "Another chat is also working on Hero.fbx." },
    ]);
    expect((await second.state(other)).items.some((item) => item.kind === "notice")).toBe(false);
    finish();
    await test.untilIdle();
    await second.untilIdle(other);
  });
});

describe("chats from an earlier build", () => {
  it("goes on with a chat that has no model lines, and shows one with its first message after", async () => {
    const test = await setupChat();
    await test.send("One");
    await test.untilIdle();
    await test.core.shutdown();
    test.cores.splice(0, 1);
    const db = test.sql();
    const blocks = db
      .all("SELECT seq, items FROM chat_block WHERE chat_id = ?", [test.chatId])
      .map((row) => ({ seq: Number(row.seq), items: JSON.parse(String(row.items)) as ChatItem[] }));
    for (const block of blocks) {
      const items = block.items
        .filter((item) => item.kind !== "model")
        .map((item) => {
          if (item.kind !== "user") return item;
          const { asset: _asset, ...rest } = item;
          return rest;
        });
      db.run("UPDATE chat_block SET items = ? WHERE chat_id = ? AND seq = ?", [
        JSON.stringify(items),
        test.chatId,
        block.seq,
      ]);
    }
    const key = String(db.get("SELECT asset_id FROM chat_model WHERE chat_id = ?", [test.chatId])?.asset_id);
    db.run("UPDATE chat SET head = ? WHERE id = ?", [
      JSON.stringify({ format: 2, queue: [], items: [], asset: key, cwd: "/work/game" }),
      test.chatId,
    ]);
    db.run("UPDATE chat_model SET briefed_version = NULL");
    const later = await secondChatCore(test);
    const before = await later.state();
    expect(before.items.map((item) => item.kind)).toEqual(["user", "agent", "turn"]);
    expect(before.model).toBeNull();
    await later.send("Two", { itemId: "arcue:user:two" });
    const after = await later.untilIdle();
    expect(after.items.map((item) => item.kind)).toEqual(["user", "agent", "turn", "model", "user", "agent", "turn"]);
    expect(after.model).toMatchObject({ asset: key, name: "Hero.fbx" });
    expect(userTexts(after.items)).toEqual(["One", "Two"]);
  });

  it("sends in a long chat with many models open without reading the chat's earlier messages", async () => {
    const files: Record<string, string> = {};
    for (let index = 0; index < 12; index++) files[`/work/game/Assets/Art/M${index}.fbx`] = fakeAsset(heroSpec);
    const test = await setupChat({ files });
    await test.send("First");
    await test.untilIdle();
    const db = test.sql();
    let seq = Number(db.get("SELECT MAX(seq) AS seq FROM chat_block WHERE chat_id = ?", [test.chatId])?.seq) + 1;
    for (let turn = 0; turn < 300; turn++) {
      const items: ChatItem[] = [
        { kind: "user", id: `u${turn}`, text: `Message ${turn}`, comments: [], delivery: "turn" },
        { kind: "agent", id: `a${turn}`, text: `Reply ${turn}` },
      ];
      db.run("INSERT INTO chat_block (chat_id, seq, at, items) VALUES (?, ?, ?, ?)", [
        test.chatId,
        seq++,
        1,
        JSON.stringify(items),
      ]);
    }
    const later = await restartChat(test);
    for (const path of Object.keys(files)) await later.window.client.execute("asset.open", { path });
    await later.state();
    await test.settle();
    const statements: string[] = [];
    test.platform.failSql = (sql) => {
      statements.push(sql);
      return false;
    };
    await later.send("Taller", { itemId: "arcue:user:taller" });
    await later.untilIdle();
    test.platform.failSql = null;
    expect(statements.filter((sql) => /FROM chat_block/.test(sql))).toEqual([]);
    expect(contexts(test).at(-1)).toContain("Open in other tabs:");
  });
});
