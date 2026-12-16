import type { TurnScript } from "@arcue/agents/testing";
import type { ChatChange } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import { DRIVER_STALE_MS } from "./chat";
import { blockItems, pump, restartChat, secondChatCore, setupChat, storedChat, userTexts } from "./chat-test-support";
import { HERO, startSecondCore } from "./test-support";

const BUSY = "This chat is working in another Arcue. You can write here once it's done.";

describe("a chat in two cores", () => {
  it("shows a chat the other core drives as it goes, takes nothing for it, and goes on with it after", async () => {
    let finish: (() => void) | null = null;
    const test = await setupChat({
      prepare: (fake) => {
        fake.onTurn = (turn) => {
          if (finish !== null) return turn.complete();
          turn.item({ type: "agentMessage", id: `${turn.turnId}-reply`, text: "" }, "started");
          turn.delta(`${turn.turnId}-reply`, "Working on it");
          finish = () => {
            turn.item({ type: "agentMessage", id: `${turn.turnId}-reply`, text: "Done" });
            turn.complete();
          };
        };
      },
    });
    await test.send("Start");
    await test.settle();
    test.clock.advance(3_000);
    await test.settle();
    const second = await secondChatCore(test);
    const changes: ChatChange[] = [];
    second.window.client.subscribe("chat.changed", (event) => changes.push(...event.changes));
    const following = await second.state();
    expect(following).toMatchObject({ status: "working", frozen: BUSY });
    expect(following.items.slice(0, 3)).toMatchObject([
      { kind: "model", name: "Hero.fbx" },
      { kind: "user", text: "Start" },
      { kind: "agent", text: "Working on it" },
    ]);
    await expect(second.send("Me too")).rejects.toThrow(BUSY);
    await expect(second.window.client.execute("chat.stop", { chatId: test.chatId })).rejects.toThrow(BUSY);
    expect(storedChat(test.sql(), test.chatId)?.head.queue).toEqual([]);

    (finish as (() => void) | null)?.();
    const done = await test.untilIdle();
    test.clock.advance(1_000);
    await test.settle();
    expect(changes.some((change) => change.type === "reset")).toBe(true);
    const after = await second.state();
    expect(after).toMatchObject({ status: "idle", frozen: null });
    expect(after.items).toEqual(done.items);

    await second.send("Next");
    await second.untilIdle();
    test.clock.advance(1_000);
    await test.settle();
    expect(userTexts((await test.state()).items)).toEqual(["Start", "Next"]);
    expect(test.fakes.flatMap((fake) => fake.keptCalls("thread/start"))).toHaveLength(1);
  });

  it("follows each turn the other core runs, the next one too", async () => {
    const test = await setupChat();
    await test.send("First");
    await test.untilIdle();
    const second = await secondChatCore(test);
    expect(await second.state()).toMatchObject({ status: "idle", frozen: null });
    const frozen: (string | null)[] = [];
    second.window.client.subscribe("chat.changed", ({ changes }) => {
      for (const change of changes) if (change.type === "reset") frozen.push(change.state.frozen);
    });

    for (const text of ["Second", "Third"]) {
      await test.send(text);
      await test.untilIdle();
      test.clock.advance(1_000);
      await test.settle();
    }
    expect(frozen).not.toContain("This chat changed in another Arcue. Open it again to go on.");
    expect(userTexts((await second.state()).items)).toEqual(["First", "Second", "Third"]);
  });

  it("keeps what another core wrote, and stops saving the chat that would replace it", async () => {
    let finish: (() => void) | null = null;
    const test = await setupChat({
      prepare: (fake) => {
        fake.onTurn = (turn) => {
          if (finish !== null) return turn.complete();
          turn.item({ type: "agentMessage", id: `${turn.turnId}-reply`, text: "" }, "started");
          finish = () => {
            turn.item({ type: "agentMessage", id: `${turn.turnId}-reply`, text: "Mine" });
            turn.complete();
          };
        };
      },
    });
    await test.send("Start");
    await test.settle();
    const elsewhere = JSON.stringify({ format: 1, queue: [], items: [] });
    test
      .sql()
      .run("UPDATE chat SET head = ?, revision = revision + 1, status = 'idle', driver = NULL WHERE id = ?", [
        elsewhere,
        test.chatId,
      ]);
    (finish as (() => void) | null)?.();
    await pump(test);
    const shown = test.changes.flatMap((change) => (change.type === "reset" ? [change.state] : [])).at(-1);
    expect(shown).toMatchObject({
      status: "idle",
      frozen: "This chat changed in another Arcue. Open it again to go on.",
    });
    expect(shown?.items.at(-1)).toMatchObject({ kind: "notice", tone: "warning" });
    expect(storedChat(test.sql(), test.chatId)).toMatchObject({ head: { items: [] }, blocks: [] });
    await expect(test.send("Again")).rejects.toThrow("changed in another Arcue");
    test.clock.advance(10_000);
    await test.settle();
    expect(storedChat(test.sql(), test.chatId)).toMatchObject({ head: { items: [] }, blocks: [] });

    const reopened = await test.state();
    expect(reopened).toMatchObject({ frozen: null, items: [] });
    await test.send("Again");
    expect(userTexts((await test.untilIdle()).items)).toEqual(["Again"]);
  });

  it("starts no turn and no Codex for a message another core's message beat into the chat", async () => {
    const test = await setupChat();
    const gate = Promise.withResolvers<void>();
    let holding = false;
    const second = await startSecondCore(test, {
      wrap: (platform) => ({
        ...platform,
        lock: async (folder, name) => {
          if (holding) await gate.promise;
          return platform.lock(folder, name);
        },
      }),
    });
    const { assetId } = await second.window.client.execute("asset.open", { path: HERO });
    await second.core.idle();
    holding = true;
    const late = second.window.client.execute("chat.send", {
      chatId: test.chatId,
      assetId,
      text: "Three",
      itemId: "arcue:user:three",
    });
    await test.send("Two");
    await test.untilIdle();
    holding = false;
    gate.resolve();
    await expect(late).rejects.toThrow("This chat changed in another Arcue. Open it again to go on.");
    test.cores.push(second.core);
    await test.settle();
    expect(test.fakes).toHaveLength(1);
    expect(userTexts(blockItems(test.sql(), test.chatId))).toEqual(["Two"]);
    const shown = await second.window.client.query("chat.get", { chatId: test.chatId });
    expect({ frozen: shown.frozen, texts: userTexts(shown.items) }).toEqual({ frozen: null, texts: ["Two"] });
  });

  it("stops the turn of a chat that another core deleted", async () => {
    const test = await setupChat({ prepare: (fake) => (fake.onTurn = () => undefined) });
    await test.send("Start");
    await test.settle();
    const second = await secondChatCore(test);
    await second.window.client.execute("chat.delete", { chatId: test.chatId });
    test.clock.advance(1_000);
    await test.settle();
    expect(test.fakes[0]?.calls("turn/interrupt")).toHaveLength(1);
    expect(test.removed).toEqual([test.chatId]);
    await expect(test.send("More")).rejects.toThrow("This chat was deleted.");
    await second.window.client.execute("chat.restore", { chatId: test.chatId });
    test.clock.advance(1_000);
    await test.settle();
    expect(test.listed.at(-1)).toMatchObject({ id: test.chatId, status: "idle" });
  });

  it("shows a chat whose core died while it worked as working for a while, then as stopped and unread", async () => {
    let turn: TurnScript | null = null;
    const test = await setupChat({
      prepare: (fake) => {
        fake.onTurn = (script) => {
          if (turn !== null) return script.complete();
          turn = script;
          script.item({ type: "agentMessage", id: `${script.turnId}-reply`, text: "" }, "started");
          script.delta(`${script.turnId}-reply`, "Half of it");
        };
      },
    });
    await test.send("Start");
    await test.settle();
    test.clock.advance(3_000);
    await test.settle();
    expect(turn).not.toBeNull();
    const later = await restartChat(test, test, { crash: true });
    const listed = async () => (await later.window.client.query("chat.list", {})).chats[0];
    expect(await listed()).toMatchObject({ status: "working", unread: false });
    expect(await later.state()).toMatchObject({ status: "working", frozen: BUSY });

    test.clock.advance(DRIVER_STALE_MS);
    await test.settle();
    expect(await listed()).toMatchObject({ status: "idle", unread: true });
    const state = await later.state();
    expect(state).toMatchObject({ status: "idle", frozen: null });
    expect(state.items.map((item) => (item.kind === "notice" ? item.text : item.kind))).toEqual([
      "model",
      "user",
      "agent",
      "Stopped before it finished.",
    ]);
    await later.send("Go on");
    await later.untilIdle();
    const sent = test.fake().keptCalls("turn/start").at(-1)?.params as { input: { text?: string }[] };
    expect(sent.input[1]?.text).toContain("It had said:\nHalf of it");
  });

  it("lets two cores that showed a dead core's turn both go on with it once it stopped", async () => {
    let started = false;
    const test = await setupChat({
      prepare: (fake) => {
        fake.onTurn = (script) => {
          if (started) return script.complete();
          started = true;
          script.item({ type: "agentMessage", id: `${script.turnId}-reply`, text: "" }, "started");
          script.delta(`${script.turnId}-reply`, "Half of it");
        };
      },
    });
    await test.send("Start");
    await test.settle();
    test.clock.advance(3_000);
    await test.settle();
    const second = await secondChatCore(test);
    const third = await secondChatCore(test);
    const frozen: (string | null)[] = [];
    for (const core of [second, third]) {
      expect(await core.state()).toMatchObject({ status: "working", frozen: BUSY });
      core.window.client.subscribe("chat.changed", ({ changes }) => {
        for (const change of changes) if (change.type === "reset") frozen.push(change.state.frozen);
      });
    }
    test.cores.splice(test.cores.indexOf(test.core), 1);
    test.platform.failSql = () => true;
    test.core.dispose();
    test.platform.failSql = null;

    test.clock.advance(DRIVER_STALE_MS);
    await test.settle();
    expect(frozen).toEqual([null, null]);
    await expect(third.send("Go on")).resolves.toEqual({ delivered: "turn" });
    await third.untilIdle();
    test.clock.advance(1_000);
    await test.settle();
    for (const core of [second, third]) {
      const state = await core.state();
      expect(state).toMatchObject({ status: "idle", frozen: null });
      expect(state.items.map((item) => (item.kind === "notice" ? item.text : item.kind))).toEqual([
        "model",
        "user",
        "agent",
        "Stopped before it finished.",
        "user",
        "turn",
      ]);
    }
    expect(userTexts(blockItems(test.sql(), test.chatId))).toEqual(["Start", "Go on"]);
  });

  it("takes no turn for dead when the computer slept, before its core had time to say it still drives it", async () => {
    let finish: (() => void) | null = null;
    const test = await setupChat({
      prepare: (fake) => {
        fake.onTurn = (turn) => {
          if (finish !== null) return turn.complete();
          finish = () => turn.complete();
        };
      },
    });
    await test.send("Start");
    await test.settle();
    const second = await secondChatCore(test);
    expect(await second.state()).toMatchObject({ status: "working", frozen: BUSY });

    test.clock.sleep(10 * 60_000);
    expect((await second.window.client.query("chat.list", {})).chats[0]).toMatchObject({ status: "working" });
    expect(await second.state()).toMatchObject({ status: "working", frozen: BUSY });
    for (let step = 0; step < 12; step++) {
      test.clock.advance(DRIVER_STALE_MS / 4);
      await test.settle();
    }
    expect(await second.state()).toMatchObject({ status: "working", frozen: BUSY });
    expect(await test.state()).toMatchObject({ status: "working", frozen: null });

    (finish as (() => void) | null)?.();
    await test.untilIdle();
    test.clock.advance(1_000);
    await test.settle();
    expect(await second.state()).toMatchObject({ status: "idle", frozen: null });
    expect((await test.state()).frozen).toBeNull();
  });

  it("finds a core that died before the computer slept gone once it watched a while after", async () => {
    const test = await setupChat({ prepare: (fake) => (fake.onTurn = () => undefined) });
    await test.send("Start");
    await test.settle();
    const later = await restartChat(test, test, { crash: true });
    expect(await later.state()).toMatchObject({ status: "working", frozen: BUSY });
    test.clock.sleep(10 * 60_000);
    expect(await later.state()).toMatchObject({ status: "working", frozen: BUSY });
    test.clock.advance(DRIVER_STALE_MS / 2);
    await test.settle();
    expect(await later.state()).toMatchObject({ status: "working", frozen: BUSY });
    test.clock.advance(DRIVER_STALE_MS / 2);
    await test.settle();
    expect(await later.state()).toMatchObject({ status: "idle", frozen: null });
  });

  it("takes no turn for dead when the computer's clock was set back while it streamed", async () => {
    let turn: TurnScript | null = null;
    const test = await setupChat({
      prepare: (fake) => {
        fake.onTurn = (script) => {
          turn = script;
          script.item({ type: "agentMessage", id: `${script.turnId}-reply`, text: "" }, "started");
          script.delta(`${script.turnId}-reply`, "Working");
        };
      },
    });
    await test.send("Start");
    await test.settle();
    test.clock.advance(3_000);
    await test.settle();
    const second = await secondChatCore(test);
    expect(await second.state()).toMatchObject({ status: "working", frozen: BUSY });

    test.clock.jump(-10 * 60_000);
    const running = turn as TurnScript | null;
    running?.delta(`${running.turnId}-reply`, ".");
    for (let step = 0; step < 40; step++) {
      test.clock.advance(1_000);
      await test.settle();
    }
    expect(storedChat(test.sql(), test.chatId)?.row).toMatchObject({ status: "working" });
    expect((await second.window.client.query("chat.list", {})).chats[0]).toMatchObject({ status: "working" });
    expect(await second.state()).toMatchObject({ status: "working", frozen: BUSY });
    expect(await test.state()).toMatchObject({ status: "working", frozen: null });
    expect(test.errors).toEqual([]);

    const later = await restartChat(test, test, { crash: true });
    for (let step = 0; step < 4; step++) {
      test.clock.advance(DRIVER_STALE_MS / 2);
      await test.settle();
    }
    expect(await later.state()).toMatchObject({ status: "idle", frozen: null });
  });

  it("keeps saying it drives a long turn, so the other core never takes it for dead", async () => {
    const test = await setupChat({ prepare: (fake) => (fake.onTurn = () => undefined) });
    await test.send("Start");
    await test.settle();
    const second = await secondChatCore(test);
    for (let step = 0; step < 12; step++) {
      test.clock.advance(DRIVER_STALE_MS / 4);
      await test.settle();
    }
    expect((await second.window.client.query("chat.list", {})).chats[0]).toMatchObject({ status: "working" });
    expect(await second.state()).toMatchObject({ status: "working", frozen: BUSY });
    expect((await test.state()).status).toBe("working");
  });
});
