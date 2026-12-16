import type { FakeCodex } from "@arcue/agents/testing";
import { describe, expect, it } from "vitest";
import { blockItems, newChatId, restartChat, secondChatCore, setupChat } from "./chat-test-support";
import { LOOK_SIZE, lookCameras, meshFingerprint } from "./model-looks";
import { FakeWindow, fakeAsset, fakeScene, HERO, heroSpec, png } from "./test-support";

const LOOK = "A small hero in a blocky, untextured style, standing in its rest pose with a flat body.";

/**
 * Answers the agent's look requests, which come with images, after `hold`, and keeps each one's input and the params
 * its turn started with; other one-off asks name the chat.
 */
function looks(hold?: Promise<void>) {
  const asked: unknown[][] = [];
  const params: unknown[] = [];
  const prepare = (fake: FakeCodex) => {
    const naming = fake.onEphemeralTurn;
    fake.onEphemeralTurn = async (turn) => {
      if (!turn.input.some((part) => (part as { type?: string }).type === "localImage")) return naming(turn);
      asked.push(turn.input);
      params.push(
        fake.calls("turn/start").find((call) => (call.params as { threadId?: string }).threadId === turn.threadId)
          ?.params,
      );
      await hold;
      turn.item({ type: "agentMessage", id: `${turn.turnId}-look`, text: LOOK });
      turn.complete();
    };
  };
  return { asked, params, prepare };
}

/** What Arcue added to each message the agent got. */
function contexts(fake: FakeCodex): string[] {
  return fake
    .keptCalls("turn/start")
    .map((call) => (call.params as { input: { text?: string }[] }).input[1]?.text ?? "");
}

/** Lets the window draw screenshots. */
function drawing(window: FakeWindow): void {
  window.respond = ({ name }) => (name === "view.screenshot" ? { png } : undefined);
}

function screenshots(window: FakeWindow): unknown[] {
  return window.requests.filter((request) => request.name === "view.screenshot").map((request) => request.input);
}

describe("a model's look in chats", () => {
  it("is written in the background for the model a message is about, without holding up the message or showing in the chat", async () => {
    const hold = Promise.withResolvers<void>();
    const agent = looks(hold.promise);
    const test = await setupChat({ prepare: agent.prepare });
    drawing(test.window);
    await expect(test.send("Shorter horns")).resolves.toEqual({ delivered: "turn" });
    const shown = await test.untilIdle();
    expect(agent.asked).toHaveLength(1);
    const { assets } = await test.window.client.query("asset.list", {});
    const version = assets[0]?.version;
    const scene = fakeScene(heroSpec);
    expect(screenshots(test.window)).toEqual(
      lookCameras(scene).map((camera) => ({
        assetId: test.assetId,
        width: LOOK_SIZE,
        height: LOOK_SIZE,
        time: { kind: "none" },
        camera,
        drawComments: false,
        ghosts: null,
        neutral: true,
        version,
      })),
    );

    hold.resolve();
    await test.settle();
    const key = await test.core.assetKey(test.assetId);
    expect({ ...test.sql().get("SELECT look, look_version FROM asset WHERE id = ?", [key]) }).toEqual({
      look: LOOK,
      look_version: meshFingerprint(scene),
    });
    expect(JSON.stringify(shown)).not.toContain("blocky");
    expect(JSON.stringify(await test.state())).not.toContain("blocky");
    expect(JSON.stringify(test.changes)).not.toContain("blocky");
    expect(JSON.stringify(blockItems(test.sql(), test.chatId))).not.toContain("blocky");
    expect((await test.state()).items.map((item) => item.kind)).toEqual(["model", "user", "agent", "turn"]);
    expect(test.fake().keptCalls("turn/start")).toHaveLength(1);

    await test.send("And a longer tail");
    await test.untilIdle();
    await test.settle();
    expect(agent.asked).toHaveLength(1);
    expect(screenshots(test.window)).toHaveLength(3);
    expect(test.errors).toEqual([]);
  });

  it("is written again for new meshes, and not for new clips", async () => {
    const agent = looks();
    const test = await setupChat({ prepare: agent.prepare });
    drawing(test.window);
    await test.send("Shorter horns");
    await test.untilIdle();
    await test.settle();
    expect(agent.asked).toHaveLength(1);

    await test.platform.writeFile(HERO, fakeAsset({ ...heroSpec, clips: [{ name: "Armature|Wave", frames: 12 }] }));
    await test.window.client.execute("asset.reload", { assetId: test.assetId });
    await test.send("Now the wave");
    await test.untilIdle();
    await test.settle();
    expect(agent.asked).toHaveLength(1);

    const reshaped = { ...heroSpec, meshes: [{ name: "Body", grid: 4 }] };
    await test.platform.writeFile(HERO, fakeAsset(reshaped));
    await test.window.client.execute("asset.reload", { assetId: test.assetId });
    await test.send("A bigger body");
    await test.untilIdle();
    await test.settle();
    expect(agent.asked).toHaveLength(2);
    const key = await test.core.assetKey(test.assetId);
    expect(test.sql().get("SELECT look_version FROM asset WHERE id = ?", [key])?.look_version).toBe(
      meshFingerprint(fakeScene(reshaped)),
    );

    const moved = { ...reshaped, meshes: [{ name: "Body", grid: 4, offset: [0, 5, 0] as [number, number, number] }] };
    await test.platform.writeFile(HERO, fakeAsset(moved));
    await test.window.client.execute("asset.reload", { assetId: test.assetId });
    await test.send("Now it floats five meters up");
    await test.untilIdle();
    await test.settle();
    expect(agent.asked).toHaveLength(3);
  });

  it("is asked of the quick model at low effort once the agent lists its models, as on a first look at a chat", async () => {
    const agent = looks();
    const test = await setupChat({ prepare: agent.prepare });
    test.window.respond = ({ name }) => {
      if (name === "view.screenshot") throw new Error("The 3D view is not ready.");
      return undefined;
    };
    await test.send("Shorter horns");
    await test.untilIdle();
    await test.settle();
    expect(agent.asked).toEqual([]);

    const restarted = await restartChat(test);
    drawing(restarted.window);
    const started = test.fakes.length;
    await restarted.window.client.query("chat.get", { chatId: test.chatId });
    await test.settle();
    expect(test.fakes).toHaveLength(started);
    expect(agent.asked).toEqual([]);
    await restarted.window.client.execute("agent.check", { provider: "codex" });
    for (let round = 0; round < 10; round++) {
      await test.settle();
      test.clock.advance(100);
    }
    expect(agent.asked).toHaveLength(1);
    expect(agent.params).toEqual([expect.objectContaining({ model: "gpt-5.5-mini", effort: "low" })]);
  });

  it("is told to the agent as news, not as a change of the model, when it was written after the agent heard of it", async () => {
    const hold = Promise.withResolvers<void>();
    const agent = looks(hold.promise);
    const test = await setupChat({ prepare: agent.prepare });
    drawing(test.window);
    await test.send("Shorter horns");
    await test.untilIdle();
    hold.resolve();
    await test.settle();
    await test.send("And a longer tail");
    await test.untilIdle();
    const [first, second] = contexts(test.fake());
    expect(first).not.toContain("looks");
    expect(second).toContain(
      `\nHow "Hero.fbx" looks, as another model described it from screenshots: ${JSON.stringify(LOOK)}`,
    );
    expect(second).not.toContain("What changed");
  });

  it("is not asked for while the agent's plan has used up its usage until a time still to come", async () => {
    for (const [resetsAt, asked] of [
      [1_800_003_600, 0],
      [1_700_000_000, 1],
    ] as const) {
      const agent = looks();
      const test = await setupChat({
        prepare: (fake) => {
          agent.prepare(fake);
          fake.handle("account/rateLimits/read", () => ({
            rateLimits: { limitId: "codex", primary: { usedPercent: 100, windowDurationMins: 300, resetsAt } },
            rateLimitsByLimitId: null,
          }));
        },
      });
      drawing(test.window);
      await test.window.client.execute("agent.check", { provider: "codex" });
      await test.settle();
      await test.send("Shorter horns");
      await test.untilIdle();
      await test.settle();
      expect(agent.asked).toHaveLength(asked);
    }
  });

  it("is read from the database by another core and after a restart, which ask for none", async () => {
    const agent = looks();
    const test = await setupChat({ prepare: agent.prepare });
    drawing(test.window);
    await test.send("Shorter horns");
    await test.untilIdle();
    await test.settle();
    expect(agent.asked).toHaveLength(1);

    const second = await secondChatCore(test);
    drawing(second.window);
    await second.send("Wider shoulders", { chatId: newChatId() });
    await test.settle();
    expect(screenshots(second.window)).toEqual([]);

    const restarted = await restartChat(test);
    drawing(restarted.window);
    await restarted.send("Longer legs", { chatId: newChatId() });
    await test.settle();
    expect(screenshots(restarted.window)).toEqual([]);
    expect(agent.asked).toHaveLength(1);
  });

  it("is not written while no window shows the model or the agent can't chat", async () => {
    const agent = looks();
    const lines: string[] = [];
    const test = await setupChat({ prepare: agent.prepare, log: (line) => lines.push(line) });
    const other = new FakeWindow(test.core, "window-2");
    drawing(other);
    test.window.close();
    await test.settle();
    await other.client.execute("chat.send", { chatId: test.chatId, assetId: test.assetId, text: "Shorter horns" });
    for (let attempt = 0; attempt < 20; attempt++) {
      await test.settle();
      test.clock.advance(100);
    }
    expect((await other.client.query("chat.get", { chatId: test.chatId })).status).toBe("idle");
    expect(screenshots(other)).toEqual([]);
    expect(lines.filter((line) => line.includes("look"))).toEqual([]);

    const signedOut = await setupChat({ prepare: agent.prepare, signedIn: false });
    drawing(signedOut.window);
    await signedOut.window.client.execute("agent.check", { provider: "codex" });
    await signedOut.settle();
    await expect(signedOut.send("Shorter horns")).rejects.toMatchObject({ code: "unavailable" });
    await signedOut.settle();
    expect(screenshots(signedOut.window)).toEqual([]);
    expect(agent.asked).toEqual([]);
  });

  it("is tried again on a later message once a moment passed after the window failed to draw it", async () => {
    const agent = looks();
    const test = await setupChat({ prepare: agent.prepare });
    test.window.respond = ({ name }) => {
      if (name === "view.screenshot") throw new Error("The 3D view is not ready.");
      return undefined;
    };
    await test.send("Shorter horns");
    await test.untilIdle();
    await test.settle();
    expect(screenshots(test.window)).toHaveLength(1);
    drawing(test.window);
    await test.send("Wider shoulders");
    await test.untilIdle();
    await test.settle();
    expect(screenshots(test.window)).toHaveLength(1);
    test.clock.advance(5_000);
    await test.send("Longer legs");
    await test.untilIdle();
    await test.settle();
    expect(screenshots(test.window)).toHaveLength(4);
    expect(agent.asked).toHaveLength(1);
    expect(test.errors).toEqual([]);
  });
});
