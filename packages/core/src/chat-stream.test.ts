import type { TurnScript } from "@arcue/agents/testing";
import { describe, expect, it, vi } from "vitest";
import { newChatId, pump, setupChat } from "./chat-test-support";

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

describe("the versions of a chat's changes", () => {
  /** How many times a list of versions skips one, each of which makes a window read the whole chat again. */
  const gaps = (versions: readonly number[]) => versions.slice(1).filter((v, i) => v > (versions[i] ?? 0) + 1).length;

  it("number each chat's batches one after another while another chat streams", async () => {
    const test = await setupChat({
      prepare: (fake) => {
        fake.onEphemeralTurn = () => undefined;
        fake.onTurn = (script) => {
          script.item({ type: "agentMessage", id: `${script.turnId}-reply`, text: "" }, "started");
          let n = 0;
          const tick = () => {
            if (n++ > 20) return script.complete();
            script.delta(`${script.turnId}-reply`, `${n} `);
            setTimeout(tick, 0);
          };
          tick();
        };
      },
    });
    const other = newChatId();
    const versions = new Map<string, number[]>();
    test.window.client.subscribe("chat.changed", (event) => {
      versions.set(event.chatId, [...(versions.get(event.chatId) ?? []), event.version]);
    });
    await Promise.all([test.send("A"), test.send("B", { chatId: other })]);
    for (let i = 0; i < 40; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      test.clock.advance(50);
      await test.settle();
    }
    const mine = versions.get(test.chatId) ?? [];
    const theirs = versions.get(other) ?? [];
    expect(mine.length).toBeGreaterThan(5);
    expect(theirs.length).toBeGreaterThan(5);
    expect(mine[0]).toBe(1);
    expect(gaps(mine)).toBe(0);
    expect(gaps(theirs)).toBe(0);
  });

  it("number one chat's batches without gaps while another chat's reply streams word by word", async () => {
    const turns: TurnScript[] = [];
    const test = await setupChat({
      prepare: (fake) => {
        fake.onEphemeralTurn = () => undefined;
        fake.onTurn = (turn) => {
          turns.push(turn);
        };
      },
    });
    const other = newChatId();
    const versions = new Map<string, number[]>();
    test.window.client.subscribe("chat.changed", ({ chatId, version }) => {
      versions.set(chatId, [...(versions.get(chatId) ?? []), version]);
    });
    await test.send("One");
    await pump(test, 100, 5);
    await test.send("Two", { chatId: other });
    await pump(test, 100, 5);
    expect(turns).toHaveLength(2);
    for (let i = 0; i < 5; i++) {
      for (const turn of turns) turn.delta(`${turn.turnId}-reply`, `w${i} `);
      await pump(test, 100, 2);
    }
    const a = versions.get(test.chatId) ?? [];
    expect(a.length).toBeGreaterThan(5);
    expect(gaps(a)).toBe(0);
    expect(gaps(versions.get(other) ?? [])).toBe(0);
  });

  it("go on from where windows are when a chat the core let go of opens again", async () => {
    const test = await setupChat();
    const versions: number[] = [];
    test.window.client.subscribe("chat.changed", ({ chatId, version }) => {
      if (chatId === test.chatId) versions.push(version);
    });
    await test.send("One");
    await test.untilIdle();
    const shown = (await test.state()).version;
    await test.window.client.execute("chat.delete", { chatId: test.chatId });
    await test.window.client.execute("chat.restore", { chatId: test.chatId });
    expect((await test.state()).version).toBeGreaterThanOrEqual(shown);
    await test.send("Two");
    await test.untilIdle();
    expect(gaps(versions)).toBe(0);
    expect(versions.at(-1)).toBe((await test.state()).version);
  });
});
