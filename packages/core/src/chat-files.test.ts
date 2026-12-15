import { CodexProvider } from "@arcue/agents";
import { FakeCodex, FakeRpcError } from "@arcue/agents/testing";
import type { ChatItem, ChatState } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import type { MemoryPlatform } from "./memory-platform";
import type { AgentHost } from "./platform";
import {
  HERO,
  HERO_REVIEW,
  heroFiles,
  openAsset,
  pinComment,
  startSecondCore,
  startTestCore,
  type TestCore,
} from "./test-support";

interface ChatTest extends TestCore {
  assetId: string;
  agents: AgentHost;
  fakes: FakeCodex[];
  fake(): FakeCodex;
  state(): Promise<ChatState>;
  settle(): Promise<void>;
}

const SETTINGS = {
  "/app-data/settings.json": JSON.stringify({ agents: { codex: { connected: true } } }),
};

function agentHost(fakes: FakeCodex[]): AgentHost {
  return {
    createProviders: ({ clock, log }) => [
      new CodexProvider({
        clock,
        log,
        clientVersion: "0.2.0",
        start: async () => {
          const fake = new FakeCodex();
          fake.signedIn = true;
          fakes.push(fake);
          return { channel: fake.channel };
        },
      }),
    ],
  };
}

async function setup(): Promise<ChatTest> {
  const fakes: FakeCodex[] = [];
  const agents = agentHost(fakes);
  const test = await startTestCore({ ...heroFiles(), ...SETTINGS }, { agents });
  const assetId = await openAsset(test);
  const settle = async () => {
    for (let index = 0; index < 30; index++) await Promise.resolve();
    await test.core.idle();
    for (let index = 0; index < 30; index++) await Promise.resolve();
  };
  return {
    ...test,
    assetId,
    agents,
    fakes,
    fake: () => {
      const last = fakes.at(-1);
      if (!last) throw new Error("Codex has not started.");
      return last;
    },
    state: () => test.window.client.query("chat.get", { assetId }),
    settle,
  };
}

async function untilIdleOf(test: ChatTest, assetId: string): Promise<ChatState> {
  for (let attempt = 0; attempt < 20; attempt++) {
    await test.settle();
    test.clock.advance(100);
    const state = await test.window.client.query("chat.get", { assetId });
    if (state.status === "idle" && !state.loading) return state;
  }
  throw new Error("The chat did not go idle.");
}

/** Lets microtasks and timers run without waiting for the core to go idle, which a held write never lets it. */
async function pump(test: TestCore, ms = 100, rounds = 20): Promise<void> {
  for (let round = 0; round < rounds; round++) {
    for (let index = 0; index < 50; index++) await Promise.resolve();
    test.clock.advance(ms);
  }
  for (let index = 0; index < 50; index++) await Promise.resolve();
}

async function reopen(test: ChatTest, assetId: string): Promise<{ assetId: string; state: ChatState }> {
  await test.window.client.execute("asset.close", { assetId });
  await test.settle();
  const reopened = await openAsset(test);
  return { assetId: reopened, state: await untilIdleOf(test, reopened) };
}

function userTexts(items: readonly ChatItem[]): string[] {
  return items.flatMap((item) => (item.kind === "user" ? [item.text] : []));
}

async function loggedItems(platform: MemoryPlatform): Promise<ChatItem[]> {
  const folder = `${HERO_REVIEW}/chat`;
  if (!(await platform.exists(folder))) return [];
  const items: ChatItem[] = [];
  for (const file of (await platform.list(folder)).map((entry) => entry.name).sort()) {
    for (const line of (await platform.readText(`${folder}/${file}`)).split("\n")) {
      if (line !== "") items.push(...(JSON.parse(line) as { items: ChatItem[] }).items);
    }
  }
  return items;
}

const LOG_0 = `${HERO_REVIEW}/chat/000000.jsonl`;

describe("chat files", () => {
  it("never counts a block in chat.json whose log file failed to write", async () => {
    const test = await setup();
    const gate = Promise.withResolvers<void>();
    let held = false;
    test.platform.beforeWrite = async (path, _op, actor) => {
      if (actor !== "core-1" || path !== LOG_0 || held) return;
      held = true;
      await gate.promise;
      throw new Error("The disk is full.");
    };
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "One" });
    await pump(test);
    expect(held).toBe(true);
    test.fake().onTurn = () => new Promise(() => undefined);
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "Two" });
    await pump(test, 1_000, 10);
    gate.resolve();
    await pump(test);
    const saved = JSON.parse(await test.platform.readText(`${HERO_REVIEW}/chat.json`));
    const logExists = await test.platform.exists(LOG_0);
    const { state } = await reopen(test, test.assetId);
    expect({ blocks: saved.log?.blocks, logExists, shown: userTexts(state.items) }).toEqual({
      blocks: 1,
      logExists: true,
      shown: ["One", "Two"],
    });
  });

  it("never writes back an older log file after a failed save that a newer save already replaced", async () => {
    const test = await setup();
    const gate = Promise.withResolvers<void>();
    let held = false;
    test.platform.beforeWrite = async (path, _op, actor) => {
      if (actor !== "core-1" || path !== LOG_0 || held) return;
      held = true;
      await gate.promise;
      throw new Error("The disk is full.");
    };
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "One" });
    await pump(test);
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "Two" });
    await pump(test);
    gate.resolve();
    await pump(test);
    expect(userTexts((await test.state()).items)).toEqual(["One", "Two"]);
    test.fake().onTurn = () => new Promise(() => undefined);
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "Three" });
    await pump(test, 1_000, 10);
    const { state } = await reopen(test, test.assetId);
    expect(userTexts(state.items)).toEqual(["One", "Two", "Three"]);
  });

  it("keeps the log when chat.json could not be read once, instead of starting a new log over it", async () => {
    const test = await setup();
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "One" });
    await untilIdleOf(test, test.assetId);
    await test.window.client.execute("asset.close", { assetId: test.assetId });
    await test.settle();
    let failed = false;
    test.platform.beforeRead = (path) => {
      if (!failed && path === `${HERO_REVIEW}/chat.json`) {
        failed = true;
        throw new Error("EBUSY: resource busy or locked");
      }
    };
    const reopened = await openAsset(test);
    await untilIdleOf(test, reopened);
    await test.window.client.execute("chat.send", { assetId: reopened, text: "Two" });
    await untilIdleOf(test, reopened);
    await test.settle();
    expect(userTexts(await loggedItems(test.platform))).toEqual(["One", "Two"]);
  });

  it("keeps the newest log file when it could not be read once at load", async () => {
    const test = await setup();
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "One" });
    await untilIdleOf(test, test.assetId);
    await test.window.client.execute("asset.close", { assetId: test.assetId });
    await test.settle();
    let failed = false;
    test.platform.beforeRead = (path) => {
      if (!failed && path === LOG_0) {
        failed = true;
        throw new Error("EBUSY: resource busy or locked");
      }
    };
    const reopened = await openAsset(test);
    await untilIdleOf(test, reopened);
    await test.window.client.execute("chat.send", { assetId: reopened, text: "Two" });
    await untilIdleOf(test, reopened);
    await test.settle();
    expect(userTexts(await loggedItems(test.platform))).toEqual(["One", "Two"]);
  });

  it("keeps a block a newer build wrote in the newest log file", async () => {
    const test = await setup();
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "One" });
    await untilIdleOf(test, test.assetId);
    await test.window.client.execute("asset.close", { assetId: test.assetId });
    await test.settle();
    const newer = JSON.stringify({ items: [{ kind: "picture", id: "p1", url: "x" }] });
    await test.platform.writeFile(LOG_0, `${await test.platform.readText(LOG_0)}${newer}\n`);
    const path = `${HERO_REVIEW}/chat.json`;
    const head = JSON.parse(await test.platform.readText(path));
    await test.platform.writeFile(path, JSON.stringify({ ...head, log: { ...head.log, blocks: 2 } }));
    const reopened = await openAsset(test);
    await untilIdleOf(test, reopened);
    await test.window.client.execute("chat.send", { assetId: reopened, text: "Two" });
    await untilIdleOf(test, reopened);
    await test.settle();
    expect(await test.platform.readText(LOG_0)).toContain(newer);
  });

  it("keeps the log when chat.json holds an item kind a newer build wrote", async () => {
    const test = await setup();
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "One" });
    await untilIdleOf(test, test.assetId);
    await test.window.client.execute("asset.close", { assetId: test.assetId });
    await test.settle();
    const before = await test.platform.readText(LOG_0);
    const path = `${HERO_REVIEW}/chat.json`;
    const head = JSON.parse(await test.platform.readText(path));
    await test.platform.writeFile(path, JSON.stringify({ ...head, items: [{ kind: "picture", id: "p1", url: "x" }] }));
    const reopened = await openAsset(test);
    await untilIdleOf(test, reopened);
    await test.settle();
    const after = JSON.parse(await test.platform.readText(path));
    expect({
      id: after.log.id,
      resumed: test.fake().calls("thread/resume").length,
      log: await test.platform.readText(LOG_0),
    }).toEqual({
      id: head.log.id,
      resumed: 0,
      log: before,
    });
  });

  it("writes the chat into the model's review folder when its model is renamed while a save waits", async () => {
    const test = await setup();
    const STRIKER = "/work/game/Assets/Art/Striker.fbx";
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "One" });
    await untilIdleOf(test, test.assetId);
    const gate = Promise.withResolvers<void>();
    let moving = false;
    test.platform.beforeWrite = async (path, op, actor) => {
      if (actor === "core-1" && op === "rename" && path === HERO_REVIEW) {
        moving = true;
        await gate.promise;
      }
    };
    await test.platform.rename(HERO, STRIKER);
    for (let round = 0; round < 40 && !moving; round++) await pump(test, 300, 1);
    expect(moving).toBe(true);
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "Two" });
    await pump(test);
    gate.resolve();
    await pump(test, 300);
    await test.settle();
    const strayed = await test.platform.exists(`${HERO_REVIEW}/chat.json`);
    const strayedFiles = strayed ? (await test.platform.list(HERO_REVIEW)).map((entry) => entry.name) : [];
    await test.window.client.execute("asset.close", { assetId: test.assetId });
    await test.settle();
    const reopened = await openAsset(test, STRIKER);
    const state = await untilIdleOf(test, reopened);
    expect({ strayedFiles, shown: userTexts(state.items) }).toEqual({ strayedFiles: [], shown: ["One", "Two"] });
  });

  it("sends the screenshots of a message that waited from where its review went when the model was renamed", async () => {
    const test = await setup();
    const { assetId } = test;
    const STRIKER_REVIEW = "/work/game/.arcue/reviews/Assets/Art/Striker.fbx";
    await test.window.client.execute("chat.send", { assetId, text: "One" });
    await untilIdleOf(test, assetId);
    test.fake().refuseTurn = () => new FakeRpcError(-32603, "Usage limit reached.");
    const { commentId } = await test.core.client.execute("comment.create", pinComment(assetId));
    await test.window.client.execute("chat.send", { assetId, text: "Two", itemId: "arcue:user:two" });
    expect((await untilIdleOf(test, assetId)).items.find((item) => item.id === "arcue:user:two")).toMatchObject({
      failed: "Usage limit reached.",
    });
    await test.platform.rename(HERO, "/work/game/Assets/Art/Striker.fbx");
    for (let round = 0; round < 40 && !(await test.platform.exists(STRIKER_REVIEW)); round++) await pump(test, 300, 1);
    test.fake().refuseTurn = () => null;
    await test.window.client.execute("chat.resume", { assetId, itemId: "arcue:user:two" });
    await untilIdleOf(test, assetId);
    const start = test.fake().keptCalls("turn/start").at(-1)?.params as { input: { type: string; path?: string }[] };
    const image = `${STRIKER_REVIEW}/rounds/round-1/${commentId}.png`;
    expect({
      images: start.input.filter((part) => part.type === "localImage").map((part) => part.path),
      there: await test.platform.exists(image),
    }).toEqual({ images: [image], there: true });
  });

  it("leaves no conversation behind when a message is removed while the chat clears", async () => {
    const test = await setup();
    const { assetId } = test;
    await test.window.client.execute("chat.send", { assetId, text: "One" });
    await untilIdleOf(test, assetId);
    test.fake().refuseTurn = () => new FakeRpcError(-32603, "Usage limit reached.");
    await test.window.client.execute("chat.send", { assetId, text: "Two" });
    const failed = (await untilIdleOf(test, assetId)).items.find(
      (item) => item.kind === "user" && item.failed !== undefined,
    );
    expect(failed).toBeDefined();
    const unlock = await test.platform.lock("/work/game", "reviews");
    const clearing = test.window.client.execute("chat.clear", { assetId });
    await pump(test, 10, 3);
    await test.window.client.execute("chat.unqueue", { assetId, id: failed?.id ?? "" });
    await unlock();
    await clearing;
    await test.settle();
    const left = (await test.platform.exists(`${HERO_REVIEW}/chat.json`))
      ? JSON.parse(await test.platform.readText(`${HERO_REVIEW}/chat.json`))
      : null;
    expect(left).toBeNull();
  });

  it("keeps the chat another core wrote, and stops saving the one that would replace it", async () => {
    const test = await setup();
    const second = await startSecondCore(test);
    const { assetId: other } = await second.window.client.execute("asset.open", { path: HERO });
    await second.core.idle();
    await test.window.client.query("chat.get", { assetId: test.assetId });
    await second.window.client.query("chat.get", { assetId: other });
    await test.settle();
    await second.core.idle();
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "From the app" });
    await untilIdleOf(test, test.assetId);
    await second.window.client.execute("chat.send", { assetId: other, text: "From serve" });
    for (let round = 0; round < 20; round++) {
      await test.settle();
      await second.core.idle();
      test.clock.advance(100);
    }
    const shown = await second.window.client.query("chat.get", { assetId: other });
    expect({
      logged: userTexts(await loggedItems(test.platform)),
      shown: shown.items.flatMap((item) =>
        item.kind === "user" ? [item.text] : item.kind === "notice" && item.tone === "warning" ? [item.text] : [],
      ),
    }).toEqual({
      logged: ["From the app"],
      shown: ["From serve", "This chat changed in another Arcue. Close the model and open it again to go on."],
    });
    await expect(second.window.client.execute("chat.send", { assetId: other, text: "Again" })).rejects.toThrow(
      "changed in another Arcue",
    );
  });

  it("refuses a new chat over the conversation another core went on with since this one read it", async () => {
    const test = await setup();
    const { assetId } = test;
    await test.window.client.execute("chat.send", { assetId, text: "One" });
    await untilIdleOf(test, assetId);
    const second = await startSecondCore(test);
    const { assetId: other } = await second.window.client.execute("asset.open", { path: HERO });
    await second.core.idle();
    await second.window.client.query("chat.get", { assetId: other });
    await test.settle();
    await second.core.idle();
    await test.window.client.execute("chat.send", { assetId, text: "Two" });
    await untilIdleOf(test, assetId);
    await expect(second.window.client.execute("chat.clear", { assetId: other })).rejects.toThrow(
      "changed in another Arcue",
    );
    await test.settle();
    await second.core.idle();
    expect({
      kept: await test.platform.exists(`${HERO_REVIEW}/chat.json`),
      logged: userTexts(await loggedItems(test.platform)),
    }).toEqual({ kept: true, logged: ["One", "Two"] });
  });

  it("starts no turn on the shared conversation once another core changed the chat", async () => {
    const test = await setup();
    const { assetId } = test;
    await test.window.client.execute("chat.send", { assetId, text: "One" });
    await untilIdleOf(test, assetId);
    const second = await startSecondCore(test);
    const { assetId: other } = await second.window.client.execute("asset.open", { path: HERO });
    await second.core.idle();
    await second.window.client.query("chat.get", { assetId: other });
    await test.settle();
    await test.window.client.execute("chat.send", { assetId, text: "Two" });
    await untilIdleOf(test, assetId);
    const codexes = test.fakes.length;
    await second.window.client.execute("chat.send", { assetId: other, text: "Three", itemId: "arcue:user:three" });
    for (let round = 0; round < 5; round++) {
      await test.settle();
      await second.core.idle();
      test.clock.advance(100);
    }
    const shown = await second.window.client.query("chat.get", { assetId: other });
    const started = test.fakes
      .flatMap((fake) => fake.keptCalls("turn/start"))
      .map((call) => JSON.stringify(call.params));
    expect({
      frozen: shown.frozen,
      three: shown.items.find((item) => item.id === "arcue:user:three"),
      threeStarted: started.some((params) => params.includes("Three")),
      codexesStarted: test.fakes.length - codexes,
      logged: userTexts(await loggedItems(test.platform)),
    }).toEqual({
      frozen: "This chat changed in another Arcue. Close the model and open it again to go on.",
      three: expect.objectContaining({
        failed: "This chat changed in another Arcue. Close the model and open it again to go on.",
      }),
      threeStarted: false,
      codexesStarted: 0,
      logged: ["One", "Two"],
    });
  });

  it("shows what the closing chat saved last when the model opens again while that save waits for the lock", async () => {
    const test = await setup();
    const { assetId } = test;
    await test.window.client.execute("chat.send", { assetId, text: "One" });
    await untilIdleOf(test, assetId);
    let script: { delta(itemId: string, text: string): void; turnId: string } | null = null;
    test.fake().onTurn = (turn) => {
      script = turn;
      turn.item({ type: "agentMessage", id: `${turn.turnId}-reply`, text: "" }, "started");
      return new Promise(() => undefined);
    };
    await test.window.client.execute("chat.send", { assetId, text: "Two" });
    await pump(test, 1_000, 6);
    const turn = script as { delta(itemId: string, text: string): void; turnId: string } | null;
    turn?.delta(`${turn.turnId}-reply`, "Partial answer");
    await pump(test, 10, 3);
    const unlock = await test.platform.lock("/work/game", "reviews");
    await test.window.client.execute("asset.close", { assetId });
    await pump(test, 10, 3);
    const { assetId: reopened } = await test.window.client.execute("asset.open", { path: HERO });
    await pump(test, 10, 5);
    await test.window.client.query("chat.get", { assetId: reopened });
    await pump(test, 10, 5);
    await unlock();
    const state = await untilIdleOf(test, reopened);
    const texts = state.items.flatMap((item) => (item.kind === "agent" ? [item.text] : []));
    expect(texts).toContain("Partial answer");
  });

  it("refuses a page of the conversation it could not read rather than skipping it", async () => {
    const test = await setup();
    for (let turn = 1; turn <= 40; turn++) {
      await test.window.client.execute("chat.send", { assetId: test.assetId, text: `Message ${turn}` });
      await untilIdleOf(test, test.assetId);
    }
    const { assetId, state } = await reopen(test, test.assetId);
    let failed = false;
    test.platform.beforeRead = (path) => {
      if (!failed && path === `${HERO_REVIEW}/chat/000016.jsonl`) {
        failed = true;
        throw new Error("EBUSY: resource busy or locked");
      }
    };
    const page = await test.window.client
      .query("chat.earlier", { assetId, before: state.earlier ?? "" })
      .catch((error: unknown) => ({ error }));
    expect(page).not.toMatchObject({ items: [], earlier: expect.any(String) });
  });
  it("tries a write that failed again, as when another program held chat.json for a moment", async () => {
    const test = await setup();
    let refused = 0;
    test.platform.beforeWrite = (path, _op, actor) => {
      if (actor === "core-1" && path === `${HERO_REVIEW}/chat.json` && refused < 2) {
        refused++;
        throw new Error("EPERM: operation not permitted, rename");
      }
    };
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "One" });
    await untilIdleOf(test, test.assetId);
    await pump(test, 1_000, 10);
    await test.settle();
    expect(refused).toBe(2);
    expect(JSON.parse(await test.platform.readText(`${HERO_REVIEW}/chat.json`)).log.blocks).toBe(1);
    expect(test.errors).toEqual([]);
  });

  it("reads log files whose lines end as on Windows", async () => {
    const test = await setup();
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "One" });
    await untilIdleOf(test, test.assetId);
    await test.window.client.execute("asset.close", { assetId: test.assetId });
    await test.settle();
    await test.platform.writeFile(LOG_0, (await test.platform.readText(LOG_0)).replaceAll("\n", "\r\n"));
    const reopened = await openAsset(test);
    expect(userTexts((await untilIdleOf(test, reopened)).items)).toEqual(["One"]);
    await test.window.client.execute("chat.send", { assetId: reopened, text: "Two" });
    await untilIdleOf(test, reopened);
    await test.settle();
    expect(userTexts(await loggedItems(test.platform))).toEqual(["One", "Two"]);
  });

  it("reads only the log files chat.json names", async () => {
    const test = await setup();
    for (const text of ["One", "Two"]) {
      await test.window.client.execute("chat.send", { assetId: test.assetId, text });
      await untilIdleOf(test, test.assetId);
    }
    await test.window.client.execute("asset.close", { assetId: test.assetId });
    await test.settle();
    const stray: ChatItem = { kind: "user", id: "stray", text: "Stray", comments: [], delivery: "turn" };
    await test.platform.writeFile(`${HERO_REVIEW}/chat/000001.jsonl`, `${JSON.stringify({ items: [stray] })}\n`);
    const reopened = await openAsset(test);
    expect(userTexts((await untilIdleOf(test, reopened)).items)).toEqual(["One", "Two"]);
  });

  it("removes every log file when the chat clears", async () => {
    const test = await setup();
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "One" });
    await untilIdleOf(test, test.assetId);
    await test.platform.writeFile(`${HERO_REVIEW}/chat/000040.jsonl`, "{}\n");
    await test.window.client.execute("chat.clear", { assetId: test.assetId });
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "Two" });
    await untilIdleOf(test, test.assetId);
    await test.settle();
    expect((await test.platform.list(`${HERO_REVIEW}/chat`)).map((entry) => entry.name)).toEqual(["000000.jsonl"]);
    expect(userTexts(await loggedItems(test.platform))).toEqual(["Two"]);
  });

  it("reminds the agent of a cut-off reply with the next message, however often the model opened before it", async () => {
    const test = await setup();
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "One" });
    await untilIdleOf(test, test.assetId);
    test.fake().onTurn = (turn) => {
      turn.item({ type: "agentMessage", id: `${turn.turnId}-reply`, text: "" }, "started");
      turn.delta(`${turn.turnId}-reply`, "Basalt is volcanic.");
      return new Promise(() => undefined);
    };
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "Facts" });
    await pump(test, 1_000, 3);
    const first = await reopen(test, test.assetId);
    const second = await reopen(test, first.assetId);
    test.fake().onTurn = (turn) => turn.complete();
    await test.window.client.execute("chat.send", { assetId: second.assetId, text: "Go on" });
    await untilIdleOf(test, second.assetId);
    const sent = test.fake().keptCalls("turn/start").at(-1)?.params as { input: { text?: string }[] };
    expect(sent.input.map((part) => part.text ?? "").join("\n")).toContain("It had said:\nBasalt is volcanic.");
  });
});
