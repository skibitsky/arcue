import type { TurnScript } from "@arcue/agents/testing";
import type { ComparisonStart } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import { type ChatTest, newChatId, restartChat, secondChatCore, setupChat } from "./chat-test-support";
import { fakeAsset, HERO, HERO_VERSION, heroSpec, openAsset } from "./test-support";
import { TURN_GRACE_MS } from "./version-history";

const original: ComparisonStart = {
  version: HERO_VERSION,
  clip: "Armature|Charge",
  frame: 34,
  camera: { position: [1, 2, 3], target: [0, 0, 0], up: [0, 1, 0], fov: 40 },
};

async function save(test: ChatTest, z: number) {
  test.clock.advance(500);
  await test.platform.writeFile(
    HERO,
    fakeAsset({ ...heroSpec, meshes: [{ name: "Body", grid: 3, offset: [0, 0, z] }] }),
  );
  const { version } = await test.window.client.execute("asset.reload", { assetId: test.assetId });
  await test.settle();
  return version;
}

const message = "arcue:user:raise";
async function start(test: ChatTest, comparison = original, chatId = test.chatId, itemId = message) {
  await test.window.client.execute("chat.send", {
    chatId,
    assetId: test.assetId,
    text: chatId === test.chatId ? "Raise body" : "Read only, tell me the current height",
    itemId,
    comparison,
  });
  await test.settle();
}

describe("the view a chat started from", () => {
  it("reports posed motion separately from the cached rest heatmap and rejects missing frames", async () => {
    const test = await setupChat();
    const {
      assetId,
      window: { client },
    } = test;
    await test.platform.writeFile(
      HERO,
      fakeAsset({ ...heroSpec, clips: [{ name: "Armature|Charge", frames: 31, bones: ["Hero"] }] }),
    );
    const { version } = await client.execute("asset.reload", { assetId });
    const pair = { assetId, from: HERO_VERSION, to: version };
    const rest = await client.query("scene.diff", pair);
    expect(rest.meshes[0]).toMatchObject({ change: "same", moved: 0 });
    const pose = { clip: "Armature|Charge", frame: 30 };
    const posed = await client.query("scene.diff", { ...pair, pose, distances: true });
    expect(posed.pose).toEqual(pose);
    expect(posed.meshes[0]).toMatchObject({
      change: "moved",
      vertices: 9,
      moved: 6,
      maxDistance: expect.closeTo(4, 6),
    });
    expect(posed.meshes[0]?.newer).toHaveLength(9);
    await expect(client.query("scene.diff", { ...pair, pose: { ...pose, frame: 31 } })).rejects.toMatchObject({
      code: "invalid-input",
    });
    await expect(
      client.query("scene.diff", { ...pair, pose: { ...pose, clip: "Armature|Run" } }),
    ).rejects.toMatchObject({ code: "invalid-input" });
    expect(await client.query("scene.diff", pair)).toEqual(rest);
  });

  it.each([false, true])("measures both 10 mm saves from the artist's original frame (overlap %s)", async (overlap) => {
    const turns: TurnScript[] = [];
    const test = await setupChat({
      prepare: (fake) => {
        fake.onTurn = (turn) => {
          turns.push(turn);
        };
      },
    });
    const {
      assetId,
      chatId,
      window: { client },
    } = test;
    await start(test);
    const key = await test.core.assetKey(assetId);
    const middle = await save(test, 0.01);
    const other = newChatId();
    if (overlap) {
      const second = { ...original, version: middle, frame: 11 };
      await start(test, second, other, "arcue:user:read");
      expect(await client.query("chat.comparison", { assetId, chatId: other })).toEqual({
        ...second,
        asset: key,
        message: "arcue:user:read",
        chatId: other,
      });
      await expect(client.query("chat.comparison", { assetId, chatId: other, message })).rejects.toMatchObject({
        code: "not-found",
      });
    }
    const last = await save(test, 0.02);
    const before = await client.query("chat.comparison", { assetId, chatId });
    expect(before).toEqual({ ...original, asset: key, chatId, message });
    const diff = await client.query("scene.diff", { assetId, from: before.version, to: last });
    expect(diff.meshes[0]).toMatchObject({ vertices: 9, moved: 9, maxDistance: expect.closeTo(0.02, 6) });
    for (const turn of turns) turn.complete();
    await test.untilIdle();
    if (overlap) await test.untilIdle(other);
    await expect(client.query("chat.comparison", { assetId, chatId })).rejects.toMatchObject({ code: "not-found" });
    const later = await restartChat(test);
    expect(await later.window.client.query("chat.comparison", { assetId: later.assetId, chatId, message })).toEqual(
      before,
    );
    const restored = await later.window.client.query("scene.diff", {
      assetId: later.assetId,
      from: before.version,
      to: last,
    });
    expect(restored).toEqual(diff);
  });

  it("keeps the queued frame through a restart, even if the screen changed before delivery", async () => {
    const test = await setupChat({
      prepare: (fake) => {
        fake.onTurn = () => undefined;
      },
    });
    const {
      chatId,
      assetId,
      window: { client },
    } = test;
    await test.send("Start");
    await test.settle();
    const queued = { ...original, version: await save(test, 0.01) };
    await client.execute("chat.send", {
      assetId,
      chatId,
      text: "Raise body",
      when: "queue",
      itemId: message,
      comparison: queued,
    });
    await save(test, 0.1);
    const later = await restartChat(test);
    await later.window.client.execute("chat.resume", { chatId });
    await test.settle();
    expect(
      await later.window.client.query("chat.comparison", { assetId: later.assetId, chatId, message }),
    ).toMatchObject(queued);
    const diff = await later.window.client.query("scene.diff", { assetId: later.assetId, from: queued.version });
    expect(diff.meshes[0]?.maxDistance).toBeCloseTo(0.09, 6);
  });

  it.each(["desktop", "serve"])(
    "recovers a finished %s chat's intermediate starting version after restart",
    async (host) => {
      const turns: TurnScript[] = [];
      const test = await setupChat({
        prepare: (fake) => {
          fake.onTurn = (turn) => {
            turns.push(turn);
          };
        },
      });
      await start(test);
      const version = await save(test, 0.01);
      const other = newChatId();
      const read = "arcue:user:read";
      const reader = host === "desktop" ? test : await secondChatCore(test);
      await reader.window.client.execute("chat.send", {
        assetId: reader.assetId,
        chatId: other,
        itemId: read,
        text: "What is the current height?",
        comparison: { ...original, version },
      });
      await test.settle();
      turns[1]?.complete();
      await reader.untilIdle(other);
      test.clock.advance(TURN_GRACE_MS + 1);
      const last = await save(test, 0.02);
      turns[0]?.complete();
      await test.untilIdle();
      const later = await restartChat(test);
      const {
        assetId,
        window: { client },
      } = later;
      const startOfB = await client.query("chat.comparison", { assetId, chatId: other, message: read });
      expect(startOfB.version).toBe(version);
      const diff = await client.query("scene.diff", { assetId, from: startOfB.version, to: last });
      expect(diff.meshes[0]?.maxDistance).toBeCloseTo(0.01, 6);
    },
  );

  it("follows a renamed asset and refuses a copy even if its version is identical", async () => {
    const test = await setupChat();
    const {
      chatId,
      assetId,
      window: { client },
    } = test;
    await start(test);
    await test.untilIdle();
    await client.execute("asset.rename", { assetId, name: "Renamed.fbx" });
    await test.settle();
    expect(await client.query("chat.comparison", { assetId, chatId, message })).toMatchObject(original);
    await test.platform.writeFile(HERO, fakeAsset(heroSpec));
    const copy = await openAsset(test, HERO);
    await test.core.assetKey(copy);
    await expect(client.query("chat.comparison", { assetId: copy, chatId, message })).rejects.toMatchObject({
      code: "not-found",
    });
  });
});
