import type { TurnScript } from "@arcue/agents/testing";
import { describe, expect, it, vi } from "vitest";
import { newChatId, pump, setupChat } from "./chat-test-support";

const described = vi.hoisted(() => ({ models: 0, views: 0 }));
vi.mock("./chat-context", async (original) => {
  const actual = await original<typeof import("./chat-context")>();
  return {
    ...actual,
    sceneFacts: (...args: Parameters<typeof actual.sceneFacts>) => {
      described.models++;
      return actual.sceneFacts(...args);
    },
    describeScreen: (...args: Parameters<typeof actual.describeScreen>) => {
      described.views++;
      return actual.describeScreen(...args);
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
    await test.settle();
    const state = await test.state();
    expect(state.items.at(-1)).toMatchObject({ text: "x".repeat(500) });
    expect(Math.max(described.models, described.views)).toBeLessThan(5);
  });
});

describe("the versions of a chat's changes", () => {
  /** How many times a list of versions skips one, each of which makes a window read the whole chat again. */
  const gaps = (versions: readonly number[]) => versions.slice(1).filter((v, i) => v > (versions[i] ?? 0) + 1).length;

  it("batches each concurrent stream at 100 ms and flushes the last fragment as the turn ends", async () => {
    const turns: TurnScript[] = [];
    const test = await setupChat({
      prepare: (fake) => {
        fake.onEphemeralTurn = () => undefined;
        fake.onTurn = (turn) => {
          turns.push(turn);
          turn.item({ type: "agentMessage", id: "reply", text: "" }, "started");
        };
      },
    });
    const other = newChatId();
    const received = new Map<string, { versions: number[]; batches: string[] }>();
    for (const id of [test.chatId, other]) received.set(id, { versions: [], batches: [] });
    test.window.client.subscribe("chat.changed", ({ chatId, version, changes }) => {
      const stream = received.get(chatId);
      if (!stream) return;
      stream.versions.push(version);
      for (const change of changes) if (change.type === "append") stream.batches.push(change.text);
    });
    await Promise.all([test.send("A"), test.send("B", { chatId: other })]);
    await test.settle();
    expect(turns).toHaveLength(2);
    const count = 10;
    for (let i = 0; i < count; i++) {
      for (const turn of turns) turn.delta("reply", `${turn.turnId}:`);
      await test.settle();
      test.clock.advance(99);
      for (const turn of turns) turn.delta("reply", `${i} `);
      await test.settle();
      for (const stream of received.values()) expect(stream.batches).toHaveLength(i);
      test.clock.advance(1);
      await test.settle();
      for (const stream of received.values()) expect(stream.batches).toHaveLength(i + 1);
    }
    for (const turn of turns) {
      turn.delta("reply", "end");
      turn.complete();
    }
    await test.settle();
    for (const [chatId, stream] of received) {
      expect(stream.batches).toHaveLength(count + 1);
      expect(stream.versions).toEqual(stream.versions.map((_, i) => i + 1));
      const state = await test.state(chatId);
      expect(state.status).toBe("idle");
      expect(state.items.filter((item) => item.kind === "agent")).toMatchObject([{ text: stream.batches.join("") }]);
    }
    test.clock.advance(100);
    await test.settle();
    expect([...received.values()].map(({ batches }) => batches)).toEqual(
      expect.arrayContaining(
        turns.map((turn) => [...Array.from({ length: count }, (_, i) => `${turn.turnId}:${i} `), "end"]),
      ),
    );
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
