import { expect, it } from "vitest";
import { DRIVER_STALE_MS } from "./chat";
import { restartChat, setupChat, storedChat, userTexts } from "./chat-test-support";
import { pinComment } from "./test-support";

it("refuses a text follow-up when writing its pending delivery fails", async () => {
  const test = await setupChat({ prepare: (fake) => (fake.onTurn = () => undefined) });
  await test.send("Start");
  await test.settle();
  let writes = 0;
  test.platform.failSql = (sql) => sql.startsWith("UPDATE chat SET head") && ++writes === 2;
  const itemId = "arcue:user:extra";
  await expect(test.send("Also this", { itemId })).rejects.toThrow("Arcue couldn't save this chat.");
  expect(test.fake().keptCalls("turn/steer")).toEqual([]);
  expect(userTexts((await test.state()).items)).toEqual(["Start"]);
  test.platform.failSql = null;
  await expect(test.send("Also this", { itemId })).resolves.toEqual({ delivered: "steer" });
  expect(test.fake().keptCalls("turn/steer")).toHaveLength(1);
  expect(userTexts((await test.state()).items)).toEqual(["Start", "Also this"]);
});

it("keeps a follow-up when the chat cannot save its round before the running agent takes it", async () => {
  let resumed = false;
  const test = await setupChat({
    prepare: (fake) => {
      fake.onTurn = (turn) => {
        if (resumed) turn.complete();
      };
    },
  });
  await test.send("Start");
  await test.settle();
  const { commentId } = await test.core.client.execute("comment.create", pinComment(test.assetId));
  test.platform.beforeWrite = (path) => {
    if (path.includes("/rounds/")) test.platform.failSql = (sql) => sql.startsWith("UPDATE chat SET head");
  };
  const itemId = "arcue:user:fix";
  const sent = await test.send("Fix this", { itemId });
  expect(test.fake().keptCalls("turn/steer")).toEqual([]);
  expect(sent).toEqual({ delivered: "queue" });
  const waiting = await test.state();
  expect(waiting).toMatchObject({
    status: "working",
    paused: true,
    queue: [{ text: "Fix this", held: true }],
  });
  expect(waiting.items.at(-1)).toMatchObject({
    kind: "notice",
    tone: "error",
    text: "Arcue couldn't save this chat. Try again.",
  });
  await expect(
    test.window.client.execute("chat.unqueue", { chatId: test.chatId, id: waiting.queue[0]?.id ?? "" }),
  ).rejects.toThrow("Send it instead");
  test.platform.beforeWrite = null;
  test.platform.failSql = null;
  test.clock.advance(10_000);
  await test.settle();
  expect(storedChat(test.sql(), test.chatId)?.head.queue).toMatchObject([
    { sentAs: itemId, text: "Fix this", round: 1, comments: [commentId] },
  ]);
  const later = await restartChat(test, test, { crash: true });
  test.clock.advance(DRIVER_STALE_MS + 1_000);
  await test.settle();
  expect(await later.state()).toMatchObject({
    status: "idle",
    paused: true,
    queue: [{ text: "Fix this", held: true }],
  });
  await expect(later.send("Fix this", { itemId })).resolves.toEqual({ delivered: "queue" });
  resumed = true;
  await later.window.client.execute("chat.resume", { chatId: test.chatId });
  const done = await later.untilIdle();
  expect(userTexts(done.items)).toEqual(["Start", "Fix this"]);
  expect(done.items.find((item) => item.id === itemId)).toMatchObject({ round: 1, comments: [commentId] });
  const starts = test.fakes.flatMap((fake) => fake.keptCalls("turn/start"));
  expect(starts).toHaveLength(2);
  expect(starts[1]?.params).toMatchObject({
    clientUserMessageId: expect.stringMatching(/^arcue:round-1-/),
    input: expect.arrayContaining([
      expect.objectContaining({ text: expect.stringContaining(commentId) }),
      expect.objectContaining({ path: expect.stringContaining(`rounds/round-1/${commentId}.png`) }),
    ]),
  });
  const review = await later.window.client.query("review.get", { assetId: later.assetId });
  expect(review.rounds.map(({ number, comments }) => [number, comments])).toEqual([[1, [commentId]]]);
});
