import type { TurnScript } from "@arcue/agents/testing";
import { describe, expect, it } from "vitest";
import { blockItems, newChatId, pump, restartChat, setupChat, storedChat, userTexts } from "./chat-test-support";

describe("chats in the database", () => {
  it("writes a finished turn and the head after it together, and tries a write the database refused again", async () => {
    const test = await setupChat();
    let refused = 0;
    test.platform.failSql = (sql, actor) => {
      if (actor !== "core-1" || !sql.startsWith("INSERT INTO chat_block") || refused >= 2) return false;
      refused++;
      return true;
    };
    await test.send("One");
    await test.untilIdle();
    await pump(test, 1_000, 10);
    await test.settle();
    expect(refused).toBe(2);
    const stored = storedChat(test.sql(), test.chatId);
    expect(stored?.blocks).toHaveLength(1);
    expect(stored?.head).toMatchObject({ queue: [], items: [] });
    expect(userTexts(stored?.blocks.flat() ?? [])).toEqual(["One"]);
    expect(test.errors).toEqual([]);
  });

  it("writes a reply as it streams every couple of seconds, not for each word", async () => {
    let script: TurnScript | null = null;
    const test = await setupChat({
      prepare: (fake) => {
        fake.onEphemeralTurn = () => undefined;
        fake.onTurn = (turn) => {
          script = turn;
          turn.item({ type: "agentMessage", id: `${turn.turnId}-reply`, text: "" }, "started");
        };
      },
    });
    await test.send("Tell me");
    await test.settle();
    let writes = 0;
    test.platform.failSql = (sql, actor) => {
      if (actor === "core-1" && sql.startsWith("UPDATE chat SET head")) writes++;
      return false;
    };
    const turn = script as TurnScript | null;
    for (let word = 0; word < 100; word++) {
      turn?.delta(`${turn.turnId}-reply`, `word${word} `);
      test.clock.advance(100);
      await test.settle();
    }
    expect(writes).toBeGreaterThanOrEqual(4);
    expect(writes).toBeLessThanOrEqual(6);
    const saved = storedChat(test.sql(), test.chatId)?.head.items.at(-1);
    expect(saved).toMatchObject({ kind: "agent", text: expect.stringContaining("word75 ") });
  });

  it("reminds the agent of a cut-off reply with the next message, however often Arcue started before it", async () => {
    let hold = true;
    const test = await setupChat({
      prepare: (fake) => {
        fake.onTurn = (turn) => {
          if (!hold) return turn.complete();
          turn.item({ type: "agentMessage", id: `${turn.turnId}-reply`, text: "" }, "started");
          turn.delta(`${turn.turnId}-reply`, "Basalt is volcanic.");
          return new Promise(() => undefined);
        };
      },
    });
    await test.send("Facts");
    await pump(test, 1_000, 3);
    hold = false;
    const first = await restartChat(test);
    await first.state();
    await test.settle();
    const second = await restartChat(test, first);
    await second.state();
    await second.send("Go on");
    await second.untilIdle();
    const sent = test.fake().keptCalls("turn/start").at(-1)?.params as { input: { text?: string }[] };
    expect(sent.input.map((part) => part.text ?? "").join("\n")).toContain("It had said:\nBasalt is volcanic.");
    expect(blockItems(test.sql(), test.chatId).map((item) => (item.kind === "notice" ? item.text : item.kind))).toEqual(
      ["model", "user", "agent", "Stopped before it finished.", "user", "turn"],
    );
  });

  it("puts away chats no window used for a while, and reads them again when one does", async () => {
    let hold = true;
    const test = await setupChat({
      prepare: (fake) => {
        fake.onTurn = (turn) => {
          if (!hold) turn.complete();
        };
      },
    });
    await test.send("Keep working");
    await test.settle();
    hold = false;
    const others = Array.from({ length: 55 }, () => newChatId());
    for (const [index, chatId] of others.entries()) {
      await test.send(`Chat ${index}`, { chatId });
      await test.untilIdle(chatId);
    }
    expect((await test.state()).status).toBe("working");
    expect(test.fake().calls("turn/interrupt")).toHaveLength(0);
    const first = await test.state(others[0]);
    expect(userTexts(first.items)).toEqual(["Chat 0"]);
    await test.send("Again", { chatId: others[0] });
    expect(userTexts((await test.untilIdle(others[0])).items)).toEqual(["Chat 0", "Again"]);
    const thread = storedChat(test.sql(), others[0] ?? "")?.row.agent_thread;
    expect(
      test
        .fake()
        .calls("thread/resume")
        .map((call) => call.params),
    ).toEqual([expect.objectContaining({ threadId: thread })]);
  });
});
