import { CodexProvider } from "@arcue/agents";
import { FakeCodex, FakeRpcError } from "@arcue/agents/testing";
import type { ChatState } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import type { AgentHost } from "./platform";
import { HERO_REVIEW, heroFiles, openAsset, pinComment, startTestCore, type TestCore } from "./test-support";

interface ChatTest extends TestCore {
  assetId: string;
  fakes: FakeCodex[];
  fake(): FakeCodex;
  state(assetId?: string): Promise<ChatState>;
  settle(): Promise<void>;
}

async function setup(prepare?: (fake: FakeCodex) => void): Promise<ChatTest> {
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
          prepare?.(fake);
          fakes.push(fake);
          return { channel: fake.channel };
        },
      }),
    ],
  };
  const settings = { "/app-data/settings.json": JSON.stringify({ agents: { codex: { connected: true } } }) };
  const test = await startTestCore({ ...heroFiles(), ...settings }, { agents });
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
    state: (id = assetId) => test.window.client.query("chat.get", { assetId: id }),
    settle,
  };
}

async function untilIdleOf(test: ChatTest, assetId: string): Promise<ChatState> {
  for (let attempt = 0; attempt < 20; attempt++) {
    await test.settle();
    test.clock.advance(100);
    const state = await test.state(assetId);
    if (state.status === "idle" && !state.loading) return state;
  }
  throw new Error("The chat did not go idle.");
}

describe("chat races", () => {
  it("keeps a message that was still on its way to Codex when the model closed, as one to send again", async () => {
    let release: (() => void) | null = null;
    const test = await setup((fake) =>
      fake.handle(
        "thread/start",
        () =>
          new Promise((resolve) => {
            release = () => resolve({ thread: { id: "thread-9", turns: [] }, sandbox: { type: "workspaceWrite" } });
          }),
      ),
    );
    const { assetId } = test;
    await expect(
      test.window.client.execute("chat.send", { assetId, text: "Go", itemId: "arcue:user:go" }),
    ).resolves.toEqual({ delivered: "turn" });
    for (let attempt = 0; attempt < 20 && release === null; attempt++) await test.settle();
    expect(release).not.toBeNull();
    await test.window.client.execute("asset.close", { assetId });
    (release as unknown as () => void)();
    await test.settle();
    expect(test.fake().keptCalls("turn/start")).toHaveLength(0);

    const saved = JSON.parse(await test.platform.readText(`${HERO_REVIEW}/chat.json`));
    const reopened = await openAsset(test);
    const state = await untilIdleOf(test, reopened);
    expect({ saved: { running: saved.running, queue: saved.queue }, items: state.items }).toMatchObject({
      saved: { queue: [{ itemId: "arcue:user:go" }] },
      items: [{ kind: "user", id: "arcue:user:go", failed: expect.any(String) }],
    });
  });

  it("keeps saving a chat opened again while the closed chat's message was still on its way to Codex", async () => {
    let release: (() => void) | null = null;
    const test = await setup((fake) =>
      fake.handle(
        "thread/start",
        () =>
          new Promise((resolve) => {
            release = () => resolve({ thread: { id: "thread-9", turns: [] }, sandbox: { type: "workspaceWrite" } });
          }),
      ),
    );
    const { assetId } = test;
    await test.window.client.execute("chat.send", { assetId, text: "Go", itemId: "arcue:user:go" });
    for (let attempt = 0; attempt < 20 && release === null; attempt++) await test.settle();
    expect(release).not.toBeNull();
    await test.window.client.execute("asset.close", { assetId });
    await test.settle();
    const reopened = await openAsset(test);
    expect((await untilIdleOf(test, reopened)).items).toMatchObject([
      { id: "arcue:user:go", failed: expect.any(String) },
    ]);
    (release as unknown as () => void)();
    await test.settle();
    await test.window.client.execute("chat.unqueue", { assetId: reopened, id: "arcue:user:go" });
    await test.settle();
    expect((await test.state(reopened)).frozen).toBeNull();
    await expect(test.platform.exists(`${HERO_REVIEW}/chat.json`)).resolves.toBe(false);
  });

  it("shows a message once when Codex never took it into the turn it steered, and the next turn carries it", async () => {
    let finish: () => void = () => undefined;
    const test = await setup((fake) => {
      fake.steerArrives = false;
      fake.onEphemeralTurn = () => undefined;
      fake.onTurn = (turn) => {
        finish = () => turn.complete();
      };
    });
    const { assetId } = test;
    await test.window.client.execute("chat.send", { assetId, text: "Start" });
    await test.settle();
    expect(
      await test.window.client.execute("chat.send", { assetId, text: "Also the tail", itemId: "arcue:user:tail" }),
    ).toEqual({ delivered: "steer" });
    finish();
    await test.settle();
    expect(test.fake().keptCalls("turn/start")).toHaveLength(2);
    const users = (await test.state()).items.filter((item) => item.kind === "user").map((item) => item.text);
    expect(users).toEqual(["Start", "Also the tail"]);
  });

  it("names a new chat started while the earlier chat's name was still coming", async () => {
    const namings: (() => void)[] = [];
    const test = await setup((fake) => {
      fake.onEphemeralTurn = (turn) => {
        namings.push(() => {
          turn.item({ type: "agentMessage", id: `${turn.turnId}-name`, text: "A name" });
          turn.complete();
        });
      };
    });
    const { assetId } = test;
    await test.window.client.execute("chat.send", { assetId, text: "One" });
    await untilIdleOf(test, assetId);
    await test.window.client.execute("chat.clear", { assetId });
    await test.window.client.execute("chat.send", { assetId, text: "Two" });
    await untilIdleOf(test, assetId);
    for (const name of namings.splice(0)) name();
    await test.settle();
    for (const name of namings.splice(0)) name();
    await test.settle();
    expect((await test.state()).title).toBe("A name");
  });
});

describe("clearing the chat", () => {
  it("starts the next conversation afresh after a queued message was removed while the chat was cleared", async () => {
    const test = await setup((fake) => {
      fake.onEphemeralTurn = () => undefined;
    });
    const { assetId } = test;
    let hold = true;
    await test.window.client.execute("chat.send", { assetId, text: "Start" });
    await test.settle();
    test.fake().onTurn = (turn) => {
      if (!hold) turn.complete();
    };
    await untilIdleOf(test, assetId);
    await test.window.client.execute("chat.send", { assetId, text: "Again" });
    await test.settle();
    await test.window.client.execute("chat.send", { assetId, text: "Later", when: "queue" });
    await test.window.client.execute("chat.stop", { assetId });
    await test.settle();
    hold = false;
    const [queued] = (await test.state()).queue;
    const clearing = test.window.client.execute("chat.clear", { assetId });
    for (let index = 0; index < 10; index++) await Promise.resolve();
    await test.window.client.execute("chat.unqueue", { assetId, id: queued?.id ?? "" });
    await clearing;
    await test.settle();
    expect((await test.state()).items).toEqual([]);
    await test.window.client.execute("asset.close", { assetId });
    await test.settle();
    const reopened = await openAsset(test);
    const state = await untilIdleOf(test, reopened);
    await test.window.client.execute("chat.send", { assetId: reopened, text: "Fresh start" });
    await untilIdleOf(test, reopened);
    expect({ items: state.items.length, resumed: test.fake().keptCalls("thread/resume").length }).toEqual({
      items: 0,
      resumed: 0,
    });
  });
});

describe("clearing the chat while a message waits", () => {
  it("keeps a message whose comments were already sent as a round, to send in the new conversation", async () => {
    let refuse = true;
    const test = await setup((fake) => {
      fake.refuseTurn = () => (refuse ? new FakeRpcError(-32600, "refused") : null);
    });
    const { assetId } = test;
    await test.core.client.execute("comment.create", pinComment(assetId, "The thumb bends outward."));
    await test.window.client.execute("chat.send", { assetId, text: "Fix", itemId: "arcue:user:fix" });
    await untilIdleOf(test, assetId);
    await expect(test.window.client.execute("chat.unqueue", { assetId, id: "arcue:user:fix" })).rejects.toThrow(
      "already saved as sent",
    );
    await test.window.client.execute("chat.clear", { assetId });
    const cleared = await test.state();
    expect(cleared.items).toMatchObject([{ id: "arcue:user:fix", round: 1, failed: expect.any(String) }]);
    expect(cleared.paused).toBe(true);
    refuse = false;
    await test.window.client.execute("chat.resume", { assetId, itemId: "arcue:user:fix" });
    await untilIdleOf(test, assetId);
    const starts = test.fake().keptCalls("turn/start");
    expect(starts.at(-1)?.params).toMatchObject({ clientUserMessageId: "arcue:round-1" });
    expect(test.fake().keptCalls("thread/start")).toHaveLength(2);
    const review = await test.window.client.query("review.get", { assetId });
    expect(review.rounds.map((round) => round.number)).toEqual([1]);
  });
});

describe("the queue", () => {
  it("never starts a turn for a queued message left with no text and no comments", async () => {
    const finishes: (() => void)[] = [];
    const test = await setup((fake) => {
      fake.onEphemeralTurn = () => undefined;
      fake.onTurn = (turn) => {
        finishes.push(() => turn.complete());
      };
    });
    const { assetId } = test;
    await test.window.client.execute("chat.send", { assetId, text: "Start" });
    await test.settle();
    await test.core.client.execute("comment.create", pinComment(assetId));
    await test.window.client.execute("chat.send", { assetId, text: "Also the tail", when: "queue" });
    await test.window.client.execute("chat.send", { assetId, text: "", when: "queue" });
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
    expect({ queue: state.queue, users: state.items.filter((item) => item.kind === "user").length }).toEqual({
      queue: [],
      users: 2,
    });
  });
});

describe("closing the model while a round saves", () => {
  it("keeps the comments of a message whose model closed while its round was saving", async () => {
    const test = await setup((fake) => {
      fake.onEphemeralTurn = () => undefined;
    });
    const { assetId } = test;
    await test.window.client.execute("agent.check", { provider: "codex" });
    await test.settle();
    await test.core.client.execute("comment.create", pinComment(assetId));
    let release: (() => void) | null = null;
    test.platform.beforeWrite = (path) => {
      if (!path.includes("/rounds/") || release !== null) return;
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    };
    await test.window.client.execute("chat.send", { assetId, text: "Fix", itemId: "arcue:user:fix" });
    for (let attempt = 0; attempt < 200 && release === null; attempt++) await Promise.resolve();
    expect(release).not.toBeNull();
    const closing = test.window.client.execute("asset.close", { assetId });
    for (let index = 0; index < 5; index++) await Promise.resolve();
    (release as unknown as () => void)();
    await closing;
    await test.settle();
    expect(test.fake().keptCalls("turn/start")).toHaveLength(0);
    const reopened = await openAsset(test);
    const state = await untilIdleOf(test, reopened);
    const review = await test.window.client.query("review.get", { assetId: reopened });
    expect(review.rounds.map((round) => round.comments.length)).toEqual([1]);
    expect(state.items.find((item) => item.id === "arcue:user:fix")).toMatchObject({ failed: expect.any(String) });
  });
});
