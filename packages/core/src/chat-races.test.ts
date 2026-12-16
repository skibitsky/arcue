import { describe, expect, it } from "vitest";
import { newChatId, pump, restartChat, setupChat, storedChat, userTexts } from "./chat-test-support";
import { openAsset, pinComment } from "./test-support";

describe("chat races", () => {
  it("sends a message that was still on its way to Codex when its model closed", async () => {
    let release: (() => void) | null = null;
    const test = await setupChat({
      prepare: (fake) =>
        fake.handle(
          "thread/start",
          () =>
            new Promise((resolve) => {
              release = () => resolve({ thread: { id: "thread-9", turns: [] }, sandbox: { type: "workspaceWrite" } });
            }),
        ),
    });
    await expect(test.send("Go", { itemId: "arcue:user:go" })).resolves.toEqual({ delivered: "turn" });
    for (let attempt = 0; attempt < 20 && release === null; attempt++) await test.settle();
    expect(release).not.toBeNull();
    await test.window.client.execute("asset.close", { assetId: test.assetId });
    (release as unknown as () => void)();
    const state = await test.untilIdle();
    expect(test.fake().keptCalls("turn/start")).toHaveLength(1);
    expect(state.items.find((item) => item.id === "arcue:user:go")).not.toHaveProperty("failed");
  });

  it("keeps a message that was still on its way to Codex when Arcue quit, as one to send again", async () => {
    const test = await setupChat({
      prepare: (fake) => fake.handle("thread/start", () => new Promise(() => undefined)),
    });
    await expect(test.send("Go", { itemId: "arcue:user:go" })).resolves.toEqual({ delivered: "turn" });
    await test.settle();
    const later = await restartChat(test);
    expect(storedChat(test.sql(), test.chatId)?.head.queue).toMatchObject([
      { itemId: "arcue:user:go", line: "Hero.fbx" },
    ]);
    expect((await later.state()).items).toMatchObject([
      { kind: "model", id: "arcue:user:go:model", name: "Hero.fbx" },
      { kind: "user", id: "arcue:user:go", failed: "Arcue closed while it sent this message to ChatGPT." },
    ]);
    expect((await later.state()).model).toBeNull();
  });

  it("shows a message once when Codex never took it into the turn it steered, and the next turn carries it", async () => {
    let finish: () => void = () => undefined;
    const test = await setupChat({
      prepare: (fake) => {
        fake.steerArrives = false;
        fake.onEphemeralTurn = () => undefined;
        fake.onTurn = (turn) => {
          finish = () => turn.complete();
        };
      },
    });
    await test.send("Start");
    await test.settle();
    expect(await test.send("Also the tail", { itemId: "arcue:user:tail" })).toEqual({ delivered: "steer" });
    finish();
    await test.settle();
    expect(test.fake().keptCalls("turn/start")).toHaveLength(2);
    expect(userTexts((await test.state()).items)).toEqual(["Start", "Also the tail"]);
  });

  it("measures chat naming across a clock change while keeping the original timestamp", async () => {
    const logs: string[] = [];
    const test = await setupChat({
      log: (line) => logs.push(line),
      prepare: (fake) => {
        fake.onEphemeralTurn = (turn) => {
          test.clock.jump(-3_600_000);
          test.clock.advance(500);
          turn.item({ type: "agentMessage", id: "name", text: "Faster walk" });
          turn.complete();
        };
      },
    });
    const sentAt = test.clock.now();
    await test.send("Make the walk faster");
    await test.settle();
    expect(logs).toContain(`Named the chat ${test.chatId} in 500 ms.`);
    expect(storedChat(test.sql(), test.chatId)?.row).toMatchObject({ created_at: sentAt, title: "Faster walk" });
  });

  it("names each chat when their names come late and out of order", async () => {
    const namings: (() => void)[] = [];
    const test = await setupChat({
      prepare: (fake) => {
        fake.onEphemeralTurn = (turn) => {
          const name = namings.length === 0 ? "First" : "Second";
          namings.push(() => {
            turn.item({ type: "agentMessage", id: `${turn.turnId}-name`, text: name });
            turn.complete();
          });
        };
      },
    });
    await test.send("One");
    await test.untilIdle();
    const other = newChatId();
    await test.send("Two", { chatId: other });
    await test.untilIdle(other);
    for (const name of namings.splice(0).reverse()) name();
    await test.settle();
    expect((await test.state()).title).toBe("First");
    expect((await test.state(other)).title).toBe("Second");
    const { chats } = await test.window.client.query("chat.list", {});
    expect(chats.map((chat) => chat.title)).toEqual(["Second", "First"]);
  });
});

describe("deleting a chat", () => {
  it("keeps the waiting messages of a chat deleted while one was being removed, and brings them back with it", async () => {
    let hold = true;
    const test = await setupChat({
      prepare: (fake) => {
        fake.onEphemeralTurn = () => undefined;
        fake.onTurn = (turn) => {
          if (!hold) turn.complete();
        };
      },
    });
    await test.send("Start");
    await test.settle();
    await test.send("Later", { when: "queue" });
    await test.send("Much later", { when: "queue" });
    await test.window.client.execute("chat.stop", { chatId: test.chatId });
    await test.settle();
    hold = false;
    const [queued] = (await test.state()).queue;
    const deleting = test.window.client.execute("chat.delete", { chatId: test.chatId });
    const removing = test.window.client.execute("chat.unqueue", { chatId: test.chatId, id: queued?.id ?? "" });
    await deleting;
    await removing.catch(() => undefined);
    await test.settle();
    await expect(test.send("After")).rejects.toThrow("This chat was deleted.");
    await test.window.client.execute("chat.restore", { chatId: test.chatId });
    const later = await restartChat(test);
    const state = await later.state();
    expect(userTexts(state.items)).toEqual(["Start"]);
    expect(state.queue.map((entry) => entry.text)).toContain("Much later");
    expect(state).toMatchObject({ status: "idle", paused: true });
  });
});

describe("deleting a chat while a round saves", () => {
  it("keeps the comments of a message whose chat was deleted, then restored, while its round saved", async () => {
    const test = await setupChat({ prepare: (fake) => (fake.onEphemeralTurn = () => undefined) });
    await test.window.client.execute("agent.check", { provider: "codex" });
    await test.settle();
    const { commentId } = await test.core.client.execute("comment.create", pinComment(test.assetId));
    let release: (() => void) | null = null;
    test.platform.beforeWrite = (path) => {
      if (!path.includes("/rounds/") || release !== null) return;
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    };
    await test.send("Fix", { itemId: "arcue:user:fix" });
    for (let attempt = 0; attempt < 200 && release === null; attempt++) await Promise.resolve();
    expect(release).not.toBeNull();
    await test.window.client.execute("chat.delete", { chatId: test.chatId });
    (release as unknown as () => void)();
    await test.settle();
    await test.window.client.execute("chat.restore", { chatId: test.chatId });
    await test.settle();
    const review = await test.window.client.query("review.get", { assetId: test.assetId });
    expect(review.comments.map((comment) => [comment.id, comment.status])).toEqual([[commentId, "sent"]]);
    expect((await test.state()).items).toMatchObject([
      { kind: "model", id: "arcue:user:fix:model", name: "Hero.fbx" },
      { id: "arcue:user:fix", text: "Fix", comments: [commentId], round: 1, failed: expect.any(String) },
    ]);
    await test.window.client.execute("chat.resume", { chatId: test.chatId, itemId: "arcue:user:fix" });
    const after = await test.untilIdle();
    expect(after.items.find((item) => item.id === "arcue:user:fix")).toMatchObject({
      comments: [commentId],
      round: 1,
    });
    expect(after.items.find((item) => item.id === "arcue:user:fix")).not.toHaveProperty("failed");
    const sent = test.fake().keptCalls("turn/start").at(-1)?.params as { input: { text?: string }[] };
    expect(JSON.stringify(sent.input)).toContain("round-1");
  });

  it("keeps the comments of a message whose chat was deleted while its round saved, after a restart", async () => {
    const test = await setupChat({ prepare: (fake) => (fake.onEphemeralTurn = () => undefined) });
    const { commentId } = await test.core.client.execute("comment.create", pinComment(test.assetId));
    let release: (() => void) | null = null;
    test.platform.beforeWrite = (path) => {
      if (!path.includes("/rounds/") || release !== null) return;
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    };
    await test.send("Fix", { itemId: "arcue:user:fix" });
    for (let attempt = 0; attempt < 200 && release === null; attempt++) await test.settle();
    await test.window.client.execute("chat.delete", { chatId: test.chatId });
    (release as unknown as () => void)();
    await test.settle();
    await test.window.client.execute("chat.restore", { chatId: test.chatId });
    const later = await restartChat(test);
    expect((await later.state()).items).toMatchObject([
      { kind: "model", id: "arcue:user:fix:model", name: "Hero.fbx" },
      { id: "arcue:user:fix", comments: [commentId], round: 1, failed: expect.any(String) },
    ]);
  });
});

describe("a chat let go of while it opened its conversation", () => {
  it("opens the conversation again only once the late one closed, and goes on with it", async () => {
    const resumed = Promise.withResolvers<void>();
    let hold = false;
    const test = await setupChat({
      prepare: (fake) => {
        fake.onEphemeralTurn = () => undefined;
        fake.beforeAnswer = (method) => {
          if (method !== "thread/resume" || !hold) return undefined;
          hold = false;
          return resumed.promise;
        };
      },
    });
    await test.send("One");
    await test.untilIdle();
    const later = await restartChat(test);
    hold = true;
    await later.send("Two", { itemId: "arcue:user:two" });
    for (let attempt = 0; attempt < 50 && hold; attempt++) await test.settle();
    expect(hold).toBe(false);
    await later.window.client.execute("chat.delete", { chatId: test.chatId });
    await later.window.client.execute("chat.restore", { chatId: test.chatId });
    expect((await later.state()).items.at(-1)).toMatchObject({ id: "arcue:user:two", failed: expect.any(String) });
    const resuming = later.window.client.execute("chat.resume", { chatId: test.chatId, itemId: "arcue:user:two" });
    await pump(test);
    expect(test.fake().keptCalls("thread/resume")).toHaveLength(1);
    resumed.resolve();
    await resuming;
    const state = await later.untilIdle();
    expect({ frozen: state.frozen, texts: userTexts(state.items), last: state.items.at(-1) }).toEqual({
      frozen: null,
      texts: ["One", "Two"],
      last: expect.objectContaining({ kind: "turn", outcome: "completed" }),
    });
    expect(state.items.find((item) => item.id === "arcue:user:two")).not.toHaveProperty("failed");
    const methods = test
      .fake()
      .sent.flatMap((message) => (typeof message.method === "string" ? [message.method] : []))
      .filter((method) => method.startsWith("thread/"));
    expect(methods.filter((method) => method !== "thread/start")).toEqual([
      "thread/resume",
      "thread/unsubscribe",
      "thread/resume",
    ]);
  });
});

describe("closing the model while a round saves", () => {
  it("sends the comments of a message whose model closed while its round was saving", async () => {
    const test = await setupChat({ prepare: (fake) => (fake.onEphemeralTurn = () => undefined) });
    const { assetId } = test;
    await test.window.client.execute("agent.check", { provider: "codex" });
    await test.settle();
    const { commentId } = await test.core.client.execute("comment.create", pinComment(assetId));
    let release: (() => void) | null = null;
    test.platform.beforeWrite = (path) => {
      if (!path.includes("/rounds/") || release !== null) return;
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    };
    await test.send("Fix", { itemId: "arcue:user:fix" });
    for (let attempt = 0; attempt < 200 && release === null; attempt++) await Promise.resolve();
    expect(release).not.toBeNull();
    const closing = test.window.client.execute("asset.close", { assetId });
    for (let index = 0; index < 5; index++) await Promise.resolve();
    (release as unknown as () => void)();
    await closing;
    const state = await test.untilIdle();
    expect(test.fake().keptCalls("turn/start")).toHaveLength(1);
    expect(state.items.find((item) => item.id === "arcue:user:fix")).toMatchObject({
      comments: [commentId],
      round: 1,
    });
    expect(state.items.find((item) => item.id === "arcue:user:fix")).not.toHaveProperty("failed");
    const reopened = await openAsset(test);
    const review = await test.window.client.query("review.get", { assetId: reopened });
    expect(review.rounds.map((round) => round.comments.length)).toEqual([1]);
  });

  it("says why a message with only comments could not go when its model closed before it did", async () => {
    const test = await setupChat({ prepare: (fake) => (fake.onTurn = () => undefined) });
    await test.send("Start");
    await test.settle();
    await test.core.client.execute("comment.create", pinComment(test.assetId));
    await test.send("", { when: "queue" });
    await test.window.client.execute("asset.close", { assetId: test.assetId });
    await test.window.client.execute("chat.stop", { chatId: test.chatId });
    await test.settle();
    await test.window.client.execute("chat.resume", { chatId: test.chatId });
    await test.settle();
    expect(test.fake().keptCalls("turn/start")).toHaveLength(1);
    expect((await test.state()).items.at(-1)).toMatchObject({
      kind: "user",
      text: "",
      failed: "Hero.fbx closed before this message went. Open it to send its comments.",
    });
  });
});

describe("the queue", () => {
  it("never starts a turn for a queued message left with no text and no comments", async () => {
    const finishes: (() => void)[] = [];
    const test = await setupChat({
      prepare: (fake) => {
        fake.onEphemeralTurn = () => undefined;
        fake.onTurn = (turn) => {
          finishes.push(() => turn.complete());
        };
      },
    });
    await test.send("Start");
    await test.settle();
    await test.core.client.execute("comment.create", pinComment(test.assetId));
    await test.send("Also the tail", { when: "queue" });
    await test.send("", { when: "queue" });
    for (let index = 0; index < 6; index++) {
      finishes.shift()?.();
      await test.settle();
      test.clock.advance(100);
      await test.settle();
    }
    const firstTexts = test
      .fake()
      .keptCalls("turn/start")
      .map((call) => (call.params as { input: { text?: string }[] }).input[0]?.text ?? null);
    expect(firstTexts).toEqual(["Start", "Also the tail"]);
    const state = await test.state();
    expect({ queue: state.queue, users: userTexts(state.items) }).toEqual({
      queue: [],
      users: ["Start", "Also the tail"],
    });
  });

  it("sends a message with its text when another chat took the model's comments at the same moment", async () => {
    const held: (() => void)[] = [];
    const test = await setupChat({
      prepare: (fake) => {
        fake.onEphemeralTurn = () => undefined;
        fake.beforeAnswer = (method, params) => {
          if (method !== "thread/start" || params.ephemeral === true) return undefined;
          const { promise, resolve } = Promise.withResolvers<void>();
          held.push(resolve);
          return promise;
        };
      },
    });
    const { commentId } = await test.core.client.execute("comment.create", pinComment(test.assetId));
    const other = newChatId();
    const first = test.send("Fix the thumb");
    const second = test.send("Fix the tail", { chatId: other });
    for (let attempt = 0; attempt < 50 && held.length < 2; attempt++) await test.settle();
    expect(held).toHaveLength(2);
    for (const release of held) release();
    expect([await first, await second]).toEqual([{ delivered: "turn" }, { delivered: "turn" }]);
    const users = [await test.untilIdle(), await test.untilIdle(other)].map((state) =>
      state.items.find((item) => item.kind === "user"),
    );
    for (const user of users) expect(user).not.toHaveProperty("failed");
    expect(users.map((user) => (user?.kind === "user" ? user.comments : null)).sort()).toEqual([[], [commentId]]);
    expect(test.fake().keptCalls("turn/start")).toHaveLength(2);
  });

  it("keeps a message with no text whose comments another chat sent first, with why, and sends no turn for it", async () => {
    const opened = Promise.withResolvers<void>();
    let held = false;
    const test = await setupChat({
      prepare: (fake) => {
        fake.onEphemeralTurn = () => undefined;
        fake.beforeAnswer = (method, params) => {
          if (method !== "thread/start" || params.ephemeral === true || held) return undefined;
          held = true;
          return opened.promise;
        };
      },
    });
    await test.core.client.execute("comment.create", pinComment(test.assetId));
    await test.send("", { itemId: "arcue:user:only-comments" });
    for (let attempt = 0; attempt < 50 && !held; attempt++) await test.settle();
    expect(held).toBe(true);
    const other = newChatId();
    await test.send("Fix the thumb", { chatId: other });
    await test.untilIdle(other);
    opened.resolve();
    const state = await test.untilIdle();
    expect(state.items).toMatchObject([
      { kind: "model" },
      { id: "arcue:user:only-comments", comments: [], failed: "Write a message or add comments to send." },
    ]);
    const otherState = await test.untilIdle(other);
    expect(otherState.items[1]).toMatchObject({ text: "Fix the thumb", round: 1 });
    const started = test
      .fake()
      .keptCalls("turn/start")
      .map((call) => (call.params as { threadId: string }).threadId);
    expect(started).toHaveLength(1);
  });
});
