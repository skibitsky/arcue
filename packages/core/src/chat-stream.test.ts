import { CodexProvider } from "@arcue/agents";
import { FakeCodex } from "@arcue/agents/testing";
import { describe, expect, it, vi } from "vitest";
import type { AgentHost } from "./platform";
import { heroFiles, openAsset, startTestCore } from "./test-support";

const described = vi.hoisted(() => ({ models: 0, views: 0 }));
vi.mock("./chat-context", async (original) => {
  const actual = await original<typeof import("./chat-context")>();
  return {
    ...actual,
    describeModel: (...args: Parameters<typeof actual.describeModel>) => {
      described.models++;
      return actual.describeModel(...args);
    },
    describeView: (...args: Parameters<typeof actual.describeView>) => {
      described.views++;
      return actual.describeView(...args);
    },
  };
});

describe("a streaming reply", () => {
  it("describes the model and the view a few times at most, however many pieces the reply comes in", async () => {
    const agents: AgentHost = {
      createProviders: ({ clock, log }) => [
        new CodexProvider({
          clock,
          log,
          clientVersion: "0.2.0",
          start: async () => {
            const fake = new FakeCodex();
            fake.signedIn = true;
            fake.onEphemeralTurn = () => undefined;
            fake.onTurn = (turn) => {
              turn.item({ type: "agentMessage", id: "m", text: "" }, "started");
              for (let index = 0; index < 500; index++) turn.delta("m", "x");
            };
            return { channel: fake.channel };
          },
        }),
      ],
    };
    const settings = { "/app-data/settings.json": JSON.stringify({ agents: { codex: { connected: true } } }) };
    const test = await startTestCore({ ...heroFiles(), ...settings }, { agents });
    const assetId = await openAsset(test);
    await test.window.client.query("chat.get", { assetId });
    await test.core.idle();
    await test.window.client.execute("chat.send", { assetId, text: "go" });
    for (let round = 0; round < 3; round++) {
      for (let index = 0; index < 60; index++) await Promise.resolve();
      await test.core.idle();
    }
    const state = await test.window.client.query("chat.get", { assetId });
    expect(state.items.at(-1)).toMatchObject({ text: "x".repeat(500) });
    expect(Math.max(described.models, described.views)).toBeLessThan(5);
  });
});
