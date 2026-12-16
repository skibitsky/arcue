import type { TurnScript } from "@arcue/agents/testing";
import type { ChatItem, ChatSummary } from "@arcue/protocol";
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
import { ArcueDatabase, MIGRATIONS } from "./database";
import { openTestDatabase } from "./test-database";
import {
  fakeAsset,
  HERO,
  HERO_REVIEW,
  heroSpec,
  looseComment,
  openAsset,
  pinComment,
  startSecondCore,
} from "./test-support";
import { TURN_GRACE_MS } from "./version-history";

function list(test: Pick<ChatTest, "window">, options: { before?: string; search?: string } = {}) {
  return test.window.client.query("chat.list", options);
}

function listedOf(test: ChatTest, chatId = test.chatId): ChatSummary[] {
  return test.listed.filter((chat) => chat.id === chatId);
}

describe("chats by id", () => {
  it("starts a chat with its first message, and writes nothing before", async () => {
    const test = await setupChat();
    expect(await test.state()).toMatchObject({ items: [], status: "idle", title: null, queue: [] });
    await test.settle();
    expect(storedChat(test.sql(), test.chatId)).toBeNull();
    expect(await list(test)).toEqual({ chats: [], next: null });

    await test.send("Make the horns shorter");
    await test.untilIdle();
    const { chats } = await list(test);
    expect(chats).toEqual([
      {
        id: test.chatId,
        title: "Hello there",
        preview: "Make the horns shorter",
        provider: "codex",
        status: "idle",
        unread: true,
        models: [{ asset: await test.core.assetKey(test.assetId), name: "Hero.fbx", path: HERO }],
        updatedAt: expect.any(Number),
      },
    ]);
    expect(test.listed.at(-1)).toEqual(chats[0]);
  });

  it("answers an id no chat has with an empty chat, and changes nothing for it", async () => {
    const test = await setupChat();
    const unknown = newChatId();
    expect(await test.state(unknown)).toMatchObject({ items: [], title: null, earlier: null, frozen: null });
    await expect(test.window.client.query("chat.earlier", { chatId: unknown, before: "b5" })).resolves.toEqual({
      items: [],
      earlier: null,
    });
    await expect(test.window.client.execute("chat.rename", { chatId: unknown, title: "Name" })).rejects.toMatchObject({
      code: "not-found",
    });
    for (const command of ["chat.delete", "chat.restore", "chat.seen", "chat.stop", "chat.resume"] as const) {
      await test.window.client.execute(command, { chatId: unknown });
    }
    await test.settle();
    expect(storedChat(test.sql(), unknown)).toBeNull();
    expect({ listed: test.listed, removed: test.removed }).toEqual({ listed: [], removed: [] });
  });

  it("keeps the person's name for a chat over the one the agent suggests later", async () => {
    let name: () => void = () => undefined;
    const test = await setupChat({
      prepare: (fake) => {
        fake.onEphemeralTurn = (turn) => {
          name = () => {
            turn.item({ type: "agentMessage", id: `${turn.turnId}-name`, text: "Agent's name" });
            turn.complete();
          };
        };
      },
    });
    await test.send("One");
    await test.untilIdle();
    await test.window.client.execute("chat.rename", { chatId: test.chatId, title: "Horns" });
    expect(listedOf(test).at(-1)).toMatchObject({ title: "Horns" });
    expect(test.changes).toContainEqual({ type: "title", title: "Horns" });
    name();
    await test.settle();
    expect((await test.state()).title).toBe("Horns");
    expect((await list(test)).chats[0]?.title).toBe("Horns");
    const later = await restartChat(test);
    expect((await later.state()).title).toBe("Horns");
  });

  it("deletes a chat, stopping its turn, or changes nothing when it can't, and brings it back as it was", async () => {
    const test = await setupChat({ prepare: (fake) => (fake.onTurn = () => undefined) });
    await test.send("Start");
    await test.settle();
    expect((await test.state()).status).toBe("working");
    test.platform.failSql = (sql) => sql.includes("SET deleted_at");
    await expect(test.window.client.execute("chat.delete", { chatId: test.chatId })).rejects.toThrow();
    test.platform.failSql = null;
    await test.settle();
    expect({ status: (await test.state()).status, removed: test.removed }).toEqual({ status: "working", removed: [] });
    expect(test.fake().calls("turn/interrupt")).toHaveLength(0);
    await test.window.client.execute("chat.delete", { chatId: test.chatId });
    await test.settle();
    expect(test.removed).toEqual([test.chatId]);
    expect(test.fake().calls("turn/interrupt")).toHaveLength(1);
    expect(await list(test)).toEqual({ chats: [], next: null });
    await expect(test.send("More")).rejects.toThrow("This chat was deleted.");
    await test.window.client.execute("chat.delete", { chatId: test.chatId });
    expect(test.removed).toEqual([test.chatId]);

    await test.window.client.execute("chat.restore", { chatId: test.chatId });
    expect(listedOf(test).at(-1)).toMatchObject({ id: test.chatId, status: "idle" });
    expect((await list(test)).chats.map((chat) => chat.id)).toEqual([test.chatId]);
    const state = await test.state();
    expect(userTexts(state.items)).toEqual(["Start"]);
    test.fake().onTurn = (turn) => turn.complete();
    await test.send("Again");
    expect(userTexts((await test.untilIdle()).items)).toEqual(["Start", "Again"]);
    expect(test.fake().calls("thread/resume").at(-1)?.params).toMatchObject({ threadId: "thread-1" });
  });

  it("shows a deleted chat as deleted, taking no messages, also after a restart, until it comes back", async () => {
    const deleted = "This chat was deleted.";
    const test = await setupChat();
    await test.send("One");
    await test.untilIdle();
    await test.window.client.execute("chat.delete", { chatId: test.chatId });
    await test.settle();
    expect(await test.state()).toMatchObject({ frozen: deleted });
    const later = await restartChat(test);
    const resets: (string | null)[] = [];
    later.window.client.subscribe("chat.changed", ({ chatId, changes }) => {
      for (const change of changes)
        if (chatId === test.chatId && change.type === "reset") resets.push(change.state.frozen);
    });
    const state = await later.state();
    expect(userTexts(state.items)).toEqual(["One"]);
    expect(state).toMatchObject({ frozen: deleted, status: "idle" });
    expect(state.items.at(-1)).toMatchObject({ kind: "notice", text: deleted });
    await expect(later.send("Two")).rejects.toMatchObject({ code: "conflict", message: deleted });
    await later.window.client.execute("chat.restore", { chatId: test.chatId });
    expect(resets).toEqual([null]);
    expect((await later.state()).frozen).toBeNull();
    await later.send("Two");
    expect(userTexts((await later.untilIdle()).items)).toEqual(["One", "Two"]);
  });

  it("opens a chat it shows as deleted again once another core brings it back", async () => {
    const test = await setupChat();
    await test.send("One");
    await test.untilIdle();
    await test.window.client.execute("chat.delete", { chatId: test.chatId });
    const second = await secondChatCore(test);
    expect((await second.state()).frozen).toBe("This chat was deleted.");
    await test.window.client.execute("chat.restore", { chatId: test.chatId });
    await pump(test, 1_000, 3);
    await test.settle();
    expect((await second.state()).frozen).toBeNull();
    await second.send("Two");
    expect(userTexts((await second.untilIdle()).items)).toEqual(["One", "Two"]);
  });

  it("marks a chat unread when the agent finishes, stops, fails or asks, until a window shows it", async () => {
    let script: TurnScript | null = null;
    const test = await setupChat({
      prepare: (fake) => {
        fake.onTurn = (turn) => {
          script = turn;
        };
      },
    });
    const shown = async () => (await list(test)).chats[0];
    await test.send("One");
    await test.settle();
    expect(await shown()).toMatchObject({ status: "working", unread: false });
    (script as TurnScript | null)?.complete();
    await test.untilIdle();
    expect(await shown()).toMatchObject({ status: "idle", unread: true });
    const before = listedOf(test).length;
    await test.window.client.execute("chat.seen", { chatId: test.chatId });
    expect(await shown()).toMatchObject({ unread: false });
    expect(listedOf(test).length).toBe(before + 1);
    await test.window.client.execute("chat.seen", { chatId: test.chatId });
    expect(listedOf(test).length).toBe(before + 1);

    await test.send("Two");
    await test.settle();
    void (script as TurnScript | null)?.request("item/fileChange/requestApproval", { itemId: "f", reason: "Write" });
    await test.settle();
    expect(await shown()).toMatchObject({ status: "waiting", unread: true });
    await test.window.client.execute("chat.seen", { chatId: test.chatId });
    await test.window.client.execute("chat.stop", { chatId: test.chatId });
    await test.untilIdle();
    expect(await shown()).toMatchObject({ status: "idle", unread: true });
  });

  it("tells windows how the list shows a chat when that changes, never for each word of a reply", async () => {
    let script: TurnScript | null = null;
    const test = await setupChat({
      prepare: (fake) => {
        fake.onEphemeralTurn = () => undefined;
        fake.onTurn = (turn) => {
          script = turn;
          turn.item({ type: "agentMessage", id: `${turn.turnId}-reply`, text: "" }, "started");
        };
      },
    });
    await test.send("One");
    await test.settle();
    const turn = script as TurnScript | null;
    const started = listedOf(test).length;
    expect(listedOf(test).at(-1)).toMatchObject({ status: "working" });
    for (let word = 0; word < 50; word++) {
      turn?.delta(`${turn.turnId}-reply`, `word${word} `);
      test.clock.advance(100);
      await test.settle();
    }
    expect(listedOf(test)).toHaveLength(started);
    turn?.complete();
    await test.untilIdle();
    expect(listedOf(test)).toHaveLength(started + 1);
    expect(listedOf(test).at(-1)).toMatchObject({ status: "idle", unread: true });
  });

  it("tells each core's windows of a turn a few times, each time with something the row shows changed", async () => {
    const test = await setupChat();
    const second = await secondChatCore(test);
    const other: ChatSummary[] = [];
    second.window.client.subscribe("chat.listed", ({ chat }) => other.push(chat));
    await list(second);
    const row = (chat: ChatSummary) => [chat.status, chat.unread, chat.title];
    const turn = async (text: string) => {
      await test.send(text);
      await test.untilIdle();
      await pump(test, 1_000, 3);
      await test.window.client.execute("chat.seen", { chatId: test.chatId });
      await pump(test, 1_000, 3);
      await test.settle();
    };
    await turn("One");
    expect(listedOf(test).map(row)).toEqual([
      ["working", false, null],
      ["idle", true, null],
      ["idle", true, "Hello there"],
      ["idle", false, "Hello there"],
    ]);
    expect(other.map(row)).toEqual([
      ["idle", true, "Hello there"],
      ["idle", false, "Hello there"],
    ]);
    await turn("Two");
    expect(listedOf(test).slice(4).map(row)).toEqual([
      ["working", false, "Hello there"],
      ["idle", true, "Hello there"],
      ["idle", false, "Hello there"],
    ]);
    expect(other.slice(2).length).toBeLessThanOrEqual(3);
  });

  it("lists chats from every model, and keeps the chat a window shows when its model changes", async () => {
    const test = await setupChat({ files: { "/work/game/Assets/Art/Rock.fbx": fakeAsset(heroSpec) } });
    await test.send("On the hero");
    await test.untilIdle();
    const { assetId: rock } = await test.window.client.execute("asset.open", {
      path: "/work/game/Assets/Art/Rock.fbx",
    });
    await test.settle();
    await test.send("On the rock", { assetId: rock });
    await test.untilIdle();
    const { chats } = await list(test);
    expect(chats[0]?.models.map((model) => model.name)).toEqual(["Rock.fbx", "Hero.fbx"]);
    expect((await list(test, { search: "rock" })).chats.map((chat) => chat.id)).toEqual([test.chatId]);
    expect(test.fake().keptCalls("thread/start")).toHaveLength(1);
  });

  it("tells the agent about each model with the first message on it, and what changed in a new version", async () => {
    const rockSpec = { ...heroSpec, meshes: [{ name: "Rock", grid: 2 }] };
    const test = await setupChat({ files: { "/work/game/Assets/Art/Rock.fbx": fakeAsset(rockSpec) } });
    const { assetId: rock } = await test.window.client.execute("asset.open", {
      path: "/work/game/Assets/Art/Rock.fbx",
    });
    await test.settle();
    for (const [text, assetId] of [
      ["On the hero", test.assetId],
      ["On the rock", rock],
      ["On the hero again", test.assetId],
    ] as const) {
      await test.send(text, { assetId });
      await test.untilIdle();
    }
    test.clock.advance(TURN_GRACE_MS);
    await test.platform.writeFile(
      HERO,
      fakeAsset({ ...heroSpec, meshes: [...heroSpec.meshes, { name: "Horn", grid: 2 }] }),
    );
    await test.window.client.execute("asset.reload", { assetId: test.assetId });
    await test.settle();
    await test.send("After the export");
    await test.untilIdle();
    const contexts = test
      .fake()
      .keptCalls("turn/start")
      .map((call) => (call.params as { input: { text?: string }[] }).input[1]?.text ?? "");
    const described = contexts.map((context) =>
      /"(\w+\.fbx)", as its file describes it:\nThe model has (\d) mesh/.exec(context)?.slice(1),
    );
    expect(described).toEqual([["Hero.fbx", "1"], ["Rock.fbx", "1"], undefined, undefined]);
    expect(contexts[3]).toMatch(
      /\n"Hero.fbx" changed since version [0-9a-f]{7}, which you last heard of:\nMeshes: 2 \(was 1\); added "Horn"\.\nTriangles: 10 \(was 8\)\.\nIt was changed outside Arcue, as by an export\.\n/,
    );
    const lines = (await test.state()).items.filter((item) => item.kind === "model");
    expect(lines.map((line) => (line.kind === "model" ? line.name : ""))).toEqual(["Hero.fbx", "Rock.fbx", "Hero.fbx"]);
    const about = contexts.map((context) =>
      /The person is looking at "(\w+\.fbx)" \("([^"]+)"\)/.exec(context)?.slice(1),
    );
    expect(about).toEqual([
      ["Hero.fbx", HERO],
      ["Rock.fbx", "/work/game/Assets/Art/Rock.fbx"],
      ["Hero.fbx", HERO],
      ["Hero.fbx", HERO],
    ]);
  });

  it("gives back both messages Codex never took when each carried the first comments of its own model", async () => {
    const test = await setupChat({
      files: { "/work/game/Assets/Art/Rock.fbx": fakeAsset(heroSpec) },
      prepare: (fake) => {
        fake.onTurn = () => undefined;
        fake.steerArrives = false;
      },
    });
    await test.send("Start");
    await test.settle();
    const { assetId: rock } = await test.window.client.execute("asset.open", {
      path: "/work/game/Assets/Art/Rock.fbx",
    });
    await test.settle();
    await test.core.client.execute("comment.create", looseComment(test.assetId));
    expect(await test.send("Fix the hero")).toEqual({ delivered: "steer" });
    await test.core.client.execute("comment.create", looseComment(rock));
    expect(await test.send("Fix the rock", { assetId: rock })).toEqual({ delivered: "steer" });
    const tags = test
      .fake()
      .keptCalls("turn/steer")
      .map((call) => (call.params as { clientUserMessageId: string }).clientUserMessageId);
    expect(new Set(tags).size).toBe(2);
    await test.window.client.execute("chat.stop", { chatId: test.chatId });
    await test.settle();
    const state = await test.state();
    expect(state).toMatchObject({ status: "idle", paused: true });
    expect(state.queue.map((entry) => [entry.text, entry.held])).toEqual([
      ["Fix the hero", true],
      ["Fix the rock", true],
    ]);
  });
});

describe("a chat on models in two folders", () => {
  it("goes on with the conversation in the folder of the model each message was sent on", async () => {
    const test = await setupChat({
      files: { "/work/props/.git/HEAD": "ref: refs/heads/main", "/work/props/Rock.fbx": fakeAsset(heroSpec) },
    });
    await test.send("On the hero");
    await test.untilIdle();
    const { assetId: rock } = await test.window.client.execute("asset.open", { path: "/work/props/Rock.fbx" });
    await test.settle();
    await test.send("On the rock", { assetId: rock });
    await test.untilIdle();
    await test.send("On the hero again");
    await test.untilIdle();
    const fake = test.fake();
    expect(fake.keptCalls("thread/start").map((call) => (call.params as { cwd?: string }).cwd)).toEqual(["/work/game"]);
    expect(fake.calls("thread/resume")).toEqual([]);
    expect(fake.turns.map(({ threadId, cwd, sandbox }) => ({ threadId, cwd, sandbox }))).toEqual([
      { threadId: "thread-1", cwd: "/work/game", sandbox: expect.objectContaining({ writableRoots: [] }) },
      { threadId: "thread-1", cwd: "/work/props", sandbox: expect.objectContaining({ writableRoots: [] }) },
      { threadId: "thread-1", cwd: "/work/game", sandbox: expect.objectContaining({ writableRoots: [] }) },
    ]);
    const shown = await test.state();
    expect(userTexts(shown.items)).toEqual(["On the hero", "On the rock", "On the hero again"]);
  });

  it("lets the agent change only the folder of the model each message is on, not a downloads folder it worked in", async () => {
    const ROCK = "/home/artist/Downloads/Rock.fbx";
    const test = await setupChat({ files: { [ROCK]: fakeAsset(heroSpec) } });
    const { assetId: rock } = await test.window.client.execute("asset.open", { path: ROCK });
    await test.settle();
    await test.send("On the rock", { assetId: rock });
    await test.untilIdle();
    await test.send("On the hero");
    await test.untilIdle();
    expect(test.fake().turns.map(({ cwd, sandbox }) => ({ cwd, sandbox }))).toEqual([
      { cwd: "/home/artist/Downloads", sandbox: expect.objectContaining({ writableRoots: [] }) },
      { cwd: "/work/game", sandbox: expect.objectContaining({ writableRoots: [] }) },
    ]);
  });
});

describe("a model's key handed over", () => {
  it("links the chats of a fresh tab's model to the original once that model's review takes its place", async () => {
    const STRIKER = "/work/game/Assets/Art/Striker.fbx";
    const test = await setupChat();
    const both = newChatId();
    test.clock.advance(1_000);
    await test.send("On the hero", { chatId: both });
    await test.untilIdle(both);
    const original = await test.core.assetKey(test.assetId);
    await test.core.client.execute("comment.create", pinComment(test.assetId));
    await test.window.client.execute("asset.close", { assetId: test.assetId });
    await test.platform.remove(HERO);
    await test.platform.writeFile(STRIKER, fakeAsset({ ...heroSpec, fps: 30 }));
    const fresh = await openAsset(test, STRIKER);
    test.clock.advance(1_000);
    await test.send("On the fresh tab", { assetId: fresh });
    await test.untilIdle();
    test.clock.advance(1_000);
    await test.send("On the fresh tab too", { chatId: both, assetId: fresh });
    await test.untilIdle(both);
    const replaced = await test.core.assetKey(fresh);
    expect(replaced).not.toBe(original);
    const linked = () =>
      test
        .sql()
        .all("SELECT chat_id, asset_id, first_at, last_at FROM chat_model ORDER BY chat_id, asset_id")
        .map((row) => ({ ...row }));
    const before = linked();
    const at = (chatId: string, key: string, column: "first_at" | "last_at") =>
      before.find((row) => row.chat_id === chatId && row.asset_id === key)?.[column];

    await test.window.client.execute("review.relink", { assetId: fresh, from: HERO });
    await test.settle();
    await expect(test.core.assetKey(fresh)).resolves.toBe(original);
    expect(linked()).toEqual(
      [
        {
          chat_id: test.chatId,
          asset_id: original,
          first_at: at(test.chatId, replaced, "first_at"),
          last_at: at(test.chatId, replaced, "last_at"),
        },
        {
          chat_id: both,
          asset_id: original,
          first_at: at(both, original, "first_at"),
          last_at: at(both, replaced, "last_at"),
        },
      ].sort((a, b) => a.chat_id.localeCompare(b.chat_id)),
    );
    const striker = { asset: original, name: "Striker.fbx", path: STRIKER };
    expect((await list(test)).chats.map((chat) => [chat.id, chat.models])).toEqual([
      [both, [striker]],
      [test.chatId, [striker]],
    ]);
    expect((await test.state(both)).model).toEqual(striker);
    expect((await test.state()).model).toEqual(striker);
    expect((await list(test, { search: "Striker" })).chats.map((chat) => chat.id)).toEqual([both, test.chatId]);

    test.clock.advance(1_000);
    await test.send("After the relink", { assetId: fresh });
    await test.untilIdle();
    expect(linked().filter((row) => row.asset_id === replaced)).toEqual([]);
    expect((await test.state()).items.filter((item) => item.kind === "model")).toHaveLength(1);
    expect(test.errors).toEqual([]);
  });
});

describe("a chat's models when their keys change", () => {
  it("keeps a chat's model once the model's review folder is gone and the model gets a new key", async () => {
    const test = await setupChat();
    await test.send("Fix the knee");
    await test.untilIdle();
    const before = await test.core.assetKey(test.assetId);
    const hero = { name: "Hero.fbx", path: HERO };
    expect((await list(test)).chats[0]?.models).toEqual([{ asset: before, ...hero }]);
    await test.window.client.execute("asset.close", { assetId: test.assetId });
    await test.settle();
    await test.platform.remove(HERO_REVIEW);
    const assetId = await openAsset(test, HERO);
    const other = newChatId();
    test.clock.advance(1_000);
    await test.send("Another chat on it", { chatId: other, assetId });
    await test.untilIdle(other);
    const key = await test.core.assetKey(assetId);
    expect(key).not.toBe(before);
    expect((await list(test)).chats.map((chat) => [chat.id, chat.models])).toEqual([
      [other, [{ asset: key, ...hero }]],
      [test.chatId, [{ asset: key, ...hero }]],
    ]);
    expect((await list(test, { search: "Hero" })).chats.map((chat) => chat.id)).toEqual([other, test.chatId]);

    test.clock.advance(1_000);
    await test.send("Back on it", { assetId });
    await test.untilIdle();
    const keys = test
      .sql()
      .all("SELECT DISTINCT asset_id FROM chat_model")
      .map((row) => row.asset_id);
    expect(keys).toEqual([key]);
    expect(test.errors).toEqual([]);
  });

  it("shows a chat's model lines by the key its model took, in both cores and after a restart, without a second line", async () => {
    const test = await setupChat();
    await test.send("Fix the knee", { itemId: "arcue:user:knee" });
    await test.untilIdle();
    const before = await test.core.assetKey(test.assetId);
    const second = await secondChatCore(test);
    expect((await second.state()).items[0]).toEqual(modelLine("arcue:user:knee", before));
    await test.window.client.execute("asset.close", { assetId: test.assetId });
    await test.settle();
    await test.platform.remove(HERO_REVIEW);
    const assetId = await openAsset(test, HERO);
    const seen = test.changes.length;
    const key = await test.core.assetKey(assetId);
    expect(key).not.toBe(before);

    const lineKeys = (items: readonly ChatItem[]) =>
      items.flatMap((item) => (item.kind === "model" ? [item.asset] : []));
    const reset = test.changes.slice(seen).find((change) => change.type === "reset");
    expect(reset?.type === "reset" ? lineKeys(reset.state.items) : null).toEqual([key]);
    const state = await test.state();
    expect(lineKeys(state.items)).toEqual([key]);
    expect(state.items.find((item) => item.kind === "user")).toMatchObject({ asset: key });
    expect(state.model).toEqual({ asset: key, name: "Hero.fbx", path: HERO });
    await test.settle();
    expect(storedChat(test.sql(), test.chatId)?.head.asset).toBe(key);
    await pump(test);
    expect(lineKeys((await second.state()).items)).toEqual([key]);
    expect((await second.state()).model?.asset).toBe(key);

    test.clock.advance(1_000);
    await test.send("Back on it", { assetId });
    await test.untilIdle();
    expect(lineKeys((await test.state()).items)).toEqual([key]);
    const later = await restartChat(test);
    const restarted = await later.state();
    expect(lineKeys(restarted.items)).toEqual([key]);
    expect(restarted.items.filter((item) => item.kind === "user").map((item) => item.asset)).toEqual([key, key]);
    expect(restarted.model).toEqual({ asset: key, name: "Hero.fbx", path: HERO });
    await later.send("After a restart");
    await later.untilIdle();
    expect(lineKeys((await later.state()).items)).toEqual([key]);
    expect(test.errors).toEqual([]);
  });

  it("sends a message queued before its model's key was handed over with the model's comments", async () => {
    const STRIKER = "/work/game/Assets/Art/Striker.fbx";
    const turns: TurnScript[] = [];
    const test = await setupChat({
      prepare: (fake) => {
        fake.onEphemeralTurn = () => undefined;
        fake.onTurn = (turn) => {
          turns.push(turn);
        };
      },
    });
    const waitForTurn = async () => {
      for (let attempt = 0; attempt < 50 && turns.length === 0; attempt++) await test.settle();
      return turns.shift();
    };
    await test.send("Name the parts");
    (await waitForTurn())?.complete();
    await test.untilIdle();
    const original = await test.core.assetKey(test.assetId);
    await test.window.client.execute("asset.close", { assetId: test.assetId });
    await test.core.idle();
    await test.platform.remove(HERO);
    await test.platform.writeFile(
      STRIKER,
      fakeAsset({ ...heroSpec, meshes: [{ name: "Body", grid: 3, offset: [0, 0, 0.5] }] }),
    );
    const assetId = await openAsset(test, STRIKER);
    const chatId = newChatId();
    await test.send("Make it taller", { chatId, assetId, itemId: "arcue:user:taller" });
    const taller = await waitForTurn();
    await test.send("Also the arm", { chatId, assetId, when: "queue", itemId: "arcue:user:arm" });
    await test.window.client.execute("review.relink", { assetId, from: HERO });
    await test.core.idle();
    await expect(test.core.assetKey(assetId)).resolves.toBe(original);
    let version = "";
    for (let attempt = 0; attempt < 50 && version === ""; attempt++) {
      await test.settle();
      const summary = (await test.core.client.query("asset.list", {})).assets.find((a) => a.assetId === assetId);
      version = summary?.version ?? "";
    }
    const { commentId } = await test.core.client.execute(
      "comment.create",
      looseComment(assetId, "Arm too long", version),
    );
    await test.core.idle();
    taller?.complete();
    const arm = await waitForTurn();
    const state = await test.state(chatId);
    expect(state.items.find((item) => item.id === "arcue:user:arm")).toMatchObject({ comments: [commentId], round: 1 });
    const sent = test.fake().keptCalls("turn/start").at(-1)?.params as { input: { text?: string }[] };
    expect(JSON.stringify(sent.input)).toContain("Arm too long");
    arm?.complete();
    await test.untilIdle(chatId);
    const linked = test
      .sql()
      .all("SELECT DISTINCT asset_id FROM chat_model")
      .map((row) => row.asset_id);
    expect(linked).toEqual([original]);
    expect(test.errors).toEqual([]);
  });
});

describe("chats where the database takes no writes", () => {
  it("shows the chats a newer Arcue's database keeps, and changes none", async () => {
    const test = await setupChat({ files: { "/work/game/Assets/Art/Rock.fbx": fakeAsset(heroSpec) } });
    await test.send("One");
    await test.untilIdle();
    await test.core.shutdown();
    test.cores.splice(0, 1);
    const row = storedChat(test.sql(), test.chatId)?.row;
    test.sql().exec("PRAGMA user_version = 99");
    const later = await secondChatCore(test);
    const { chats } = await later.window.client.query("chat.list", {});
    expect(chats.map((chat) => chat.id)).toEqual([test.chatId]);
    const state = await later.state();
    expect(userTexts(state.items)).toEqual(["One"]);
    expect(state.frozen).toContain("newer version of Arcue");
    await expect(later.send("Two")).rejects.toThrow("newer version of Arcue");
    await expect(later.send("New", { chatId: newChatId() })).rejects.toThrow("newer version of Arcue");
    const { assetId: rock } = await later.window.client.execute("asset.open", {
      path: "/work/game/Assets/Art/Rock.fbx",
    });
    await test.settle();
    await expect(later.send("New", { chatId: newChatId(), assetId: rock })).rejects.toThrow("newer version of Arcue");
    expect((await later.window.client.query("review.get", { assetId: rock })).asset.key).toBeUndefined();
    await expect(
      later.window.client.execute("chat.rename", { chatId: test.chatId, title: "Name" }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(later.window.client.execute("chat.delete", { chatId: test.chatId })).rejects.toMatchObject({
      code: "conflict",
    });
    await later.window.client.execute("chat.seen", { chatId: test.chatId });
    test.clock.advance(10_000);
    await test.settle();
    expect(storedChat(test.sql(), test.chatId)?.row).toEqual(row);
  });

  it("refuses a message once a newer Arcue changed the database this core has open, and keeps the chat as it shows", async () => {
    const test = await setupChat();
    await test.send("One");
    await test.untilIdle();
    const other = newChatId();
    await test.send("Other", { chatId: other });
    await test.untilIdle(other);
    const rows = () =>
      test
        .sql()
        .all("SELECT * FROM chat ORDER BY id")
        .map((row) => ({ ...row }));
    test.sql().exec("PRAGMA user_version = 99");
    const before = rows();

    await expect(test.send("Two")).rejects.toThrow("newer version of Arcue");
    const state = await test.state();
    expect(userTexts(state.items)).toEqual(["One"]);
    expect(state).toMatchObject({ status: "idle", frozen: expect.stringContaining("newer version of Arcue") });
    expect(state.items.at(-1)).toMatchObject({ kind: "notice", tone: "warning" });
    await expect(test.send("Again", { chatId: other })).rejects.toThrow("newer version of Arcue");
    await expect(test.send("New", { chatId: newChatId() })).rejects.toThrow("newer version of Arcue");
    await expect(test.window.client.execute("chat.rename", { chatId: other, title: "Name" })).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(test.window.client.execute("chat.delete", { chatId: other })).rejects.toMatchObject({
      code: "conflict",
    });
    await test.window.client.execute("chat.seen", { chatId: other });
    test.clock.advance(10_000);
    await test.settle();
    expect(rows()).toEqual(before);
    expect((await list(test)).chats.map((chat) => chat.id)).toEqual([other, test.chatId]);
    expect(test.errors).toEqual([]);
  });

  it("takes a chat as seen and a name without a word once a newer Arcue changed the database, and writes neither", async () => {
    const test = await setupChat();
    await test.send("One");
    await test.untilIdle();
    expect((await list(test)).chats[0]?.unread).toBe(true);
    test.sql().exec("PRAGMA user_version = 99");
    const before = storedChat(test.sql(), test.chatId)?.row;

    await test.window.client.execute("chat.seen", { chatId: test.chatId });
    expect((await list(test)).chats[0]?.unread).toBe(true);
    await expect(
      test.window.client.execute("chat.rename", { chatId: test.chatId, title: "Name" }),
    ).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("newer version of Arcue") });
    expect(storedChat(test.sql(), test.chatId)?.row).toEqual(before);
    expect(test.errors).toEqual([]);
  });

  it("stops a turn whose reply it can no longer keep once a newer Arcue changed the database, and shows it", async () => {
    const test = await setupChat({
      prepare: (fake) => {
        fake.onEphemeralTurn = () => undefined;
        fake.onTurn = (turn) => {
          turn.item({ type: "agentMessage", id: `${turn.turnId}-reply`, text: "" }, "started");
          turn.delta(`${turn.turnId}-reply`, "Half of it");
          return new Promise(() => undefined);
        };
      },
    });
    await test.send("Tell me");
    await test.settle();
    const before = storedChat(test.sql(), test.chatId);
    test.sql().exec("PRAGMA user_version = 99");

    await pump(test, 1_000, 7);
    const state = await test.state();
    expect(state).toMatchObject({ status: "idle", frozen: expect.stringContaining("newer version of Arcue") });
    expect(state.items.find((item) => item.kind === "agent")).toMatchObject({ text: "Half of it" });
    expect(test.fake().calls("turn/interrupt")).toHaveLength(1);
    expect(storedChat(test.sql(), test.chatId)).toEqual(before);
    expect(test.errors).toEqual([]);
  });

  it("refuses a message for a running turn, now or for later, once a newer Arcue changed the database", async () => {
    for (const when of ["now", "queue"] as const) {
      const test = await setupChat({
        prepare: (fake) => {
          fake.onEphemeralTurn = () => undefined;
          fake.onTurn = () => new Promise(() => undefined);
        },
      });
      await test.send("Tell me");
      await test.settle();
      const before = storedChat(test.sql(), test.chatId);
      test.sql().exec("PRAGMA user_version = 99");

      await expect(test.send("And this", { when })).rejects.toThrow("newer version of Arcue");
      const state = await test.state();
      expect(state, when).toMatchObject({ status: "idle", queue: [], frozen: expect.stringContaining("newer") });
      expect(userTexts(state.items), when).toEqual(["Tell me"]);
      expect(test.fake().calls("turn/steer"), when).toEqual([]);
      expect(test.fake().calls("turn/interrupt"), when).toHaveLength(1);
      expect(storedChat(test.sql(), test.chatId), when).toEqual(before);
      expect(test.errors, when).toEqual([]);
    }
  });

  it("says why where a failed update left the database without chats", async () => {
    let made = false;
    const test = await setupChat({
      database: (path) => {
        if (!made) {
          made = true;
          const options = { log: () => undefined, now: () => 0, migrations: MIGRATIONS.slice(0, 1) };
          ArcueDatabase.open(openTestDatabase(path), options).close();
        }
        const db = openTestDatabase(path);
        return {
          ...db,
          backUp: () => {
            throw new Error("No space left on the disk.");
          },
        };
      },
    });
    const why = "Arcue couldn't back up its data before updating it. Free some disk space, then restart Arcue.";
    expect(await test.state()).toMatchObject({ frozen: why, items: [{ kind: "notice", text: why }] });
    await expect(test.send("Hi")).rejects.toMatchObject({ code: "unavailable", message: why });
    expect(await list(test)).toEqual({ chats: [], next: null });
  });
});

describe("two cores", () => {
  it("lists in each core the chats the other starts and changes", async () => {
    const test = await setupChat();
    const second = await startSecondCore(test);
    test.cores.push(second.core);
    const seen: ChatSummary[] = [];
    second.window.client.subscribe("chat.listed", ({ chat }) => seen.push(chat));
    expect(await second.window.client.query("chat.list", {})).toEqual({ chats: [], next: null });
    await test.send("From the app");
    await test.untilIdle();
    test.clock.advance(1_000);
    await test.settle();
    expect(seen.at(-1)).toMatchObject({ id: test.chatId, status: "idle", preview: "From the app" });
    const removed: string[] = [];
    second.window.client.subscribe("chat.removed", ({ chatId }) => removed.push(chatId));
    await test.window.client.execute("chat.delete", { chatId: test.chatId });
    test.clock.advance(1_000);
    await test.settle();
    expect(removed).toEqual([test.chatId]);
    expect(await second.window.client.query("chat.list", {})).toEqual({ chats: [], next: null });
  });
});
