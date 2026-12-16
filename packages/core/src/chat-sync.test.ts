import type { FakeCodex, TurnScript } from "@arcue/agents/testing";
import { FakeRpcError } from "@arcue/agents/testing";
import type { ChatItem } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import { restartChat, setupChat } from "./chat-test-support";
import { TRACE_PREFIX } from "./chat-trace";
import { pinComment } from "./test-support";

function sentTexts(fake: FakeCodex): string[] {
  return fake
    .keptCalls("turn/start")
    .map((call) => (call.params as { input: { text?: string }[] }).input[0]?.text ?? "");
}

function traces() {
  const records: Record<string, unknown>[] = [];
  const log = (line: string) => {
    if (line.startsWith(TRACE_PREFIX)) records.push(JSON.parse(line.slice(TRACE_PREFIX.length)));
  };
  return { records, log };
}

const shown = (items: readonly ChatItem[]) =>
  items.map((item) =>
    item.kind === "notice" ? `notice:${item.text}` : item.kind === "user" ? `user:${item.text}` : item.kind,
  );

describe("chat and agent stay in sync", () => {
  it.each(["echoed", "finished before refusal", "refused before start"])(
    "keeps a second message for retry when an earlier start is confirmed late (%s)",
    async (order) => {
      const { records, log } = traces();
      const second = Promise.withResolvers<void>();
      let firstTag: unknown;
      let threadId: unknown;
      const test = await setupChat({
        log,
        prepare: (fake) => {
          fake.beforeAnswer = (method, params) => {
            if (method !== "turn/start") return;
            if (firstTag !== undefined) return second.promise;
            firstTag = params.clientUserMessageId;
            threadId = params.threadId;
            return new Promise(() => undefined);
          };
        },
      });
      await test.send("First", { itemId: "arcue:user:first" });
      await test.settle();
      test.clock.advance(60_000);
      await test.settle();
      await test.send("Second", { itemId: "arcue:user:second" });
      await test.settle();
      const fake = test.fake();
      expect(sentTexts(fake)).toEqual(["First", "Second"]);
      const turnId = "late-first";
      const complete = () =>
        fake.notify("turn/completed", { threadId, turn: { id: turnId, status: "completed", items: [] } });
      const refuse = async () => {
        second.reject(new FakeRpcError(-32600, "a turn is already running"));
        await test.settle();
      };
      if (order === "refused before start") await refuse();
      fake.notify("turn/started", { threadId, turn: { id: turnId, status: "inProgress", items: [] } });
      if (order === "echoed")
        fake.notify("item/completed", {
          threadId,
          turnId,
          item: { type: "userMessage", id: "first", clientId: firstTag, content: [] },
        });
      if (order === "finished before refusal") complete();
      await test.settle();
      if (order !== "refused before start") await refuse();
      if (order !== "finished before refusal") {
        expect((await test.state()).status).toBe("working");
        complete();
      }
      const done = await test.untilIdle();
      expect(sentTexts(fake)).toEqual(["First", "Second"]);
      const restored = await (await restartChat(test)).state();
      for (const state of [done, restored]) {
        const users = state.items.filter((item) => item.kind === "user");
        expect(users).toHaveLength(2);
        expect(users[0]).toMatchObject({ text: "First", turn: turnId });
        expect(users[0]?.failed).toBeUndefined();
        expect(users[1]).toMatchObject({ text: "Second", failed: expect.any(String) });
        expect(users[1]?.turn).toBeUndefined();
      }
      const sent = records.filter((entry) => entry.event === "sent");
      const completed = records.filter((entry) => entry.event === "turn" && entry.outcome === "completed");
      expect(completed.map((entry) => entry.traceId)).toEqual([sent[0]?.traceId]);
    },
  );

  it("accepts the second start by its own tag after the first timed out, even with no RPC reply", async () => {
    const { records, log } = traces();
    const test = await setupChat({
      log,
      prepare: (fake) => {
        fake.beforeAnswer = (method, { threadId, clientUserMessageId }) => {
          if (method !== "turn/start") return;
          if (fake.keptCalls(method).length === 2) {
            const turnId = "second";
            fake.notify("turn/started", { threadId, turn: { id: turnId } });
            fake.notify("item/started", {
              threadId,
              turnId,
              item: { type: "userMessage", id: "second-user", clientId: clientUserMessageId, content: [] },
            });
            fake.notify("turn/completed", { threadId, turn: { id: turnId, status: "completed" } });
          }
          return new Promise(() => undefined);
        };
      },
    });
    await test.send("First");
    await test.settle();
    test.clock.advance(60_000);
    await test.settle();
    await test.send("Second");
    const users = (await test.untilIdle()).items.filter((item) => item.kind === "user");
    expect(users).toMatchObject([
      { text: "First", failed: expect.any(String) },
      { text: "Second", turn: "second" },
    ]);
    expect(users[1]?.failed).toBeUndefined();
    expect(records.filter((entry) => entry.event === "turn").map((entry) => entry.outcome)).toEqual([
      "unconfirmed",
      "completed",
    ]);
  });

  it.each([true, false])("does not resend a follow-up when the reply is lost, echo %s", async (echo) => {
    const asked = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    const test = await setupChat({
      prepare: (fake) => {
        fake.onTurn = async (turn) => {
          await finished.promise;
          turn.complete();
        };
        fake.handle("turn/steer", ({ threadId, expectedTurnId, clientUserMessageId, input }) => {
          asked.resolve();
          if (echo) {
            fake.notify("item/completed", {
              threadId,
              turnId: expectedTurnId,
              item: { type: "userMessage", id: "follow", clientId: clientUserMessageId, content: input },
            });
          }
          return new Promise(() => undefined);
        });
      },
    });
    await test.send("Start");
    await test.settle();
    const { commentId } = await test.core.client.execute("comment.create", pinComment(test.assetId));
    const itemId = "arcue:user:follow";
    const follow = test.send("Follow", { itemId });
    await asked.promise;
    await test.settle();
    if (echo) expect((await test.state()).items.some((item) => item.id === itemId)).toBe(true);
    test.clock.advance(30_001);
    await test.settle();
    expect(await follow).toEqual({ delivered: echo ? "steer" : "queue" });
    expect((await test.state()).status).toBe("working");
    finished.resolve();
    const done = await test.untilIdle();
    expect(sentTexts(test.fake())).toEqual(["Start"]);
    expect(test.fake().keptCalls("turn/steer")).toHaveLength(1);
    const stored = await (await restartChat(test)).state();
    for (const state of [done, stored]) {
      const users = state.items.filter((item) => item.kind === "user").filter((item) => item.id === itemId);
      expect(users).toMatchObject([{ text: "Follow", comments: [commentId], round: 1 }]);
      if (echo) expect(users[0]?.failed).toBeUndefined();
      else expect(users[0]?.failed).toBeTruthy();
    }
  });

  it("gives the agent a steer that raced the end of its turn only once", async () => {
    const turns: { running: TurnScript | null } = { running: null };
    const test = await setupChat({
      prepare: (fake) => {
        fake.onTurn = (turn) => {
          turns.running = turn;
        };
        fake.handle("turn/steer", (params) => {
          turns.running?.complete();
          throw new FakeRpcError(-32600, `expected active turn id ${String(params.expectedTurnId)}`);
        });
      },
    });
    await test.send("Start");
    await test.settle();
    expect((await test.state()).status).toBe("working");
    await test.send("Also fix the tail");
    await test.settle();
    for (let attempt = 0; attempt < 5; attempt++) {
      const turn = turns.running;
      turns.running = null;
      turn?.complete();
      await test.settle();
    }
    expect(sentTexts(test.fake())).toEqual(["Start", "Also fix the tail"]);
  });

  it("keeps the round, comments and item id of a steer that raced the end of its turn", async () => {
    const turns: { running: TurnScript | null } = { running: null };
    const test = await setupChat({
      prepare: (fake) => {
        fake.onEphemeralTurn = () => undefined;
        fake.onTurn = (turn) => {
          turns.running = turn;
        };
        fake.handle("turn/steer", (params) => {
          turns.running?.complete();
          throw new FakeRpcError(-32600, `expected active turn id ${String(params.expectedTurnId)}`);
        });
      },
    });
    await test.send("Start");
    await test.settle();
    expect((await test.state()).status).toBe("working");
    const { commentId } = await test.core.client.execute("comment.create", pinComment(test.assetId));
    await test.send("Also fix the tail", { itemId: "arcue:user:tail" });
    await test.settle();
    for (let attempt = 0; attempt < 5; attempt++) {
      const turn = turns.running;
      turns.running = null;
      turn?.complete();
      await test.settle();
    }
    const state = await test.untilIdle();
    expect(shown(state.items)).toEqual(["model", "user:Start", "turn", "user:Also fix the tail", "turn"]);
    expect(state.items.find((item) => item.kind === "user" && item.text === "Also fix the tail")).toMatchObject({
      id: "arcue:user:tail",
      round: 1,
      comments: [commentId],
    });
    const review = await test.core.client.query("review.get", { assetId: test.assetId });
    expect(review.rounds.map((round) => [round.number, round.comments])).toEqual([[1, [commentId]]]);
  });

  it("keeps a message given to the running turn when Arcue dies right after the agent took it", async () => {
    const test = await setupChat({
      prepare: (fake) => {
        fake.onEphemeralTurn = () => undefined;
        fake.onTurn = (script) => {
          script.item({ type: "agentMessage", id: `${script.turnId}-reply`, text: "" }, "started");
          script.delta(`${script.turnId}-reply`, "Working");
        };
      },
    });
    await test.send("Start");
    await test.settle();
    test.clock.advance(3_000);
    await test.settle();
    const { commentId } = await test.core.client.execute("comment.create", pinComment(test.assetId));
    expect(await test.send("Also make the arm longer", { itemId: "arcue:user:arm" })).toEqual({ delivered: "steer" });
    expect(test.fake().keptCalls("turn/steer")).toHaveLength(1);
    test.clock.advance(500);
    await test.settle();
    const later = await restartChat(test, test, { crash: true });
    test.clock.advance(31_000);
    await test.settle();
    const state = await later.state();
    expect(state.items.find((item) => item.id === "arcue:user:arm")).toMatchObject({
      kind: "user",
      text: "Also make the arm longer",
      delivery: "steer",
      comments: [commentId],
      round: 1,
    });
  });

  it("keeps a message given to the running turn as one to send again when Arcue dies before the agent answers", async () => {
    const test = await setupChat({
      prepare: (fake) => {
        fake.onEphemeralTurn = () => undefined;
        fake.onTurn = (script) => {
          script.item({ type: "agentMessage", id: `${script.turnId}-reply`, text: "" }, "started");
        };
        fake.handle("turn/steer", () => new Promise(() => undefined));
      },
    });
    await test.send("Start");
    await test.settle();
    const { commentId } = await test.core.client.execute("comment.create", pinComment(test.assetId));
    const steering = test.send("Also make the arm longer", { itemId: "arcue:user:arm" });
    for (let attempt = 0; attempt < 20 && test.fake().calls("turn/steer").length === 0; attempt++) await test.settle();
    expect(test.fake().calls("turn/steer")).toHaveLength(1);
    const later = await restartChat(test, test, { crash: true });
    void steering.catch(() => undefined);
    test.clock.advance(31_000);
    await test.settle();
    const state = await later.state();
    expect(state.items.find((item) => item.id === "arcue:user:arm")).toMatchObject({
      kind: "user",
      text: "Also make the arm longer",
      comments: [commentId],
      round: 1,
      failed: expect.any(String),
    });
  });

  it("keeps a message that quitting cut off before it reached the agent, to send again", async () => {
    const test = await setupChat({
      prepare: (fake) => fake.handle("thread/start", () => new Promise(() => undefined)),
    });
    await test.send("Make the horns shorter");
    await test.settle();
    test.clock.advance(1_000);
    await test.settle();
    const later = await restartChat(test);
    expect(test.fakes.flatMap((fake) => fake.keptCalls("turn/start"))).toHaveLength(0);
    expect((await later.state()).items).toMatchObject([
      { kind: "model", name: "Hero.fbx" },
      { kind: "user", text: "Make the horns shorter", failed: expect.any(String) },
    ]);
  });

  it("gives each notice an id of its own after Arcue starts again", async () => {
    const test = await setupChat({ prepare: (fake) => (fake.onTurn = () => undefined) });
    await test.send("One");
    await test.settle();
    await test.window.client.execute("chat.stop", { chatId: test.chatId });
    const first = await test.untilIdle();
    expect(shown(first.items)).toEqual(["model", "user:One", "turn", "notice:Stopped."]);

    const later = await restartChat(test);
    await later.state();
    await later.send("Two");
    await test.settle();
    await later.window.client.execute("chat.stop", { chatId: test.chatId });
    const after = await later.untilIdle();
    expect(shown(after.items)).toEqual([
      "model",
      "user:One",
      "turn",
      "notice:Stopped.",
      "user:Two",
      "turn",
      "notice:Stopped.",
    ]);
    expect(new Set(after.items.map((item) => item.id)).size).toBe(after.items.length);
  });

  it("shows the reply to a message sent after a stop that Codex was slow to finish", async () => {
    const turns: { running: TurnScript | null } = { running: null };
    const test = await setupChat({
      prepare: (fake) => {
        fake.onTurn = (turn) => {
          turns.running = turn;
        };
        fake.handle("turn/interrupt", () => ({}));
      },
    });
    await test.send("Start");
    await test.settle();
    await test.window.client.execute("chat.stop", { chatId: test.chatId });
    await test.settle();
    test.clock.advance(15_000);
    await test.untilIdle();
    const fake = test.fake();
    const active = fake.activeTurn;
    expect(active).not.toBeNull();
    fake.handle("turn/start", () => ({ turn: { id: active?.turnId, status: "inProgress", items: [], error: null } }));
    await test.send("Now the tail");
    await test.settle();
    const turn = turns.running;
    turn?.item({ type: "agentMessage", id: "reply-2", text: "I shortened the tail." });
    turn?.complete();
    await test.settle();
    const state = await test.state();
    expect(state.status).toBe("idle");
    expect(state.items.some((item) => item.kind === "agent" && item.text === "I shortened the tail.")).toBe(true);
  });

  it("does not send again a message whose turn Codex started after Arcue stopped waiting", async () => {
    const { records, log } = traces();
    const test = await setupChat({
      log,
      prepare: (fake) => {
        let calls = 0;
        fake.handle("turn/start", (params) => {
          calls++;
          if (calls === 1) return new Promise(() => undefined);
          const turnId = `turn-again-${calls}`;
          void Promise.resolve().then(() => {
            fake.notify("turn/started", {
              threadId: params.threadId,
              turn: { id: turnId, status: "inProgress", items: [] },
            });
            fake.notify("turn/completed", {
              threadId: params.threadId,
              turn: { id: turnId, status: "completed", items: [], error: null, durationMs: 1 },
            });
          });
          return { turn: { id: turnId, status: "inProgress", items: [], error: null } };
        });
      },
    });
    await test.send("Fix the thumb");
    await test.settle();
    test.clock.advance(60_000);
    await test.settle();
    expect(records.map((record) => record.event)).toEqual(["sent", "notice"]);
    expect(records[1]?.text).toContain("didn't answer in time");
    const fake = test.fake();
    const threadId = String((fake.keptCalls("turn/start")[0]?.params as { threadId?: string } | undefined)?.threadId);
    fake.notify("turn/started", { threadId, turn: { id: "turn-late", status: "inProgress", items: [] } });
    fake.notify("item/completed", {
      threadId,
      turnId: "turn-late",
      item: { type: "agentMessage", id: "reply", text: "I fixed the thumb." },
    });
    fake.notify("turn/completed", {
      threadId,
      turn: { id: "turn-late", status: "completed", items: [], error: null, durationMs: 1 },
    });
    const state = await test.untilIdle();
    expect(shown(state.items)).toEqual(["model", "user:Fix the thumb", "agent", "turn"]);
    expect.soft(state.items[1]).not.toHaveProperty("failed");
    const failed = state.items.find((item) => item.kind === "user" && item.failed !== undefined);
    if (failed) await test.window.client.execute("chat.resume", { chatId: test.chatId, itemId: failed.id });
    await test.untilIdle();
    expect(sentTexts(fake)).toEqual(["Fix the thumb"]);
    expect(records.map((record) => record.event)).toEqual(["sent", "notice", "started", "first-text", "turn"]);
    expect(new Set(records.map((record) => record.traceId)).size).toBe(1);
    expect(records[2]).toMatchObject({ thread: threadId, afterMs: 60_000 });
    expect(records[3]?.afterMs).toBe(60_000);
    expect(records[4]).toMatchObject({ outcome: "completed", ms: 60_000 });
  });

  it("takes the next message without waiting for the start reply of a turn that already finished", async () => {
    const { records, log } = traces();
    const test = await setupChat({
      log,
      prepare: (fake) => {
        let first = true;
        fake.beforeAnswer = (method, { threadId }) => {
          if (method !== "turn/start" || !first) return;
          first = false;
          const turn = { id: "turn-early", items: [] };
          fake.notify("turn/started", { threadId, turn: { ...turn, status: "inProgress" } });
          fake.notify("turn/completed", {
            threadId,
            turn: { ...turn, status: "completed", error: null, durationMs: 1 },
          });
          return new Promise(() => undefined);
        };
      },
    });
    await test.send("Fix this");
    await test.settle();
    expect(records.map((record) => record.event)).toEqual(["sent", "started", "turn"]);
    const next = test.send("Go on");
    await test.settle();
    expect(sentTexts(test.fake())).toEqual(["Fix this", "Go on"]);
    test.clock.advance(60_000);
    await next;
    const state = await test.untilIdle();
    expect(state).toMatchObject({ status: "idle", paused: false, queue: [] });
    expect(state.items.find((item) => item.kind === "user")).not.toHaveProperty("failed");
    expect(records.filter((record) => record.event === "turn").map((record) => record.outcome)).toEqual([
      "completed",
      "completed",
    ]);
  });

  it.each(["retry", "close"])("ends an unconfirmed start at its timeout on %s", async (action) => {
    const { records, log } = traces();
    const test = await setupChat({
      log,
      prepare: (fake) => {
        fake.beforeAnswer = (method) => {
          if (method === "turn/start" && fake.keptCalls(method).length === 1) return new Promise(() => undefined);
        };
      },
    });
    const itemId = "arcue:user:thumb";
    await test.send("Fix the thumb", { itemId });
    await test.settle();
    test.clock.advance(60_000);
    await test.settle();
    test.clock.advance(12_000);
    if (action === "retry") {
      await test.window.client.execute("chat.resume", { chatId: test.chatId, itemId });
      await test.untilIdle();
    } else await test.core.shutdown();
    const ends = records.filter((record) => record.event === "turn");
    expect(ends[0]).toMatchObject({ traceId: records[0]?.traceId, ms: 60_000, outcome: "unconfirmed" });
    expect(ends).toHaveLength(action === "retry" ? 2 : 1);
    if (action === "retry") {
      expect(ends[1]?.traceId).not.toBe(ends[0]?.traceId);
      expect(ends[1]?.outcome).toBe("completed");
    }
  });
});
