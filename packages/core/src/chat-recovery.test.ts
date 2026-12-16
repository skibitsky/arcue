import type { TurnScript } from "@arcue/agents/testing";
import { expect, it } from "vitest";
import { DRIVER_STALE_MS } from "./chat";
import { secondChatCore, setupChat, storedChat, userTexts } from "./chat-test-support";
import { ManualClock } from "./manual-clock";

it("keeps a stopped chat idle when its stale driver wakes before anyone opens the chat", async () => {
  const turns: TurnScript[] = [];
  const test = await setupChat({
    prepare: (fake) => {
      fake.onTurn = (turn) => {
        turns.push(turn);
      };
    },
  });
  const db = test.sql();
  const driverClock = new ManualClock(test.clock.now());
  const driver = await secondChatCore(test, { wrap: (platform) => ({ ...platform, clock: driverClock }) });
  await driver.send("Check the walk");
  await test.settle();
  const [turn] = turns;
  if (!turn) throw new Error("No running turn.");
  const listed = async () => (await test.window.client.query("chat.list", {})).chats[0];
  expect(await listed()).toMatchObject({ status: "working" });
  test.clock.advance(DRIVER_STALE_MS + 1_000);
  await test.settle();
  const settled = storedChat(db, test.chatId);
  expect(settled?.row).toMatchObject({ status: "idle", driver: null });
  expect(await listed()).toMatchObject({ status: "idle" });
  driverClock.sleep(DRIVER_STALE_MS + 1_000);
  turn.item({ type: "agentMessage", id: "reply", text: "" }, "started");
  turn.delta("reply", "Late progress");
  await test.settle();
  driverClock.advance(3_000);
  await test.settle();
  expect(storedChat(db, test.chatId)).toEqual(settled);
  expect((await test.state()).items).toContainEqual(
    expect.objectContaining({ kind: "notice", text: "Stopped before it finished." }),
  );
  await test.send("Go on");
  await test.settle();
  const next = turns[1];
  if (!next) throw new Error("No replacement turn.");
  turn.complete();
  next.complete();
  const after = await test.untilIdle();
  expect(userTexts(after.items)).toEqual(["Check the walk", "Go on"]);
  expect(after.items.filter((item) => item.kind === "agent")).toHaveLength(0);
  expect((await driver.state()).items).toEqual(after.items);
});
