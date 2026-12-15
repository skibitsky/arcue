import { CodexProvider } from "@arcue/agents";
import { FakeCodex, FakeRpcError, type TurnScript } from "@arcue/agents/testing";
import type { ChatItem, ChatState } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import type { AgentHost } from "./platform";
import { HERO, heroFiles, openAsset, startSecondCore, startTestCore, type TestCore } from "./test-support";

interface ChatTest extends TestCore {
  assetId: string;
  fakes: FakeCodex[];
  fake(): FakeCodex;
  state(): Promise<ChatState>;
  settle(): Promise<void>;
}

async function setup(prepare: (fake: FakeCodex) => void = () => undefined): Promise<ChatTest> {
  const fakes: FakeCodex[] = [];
  const agents: AgentHost = {
    createProviders: ({ clock, log }) => [
      new CodexProvider({
        clock,
        log,
        clientVersion: "0.2.0",
        start: async () => {
          const fake = new FakeCodex();
          fake.signedIn = true;
          prepare(fake);
          fakes.push(fake);
          return { channel: fake.channel };
        },
      }),
    ],
  };
  const test = await startTestCore(
    { ...heroFiles(), "/app-data/settings.json": JSON.stringify({ agents: { codex: { connected: true } } }) },
    { agents },
  );
  const assetId = await openAsset(test);
  const settle = async () => {
    for (let index = 0; index < 30; index++) await Promise.resolve();
    await test.core.idle();
    for (let index = 0; index < 30; index++) await Promise.resolve();
  };
  return {
    ...test,
    assetId,
    fakes,
    fake: () => {
      const last = fakes.at(-1);
      if (!last) throw new Error("Codex has not started.");
      return last;
    },
    state: () => test.window.client.query("chat.get", { assetId }),
    settle,
  };
}

async function untilIdle(test: ChatTest): Promise<ChatState> {
  for (let attempt = 0; attempt < 20; attempt++) {
    await test.settle();
    test.clock.advance(100);
    const state = await test.state();
    if (state.status === "idle" && !state.loading) return state;
  }
  throw new Error(`The chat did not go idle: ${JSON.stringify(await test.state())}`);
}

function sentTexts(fake: FakeCodex): string[] {
  return fake
    .keptCalls("turn/start")
    .map((call) => (call.params as { input: { text?: string }[] }).input[0]?.text ?? "");
}

const shown = (items: readonly ChatItem[]) =>
  items.map((item) =>
    item.kind === "notice" ? `notice:${item.text}` : item.kind === "user" ? `user:${item.text}` : item.kind,
  );

describe("chat and agent stay in sync", () => {
  it("gives the agent a steer that raced the end of its turn only once", async () => {
    const turns: { running: TurnScript | null } = { running: null };
    const test = await setup((fake) => {
      fake.onTurn = (turn) => {
        turns.running = turn;
      };
      fake.handle("turn/steer", (params) => {
        turns.running?.complete();
        throw new FakeRpcError(-32600, `expected active turn id ${String(params.expectedTurnId)}`);
      });
    });
    const { assetId } = test;
    await test.window.client.execute("chat.send", { assetId, text: "Start" });
    await test.settle();
    expect((await test.state()).status).toBe("working");
    await test.window.client.execute("chat.send", { assetId, text: "Also fix the tail" });
    await test.settle();
    for (let attempt = 0; attempt < 5; attempt++) {
      const turn = turns.running;
      turns.running = null;
      turn?.complete();
      await test.settle();
    }
    expect(sentTexts(test.fake())).toEqual(["Start", "Also fix the tail"]);
  });

  it("keeps a message that closing the model cut off before it reached the agent, to send again", async () => {
    const test = await setup((fake) => fake.handle("thread/start", () => new Promise(() => undefined)));
    const { assetId } = test;
    await test.window.client.execute("chat.send", { assetId, text: "Make the horns shorter" });
    await test.settle();
    test.clock.advance(1_000);
    await test.settle();
    await test.window.client.execute("asset.close", { assetId });
    await test.settle();
    expect(test.fake().keptCalls("turn/start")).toHaveLength(0);

    const reopened = await openAsset(test);
    await test.window.client.query("chat.get", { assetId: reopened });
    await test.settle();
    const state = await test.window.client.query("chat.get", { assetId: reopened });
    expect(state.items).toMatchObject([{ kind: "user", text: "Make the horns shorter", failed: expect.any(String) }]);
  });

  it("gives each notice an id of its own after Arcue starts again", async () => {
    const test = await setup((fake) => {
      fake.threads.set("thread-1", []);
      fake.onTurn = () => undefined;
    });
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "One" });
    await test.settle();
    await test.window.client.execute("chat.stop", { assetId: test.assetId });
    const first = await untilIdle(test);
    expect(shown(first.items)).toEqual(["user:One", "turn", "notice:Stopped."]);
    await test.core.shutdown();

    const second = await startSecondCore(test);
    const { assetId } = await second.window.client.execute("asset.open", { path: HERO });
    await second.core.idle();
    await second.window.client.query("chat.get", { assetId });
    await test.settle();
    await second.window.client.execute("chat.send", { assetId, text: "Two" });
    await test.settle();
    await second.core.idle();
    await test.settle();
    await second.window.client.execute("chat.stop", { assetId });
    for (let index = 0; index < 5; index++) {
      await test.settle();
      await second.core.idle();
      test.clock.advance(100);
    }
    const after = await second.window.client.query("chat.get", { assetId });
    expect(shown(after.items)).toEqual(["user:One", "turn", "notice:Stopped.", "user:Two", "turn", "notice:Stopped."]);
    expect(new Set(after.items.map((item) => item.id)).size).toBe(after.items.length);
  });

  it("shows the reply to a message sent after a stop that Codex was slow to finish", async () => {
    const turns: { running: TurnScript | null } = { running: null };
    const test = await setup((fake) => {
      fake.onTurn = (turn) => {
        turns.running = turn;
      };
      fake.handle("turn/interrupt", () => ({}));
    });
    const { assetId } = test;
    await test.window.client.execute("chat.send", { assetId, text: "Start" });
    await test.settle();
    await test.window.client.execute("chat.stop", { assetId });
    await test.settle();
    test.clock.advance(15_000);
    await untilIdle(test);
    const fake = test.fake();
    const active = fake.activeTurn;
    expect(active).not.toBeNull();
    fake.handle("turn/start", () => ({ turn: { id: active?.turnId, status: "inProgress", items: [], error: null } }));
    await test.window.client.execute("chat.send", { assetId, text: "Now the tail" });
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
    const test = await setup((fake) => {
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
    });
    const { assetId } = test;
    await test.window.client.execute("chat.send", { assetId, text: "Fix the thumb" });
    await test.settle();
    test.clock.advance(60_000);
    await test.settle();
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
    const state = await untilIdle(test);
    expect(shown(state.items)).toEqual(["user:Fix the thumb", "agent", "turn"]);
    expect.soft(state.items[0]).not.toHaveProperty("failed");
    const failed = state.items.find((item) => item.kind === "user" && item.failed !== undefined);
    if (failed) await test.window.client.execute("chat.resume", { assetId, itemId: failed.id });
    await untilIdle(test);
    expect(sentTexts(fake)).toEqual(["Fix the thumb"]);
  });
});
