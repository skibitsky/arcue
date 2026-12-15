import { CodexProvider } from "@arcue/agents";
import { FakeCodex } from "@arcue/agents/testing";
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
