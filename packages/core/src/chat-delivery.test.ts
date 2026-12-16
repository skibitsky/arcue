import type { TurnScript } from "@arcue/agents/testing";
import type { ChatState } from "@arcue/protocol";
import { expect, it } from "vitest";
import { z } from "zod";
import { DRIVER_STALE_MS } from "./chat";
import { type ChatTest, restartChat, secondChatCore, setupChat, storedChat, userTexts } from "./chat-test-support";
import { fakeAsset, heroSpec, openAsset, pinComment } from "./test-support";

const ROCK = "/work/game/Assets/Art/Rock.fbx";
const endings = ["completed", "failed", "stopped", "stop during send", "shutdown", "crash"] as const;
const schedules = endings.flatMap((end, i) =>
  Array.from({ length: 4 }, (_, mask) => ({ end, mask, seed: 0x51ed + (4 * i + mask) * 7919 })),
);

function randomBelow(seed: number) {
  let state = seed;
  return (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * limit);
  };
}

const request = z.object({
  clientUserMessageId: z.string(),
  input: z.tuple([z.object({ text: z.string() })], z.unknown()),
});

function requests(test: ChatTest, method: "turn/start" | "turn/steer") {
  return test.fakes.flatMap((fake) =>
    fake.keptCalls(method).map(({ params }) => {
      const { clientUserMessageId, input } = request.parse(params);
      return { tag: clientUserMessageId, text: input[0].text };
    }),
  );
}

function shown(state: ChatState) {
  return [...userTexts(state.items), ...state.queue.map((entry) => entry.text)].sort();
}

interface Steer {
  name: string;
  follower: string;
  itemId: string;
  commentId: string;
  asset: string;
  arrived: boolean;
  failed: boolean;
}

async function begin(draw: ReturnType<typeof randomBelow>) {
  const turns: TurnScript[] = [];
  const test = await setupChat({
    files: { [ROCK]: fakeAsset(heroSpec) },
    prepare: (fake) => {
      fake.onTurn = (turn) => {
        turns.push(turn);
        if (turns.length !== 2) turn.complete();
      };
    },
  });
  const db = test.sql();
  const chatId = test.chatId;
  const blocks = () => db.all("SELECT seq, at, items FROM chat_block WHERE chat_id = ? ORDER BY seq", [chatId]);
  const driver = await secondChatCore(test);
  const rock = await openAsset(test, ROCK);
  const { assetId } = await driver.window.client.execute("asset.open", { path: ROCK });
  await test.settle();
  const models = [
    { name: "Hero", driver: driver.assetId, follower: test.assetId },
    { name: "Rock", driver: assetId, follower: rock },
  ];
  if (draw(2)) models.reverse();
  await driver.send("Earlier");
  await driver.untilIdle();
  const history = blocks();
  expect(history).toHaveLength(1);
  await driver.send("Start");
  await test.settle();
  const running = turns[1];
  if (!running) throw new Error("Missing running turn.");
  const owner = storedChat(db, chatId)?.row.driver;
  expect(owner).toEqual(expect.any(String));
  expect((await test.state()).frozen).toMatch(/working in another Arcue/);
  const offset = DRIVER_STALE_MS + draw(600_000);
  if (draw(2)) test.clock.jump(-offset);
  else test.clock.sleep(offset);
  test.clock.advance(DRIVER_STALE_MS + 1_000);
  await test.settle();
  await expect(test.send("Intruder")).rejects.toMatchObject({ code: "conflict" });
  expect(storedChat(db, chatId)?.row.driver).toBe(owner);

  return { test, driver, chatId, db, models, running, history, blocks, draw };
}

async function sendFollowUps(
  { test, driver, models, draw, chatId }: Awaited<ReturnType<typeof begin>>,
  { end, mask }: (typeof schedules)[number],
) {
  const fake = test.fake();
  const waiting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const holdSecond = end === "crash" || end === "stop during send";
  const queuedAt = draw(holdSecond ? 2 : 3);
  const steers: Steer[] = [];
  for (let index = 0; index <= models.length; index++) {
    if (index === queuedAt) {
      await expect(driver.send("Later", { when: "queue", itemId: "arcue:user:later" })).resolves.toEqual({
        delivered: "queue",
      });
    }
    const model = models[index];
    if (!model) break;
    test.clock.advance(draw(3000));
    await test.settle();
    const { commentId } = await driver.core.client.execute("comment.create", pinComment(model.driver));
    const asset = await driver.core.assetKey(model.driver);
    const itemId = `arcue:user:${model.name}`;
    const pending = holdSecond && index === 1;
    const arrived = !pending && (end === "shutdown" || end === "crash" || (mask & (1 << index)) !== 0);
    fake.steerArrives = arrived;
    steers.push({
      name: model.name,
      follower: model.follower,
      itemId,
      commentId,
      asset,
      arrived,
      failed: pending && end === "crash",
    });
    if (pending) {
      fake.beforeAnswer = (method) => {
        if (method !== "turn/steer") return;
        waiting.resolve();
        return release.promise;
      };
      const sending = driver.send(model.name, { assetId: model.driver, itemId });
      await Promise.race([
        waiting.promise,
        sending.then(() => {
          throw new Error("The agent answered before the gate.");
        }),
      ]);
      if (end === "stop during send") {
        await driver.window.client.execute("chat.stop", { chatId });
        release.resolve();
        await expect(sending).resolves.toEqual({ delivered: "queue" });
      }
    } else {
      await expect(driver.send(model.name, { assetId: model.driver, itemId })).resolves.toEqual({
        delivered: "steer",
      });
    }
  }
  return { steers, release };
}

it.each(schedules)(
  "keeps every message once across two cores and two first rounds ($end, seed $seed)",
  async (schedule) => {
    const { end, seed } = schedule;
    const run = await begin(randomBelow(seed));
    const { test, driver, db, chatId, blocks, history, running } = run;
    const { steers, release } = await sendFollowUps(run, schedule);
    const original = requests(test, "turn/steer");
    expect(original.map((entry) => entry.text)).toEqual(steers.map((steer) => steer.name));
    expect(new Set(original.map((entry) => entry.tag)).size).toBe(2);
    const atSend = storedChat(db, chatId);
    expect(atSend?.row.status).toBe(end === "stop during send" ? "idle" : "working");
    const revision = Number(atSend?.row.revision);
    if (end === "stopped") await driver.window.client.execute("chat.stop", { chatId });
    if (end === "failed") running.complete("failed", { message: "Offline", codexErrorInfo: null });
    if (end === "completed") running.complete();
    if (end !== "crash" && end !== "shutdown") await driver.untilIdle();
    const later = await restartChat(test, driver, { crash: end === "crash" });
    release.resolve();
    test.clock.advance(DRIVER_STALE_MS + 2_000);
    await test.settle();

    const recovered = await test.state();
    const expected = ["Earlier", "Start", "Hero", "Rock", "Later"].sort();
    expect(recovered).toMatchObject({ status: "idle", frozen: null, paused: end !== "completed" });
    expect(shown(recovered)).toEqual(expected);
    expect(shown(await later.state())).toEqual(expected);
    expect(blocks().slice(0, history.length)).toEqual(history);
    const beforeRetry = requests(test, "turn/start");
    if (end !== "completed") expect(beforeRetry.map((item) => item.text)).toEqual(["Earlier", "Start"]);
    for (const steer of steers) {
      const message = recovered.items.find((item) => item.id === steer.itemId);
      if (steer.failed) expect(message).toMatchObject({ failed: expect.any(String) });
      else if (!steer.arrived && end !== "completed") {
        expect(recovered.queue).toContainEqual(
          expect.objectContaining({ text: steer.name, asset: steer.asset, held: true }),
        );
      }
      await test.send(steer.name, { itemId: steer.itemId, assetId: steer.follower });
    }
    await test.send("Later", { itemId: "arcue:user:later" });
    expect(requests(test, "turn/start")).toEqual(beforeRetry);
    expect(requests(test, "turn/steer")).toEqual(original);

    const committed = blocks();
    const retry = steers.find((entry) => entry.failed);
    if (recovered.paused) await test.window.client.execute("chat.resume", { chatId, itemId: retry?.itemId });
    const final = await test.untilIdle();
    expect(shown(final)).toEqual(expected);
    expect(final.queue).toEqual([]);
    expect(new Set(final.items.map((item) => item.id)).size).toBe(final.items.length);
    expect((await later.state()).items).toEqual(final.items);

    const starts = requests(test, "turn/start");
    expect(starts.map((entry) => entry.text)).toEqual([
      "Earlier",
      "Start",
      ...steers.filter((entry) => !entry.arrived).map((entry) => entry.name),
      "Later",
    ]);
    for (const steer of steers) {
      expect(final.items.find((item) => item.id === steer.itemId)).toMatchObject({
        kind: "user",
        text: steer.name,
        asset: steer.asset,
        comments: [steer.commentId],
        round: 1,
        delivery: steer.arrived ? "steer" : "turn",
      });
      if (!steer.arrived)
        expect(starts.find((item) => item.text === steer.name)).toEqual(
          original.find((item) => item.text === steer.name),
        );
      const review = await test.core.client.query("review.get", { assetId: steer.follower });
      expect(review.rounds.map(({ number, comments }) => [number, comments])).toEqual([[1, [steer.commentId]]]);
    }
    expect(blocks().slice(0, committed.length)).toEqual(committed);
    const saved = storedChat(db, chatId);
    expect(saved).toMatchObject({ row: { driver: null, status: "idle" }, head: { queue: [], items: [] } });
    expect(Number(saved?.row.revision)).toBeGreaterThan(revision);
    expect(userTexts(saved?.blocks.flat() ?? []).sort()).toEqual(expected);
    expect([...driver.errors, ...test.errors, ...later.errors]).toEqual([]);
  },
);
