import { describe, expect, it, vi } from "vitest";
import { setupChat } from "./chat-test-support";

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
    const test = await setupChat({
      prepare: (fake) => {
        fake.onEphemeralTurn = () => undefined;
        fake.onTurn = (turn) => {
          turn.item({ type: "agentMessage", id: "m", text: "" }, "started");
          for (let index = 0; index < 500; index++) turn.delta("m", "x");
        };
      },
    });
    await test.state();
    await test.core.idle();
    await test.send("go");
    for (let round = 0; round < 3; round++) {
      for (let index = 0; index < 60; index++) await Promise.resolve();
      await test.core.idle();
    }
    const state = await test.state();
    expect(state.items.at(-1)).toMatchObject({ text: "x".repeat(500) });
    expect(Math.max(described.models, described.views)).toBeLessThan(5);
  });
});
