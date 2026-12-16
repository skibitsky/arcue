import { AgentStartError, CodexProvider, type ToolServer } from "@arcue/agents";
import { FakeCodex, FakeRpcError } from "@arcue/agents/testing";
import type { ChatChange, ChatItem, ChatState, EventPayload } from "@arcue/protocol";
import { CHAT_FORMAT } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import type { MemoryPlatform } from "./memory-platform";
import { HELD_VERSIONS } from "./open-asset";
import type { AgentHost } from "./platform";
import {
  fakeAsset,
  HERO,
  HERO_REVIEW,
  heroFiles,
  heroSpec,
  looseComment,
  openAsset,
  pinComment,
  startTestCore,
  type TestCore,
} from "./test-support";

interface ChatTest extends TestCore {
  assetId: string;
  fakes: FakeCodex[];
  /** Whether each start of Codex used Arcue's own sign-in. */
  starts: boolean[];
  fake(): FakeCodex;
  changes: ChatChange[];
  state(): Promise<ChatState>;
  settle(): Promise<void>;
}

async function setup(
  options: {
    /** Whether the sign-in Codex's other apps share is signed in; true unless a test says otherwise. */
    signedIn?: boolean;
    /** Whether Arcue's own sign-in for Codex is signed in. */
    ownSignedIn?: boolean;
    missing?: boolean;
    readOnlyFolders?: string[];
    prepare?: (fake: FakeCodex) => void;
    /** Whether the person set Codex up in Arcue before; true unless a test says otherwise. */
    connected?: boolean;
    /** Whether that setup chose Arcue's own sign-in. */
    ownSignIn?: boolean;
    tools?: ToolServer;
    log?: (line: string) => void;
  } = {},
): Promise<ChatTest> {
  const fakes: FakeCodex[] = [];
  const starts: boolean[] = [];
  const agents: AgentHost = {
    createProviders: ({ clock, log }) => [
      new CodexProvider({
        clock,
        log,
        clientVersion: "0.2.0",
        ...(options.readOnlyFolders ? { readOnlyFolders: options.readOnlyFolders } : {}),
        start: async ({ ownSignIn }) => {
          if (options.missing) throw new AgentStartError("missing", "Codex is not installed.");
          starts.push(ownSignIn);
          const fake = new FakeCodex();
          fake.signedIn = ownSignIn ? (options.ownSignedIn ?? false) : (options.signedIn ?? true);
          options.prepare?.(fake);
          fakes.push(fake);
          return { channel: fake.channel };
        },
      }),
    ],
    ...(options.tools ? { tools: options.tools } : {}),
  };
  const connected = options.connected ?? true;
  const settings: Record<string, string> = connected
    ? {
        "/app-data/settings.json": JSON.stringify({
          agents: { codex: { connected, ...(options.ownSignIn ? { ownSignIn: true } : {}) } },
        }),
      }
    : {};
  const test = await startTestCore(
    { ...heroFiles(), ...settings },
    { agents, ...(options.log ? { core: { log: options.log } } : {}) },
  );
  const assetId = await openAsset(test);
  const changes: ChatChange[] = [];
  test.window.client.subscribe("chat.changed", (event: EventPayload<"chat.changed">) => {
    if (event.assetId === assetId) changes.push(...event.changes);
  });
  const settle = async () => {
    for (let index = 0; index < 30; index++) await Promise.resolve();
    await test.core.idle();
    for (let index = 0; index < 30; index++) await Promise.resolve();
  };
  return {
    ...test,
    assetId,
    fakes,
    starts,
    fake: () => {
      const last = fakes.at(-1);
      if (!last) throw new Error("Codex has not started.");
      return last;
    },
    changes,
    state: () => test.window.client.query("chat.get", { assetId }),
    settle,
  };
}

async function untilIdle(test: ChatTest): Promise<ChatState> {
  for (let attempt = 0; attempt < 20; attempt++) {
    await test.settle();
    test.clock.advance(100);
    const state = await test.state();
    if (state.status === "idle" && !state.loading) return state;
  }
  throw new Error(`The chat did not go idle: ${JSON.stringify(await test.state())}`);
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

function chunk<T>(list: readonly T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(list.length / size) }, (_, index) =>
    list.slice(index * size, (index + 1) * size),
  );
}

/** Every item the chat's log keeps, in order, read from its files. */
async function loggedItems(test: { platform: MemoryPlatform }): Promise<ChatItem[]> {
  const folder = `${HERO_REVIEW}/chat`;
  const files = (await test.platform.list(folder)).map((entry) => entry.name).sort();
  const items: ChatItem[] = [];
  for (const file of files) {
    for (const line of (await test.platform.readText(`${folder}/${file}`)).split("\n")) {
      if (line !== "") items.push(...(JSON.parse(line) as { items: ChatItem[] }).items);
    }
  }
  return items;
}

describe("agents", () => {
  it("reports no agents where none run, as in a browser", async () => {
    const test = await startTestCore(heroFiles());
    const { providers } = await test.window.client.query("agent.status", {});
    expect(providers).toEqual([]);
    const assetId = await openAsset(test);
    await expect(test.window.client.query("chat.get", { assetId })).rejects.toMatchObject({ code: "unavailable" });
  });

  it("starts Codex only when a window checks it, and tells every window what it found", async () => {
    const test = await setup();
    const statuses: string[] = [];
    test.window.client.subscribe("agent.changed", ({ status }) => statuses.push(status.state));
    const first = await test.window.client.query("agent.status", {});
    expect(first.providers[0]).toMatchObject({ provider: "codex", name: "ChatGPT", state: "stopped" });
    await test.settle();
    expect(test.fakes).toHaveLength(0);
    await test.window.client.execute("agent.check", { provider: "codex" });
    await test.settle();
    expect(statuses).toContain("ready");
    const { providers } = await test.window.client.query("agent.status", {});
    expect(providers[0]).toMatchObject({ state: "ready", account: { label: "artist@example.com" } });
  });

  it("connects an agent with the account it is signed in to, and signs in for Arcue alone after a sign-out", async () => {
    const test = await setup();
    await expect(test.window.client.execute("agent.connect", { provider: "codex" })).resolves.toEqual({ url: null });
    expect((await test.window.client.query("settings.get", {})).agents).toEqual({ codex: { connected: true } });
    await test.window.client.execute("agent.signOut", { provider: "codex" });
    await test.settle();
    expect((await test.window.client.query("settings.get", {})).agents).toEqual({ codex: { connected: false } });
    expect(test.starts).toEqual([false, true]);
    expect(test.fakes[0]?.calls("account/logout")).toHaveLength(0);
    expect((await test.window.client.query("agent.status", {})).providers[0]).toMatchObject({
      state: "signed-out",
      ownSignIn: true,
    });
  });

  it("sets up Codex's Windows sandbox when the person asks, or goes on without it", async () => {
    const test = await setup({
      prepare: (fake) => {
        fake.platformOs = "windows";
        fake.windowsSandbox = "updateRequired";
        fake.windowsSetup = { success: false, error: "The user declined UAC" };
      },
    });
    const sandbox = async () => (await test.window.client.query("agent.status", {})).providers[0]?.windowsSandbox;
    await test.window.client.execute("agent.check", { provider: "codex" });
    await test.settle();
    expect(await sandbox()).toBe("needed");
    await test.window.client.execute("agent.setUpWindowsSandbox", { provider: "codex" });
    await test.settle();
    expect(test.fake().calls("windowsSandbox/setupStart")).toHaveLength(1);
    expect(await sandbox()).toBe("failed");
    await test.window.client.execute("agent.skipWindowsSandbox", { provider: "codex" });
    expect(await sandbox()).toBeNull();
  });

  it("signs out of Arcue's own sign-in and stays on it, so the next sign-in can be another account", async () => {
    const test = await setup({ ownSignIn: true, ownSignedIn: true });
    await test.window.client.execute("agent.check", { provider: "codex" });
    await test.settle();
    expect((await test.window.client.query("agent.status", {})).providers[0]).toMatchObject({
      state: "ready",
      ownSignIn: true,
    });
    const own = test.fake();
    await test.window.client.execute("agent.signOut", { provider: "codex" });
    await test.settle();
    expect(own.calls("account/logout")).toHaveLength(1);
    expect((await test.window.client.query("settings.get", {})).agents).toEqual({ codex: { connected: false } });
    expect(test.starts).toEqual([true]);
    expect((await test.window.client.query("agent.status", {})).providers[0]).toMatchObject({
      state: "signed-out",
      ownSignIn: true,
    });
  });

  it("takes the account Codex is signed in to by itself, until the person signs out", async () => {
    const test = await setup({ connected: false });
    await test.window.client.execute("agent.check", { provider: "codex" });
    await test.settle();
    await test.core.idle();
    expect((await test.window.client.query("settings.get", {})).agents).toEqual({ codex: { connected: true } });
    await test.window.client.execute("agent.signOut", { provider: "codex" });
    await test.settle();
    await test.core.idle();
    expect((await test.window.client.query("settings.get", {})).agents).toEqual({ codex: { connected: false } });
    const { url } = await test.window.client.execute("agent.connect", { provider: "codex" });
    expect(url).toMatch(/^https:\/\/auth\.openai\.com\//);
    expect(test.starts).toEqual([false, true]);
  });

  it("connects once the sign-in it starts completes, and not when the person cancels it", async () => {
    const test = await setup({ signedIn: false, connected: false });
    const connected = async () => (await test.window.client.query("settings.get", {})).agents?.codex;
    const { url } = await test.window.client.execute("agent.connect", { provider: "codex" });
    expect(url).toMatch(/^https:\/\/auth\.openai\.com\//);
    expect(test.starts).toEqual([false, true]);
    await test.window.client.execute("agent.cancelSignIn", { provider: "codex" });
    await test.settle();
    expect(await connected()).toBeUndefined();
    await test.window.client.execute("agent.connect", { provider: "codex" });
    await test.window.client.execute("agent.connect", { provider: "codex" });
    await test.settle();
    test.fake().signedIn = true;
    test.fake().notify("account/login/completed", { loginId: "login-1", success: true, error: null });
    await test.settle();
    await test.core.idle();
    expect(await connected()).toEqual({ connected: true, ownSignIn: true });
    expect(test.starts.at(-1)).toBe(true);
    expect(test.fakes.slice(0, 1).flatMap((fake) => fake.calls("account/login/start"))).toHaveLength(0);
  });

  it("asks for the chosen model on each turn, and for the default one by name once the person goes back to it", async () => {
    const test = await setup();
    await test.window.client.execute("agent.check", { provider: "codex" });
    await test.settle();
    await expect(
      test.window.client.execute("agent.configure", { provider: "codex", model: "o-unknown" }),
    ).rejects.toThrow("doesn't offer");
    await test.window.client.execute("agent.configure", { provider: "codex", model: "gpt-5.5-mini" });
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "Small one" });
    await untilIdle(test);
    await test.window.client.execute("agent.configure", { provider: "codex", model: null });
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "Default one" });
    await untilIdle(test);
    const [first, second] = test.fake().keptCalls("turn/start");
    expect(first?.params).toMatchObject({ model: "gpt-5.5-mini", effort: "low" });
    expect(second?.params).toMatchObject({ model: "gpt-5.5", effort: "medium" });
    expect((await test.window.client.query("settings.get", {})).agents).toEqual({ codex: { connected: true } });
  });

  it("asks for the chosen effort wherever the model offers it, and for the model's default elsewhere", async () => {
    const test = await setup();
    await test.window.client.execute("agent.check", { provider: "codex" });
    await test.settle();
    await expect(test.window.client.execute("agent.configure", { provider: "codex", effort: "ultra" })).rejects.toThrow(
      "GPT-5.5 doesn't offer the effort ultra",
    );
    await expect(
      test.window.client.execute("agent.configure", { provider: "codex", model: "gpt-5.5-mini", effort: "high" }),
    ).rejects.toThrow("GPT-5.5 mini doesn't offer the effort high");
    await test.window.client.execute("agent.configure", { provider: "codex", effort: "high" });
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "Think hard" });
    await untilIdle(test);
    await test.window.client.execute("agent.configure", { provider: "codex", model: "gpt-5.5-mini" });
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "Small one" });
    await untilIdle(test);
    expect((await test.window.client.query("settings.get", {})).agents).toEqual({
      codex: { connected: true, model: "gpt-5.5-mini", effort: "high" },
    });
    await test.window.client.execute("agent.configure", { provider: "codex", model: null });
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "Back to it" });
    await untilIdle(test);
    await test.window.client.execute("agent.configure", { provider: "codex", effort: null });
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "Default again" });
    await untilIdle(test);
    expect(
      test
        .fake()
        .keptCalls("turn/start")
        .map((call) => call.params),
    ).toMatchObject([
      { model: "gpt-5.5", effort: "high" },
      { model: "gpt-5.5-mini", effort: "low" },
      { model: "gpt-5.5", effort: "high" },
      { model: "gpt-5.5", effort: "medium" },
    ]);
    expect((await test.window.client.query("settings.get", {})).agents).toEqual({ codex: { connected: true } });
  });

  it("refuses to chat with an agent the person hasn't set up in Arcue, even when Codex is signed in", async () => {
    const test = await setup({ connected: false });
    await expect(test.window.client.execute("chat.send", { assetId: test.assetId, text: "Hi" })).rejects.toThrow(
      "Set up ChatGPT",
    );
    expect(test.fakes.flatMap((fake) => fake.keptCalls("turn/start"))).toEqual([]);
  });
});

describe("chat", () => {
  it("sends the message with the queued comments as a round, then streams the reply", async () => {
    const test = await setup({ prepare: (fake) => (fake.onEphemeralTurn = () => undefined) });
    const { assetId } = test;
    const { commentId: pinned } = await test.core.client.execute("comment.create", pinComment(assetId));
    const { commentId: loose } = await test.core.client.execute("comment.create", looseComment(assetId));
    expect((await test.state()).loading).toBe(true);
    await test.settle();
    expect((await test.state()).loading).toBe(false);

    const sent = await test.window.client.execute("chat.send", {
      assetId,
      text: "Fix these two",
      itemId: "arcue:user:shown-1",
    });
    expect(sent).toEqual({ delivered: "turn" });
    const state = await untilIdle(test);

    const review = await test.core.client.query("review.get", { assetId });
    expect(review.queue).toEqual([]);
    expect(review.rounds.map((round) => round.number)).toEqual([1]);
    const start = test.fake().keptCalls("turn/start")[0]?.params as {
      input: { type: string; text?: string; path?: string }[];
      clientUserMessageId: string;
    };
    expect(start.clientUserMessageId).toBe("arcue:round-1");
    expect(start.input[0]).toEqual({ type: "text", text: "Fix these two", text_elements: [] });
    const prompt = await test.platform.readText(`${HERO_REVIEW}/rounds/round-1/prompt.md`);
    expect(start.input[1]?.text).toMatch(/^<arcue-review>\nThe model, as its file describes it:\nThe model has 1 mesh/);
    expect(start.input[1]?.text?.endsWith(`\n\n${prompt}\n</arcue-review>`)).toBe(true);
    expect(start.input.slice(2)).toEqual([{ type: "localImage", path: `${HERO_REVIEW}/rounds/round-1/${pinned}.png` }]);

    expect(state.items).toEqual([
      {
        kind: "user",
        id: "arcue:user:shown-1",
        text: "Fix these two",
        comments: [pinned, loose],
        round: 1,
        delivery: "turn",
        turn: "turn-2",
      },
      { kind: "agent", id: "turn-2/turn-2-reply", text: "Hello there" },
      { kind: "turn", id: "turn-2/turn", outcome: "completed", durationMs: 1000 },
    ]);
    const chatFile = JSON.parse(await test.platform.readText(`${HERO_REVIEW}/chat.json`));
    expect(chatFile).toEqual({
      format: CHAT_FORMAT,
      id: expect.stringMatching(/^chat_[0-9a-z]{26}$/),
      revision: expect.any(String),
      provider: "codex",
      threadId: "thread-1",
      queue: [],
      log: { id: expect.any(String), blocks: 1, files: [0] },
      items: [],
    });
    expect(await test.platform.readText(`${HERO_REVIEW}/chat/000000.jsonl`)).toBe(
      `${JSON.stringify({ items: state.items })}\n`,
    );
  });

  it("compares the agent's change with the version the person had when they wrote, however often it saved", async () => {
    const test = await setup();
    const { assetId } = test;
    const summary = async () => (await test.core.client.query("asset.list", {})).assets[0];
    const save = async (z: number) => {
      await test.platform.writeFile(
        HERO,
        fakeAsset({ ...heroSpec, meshes: [{ name: "Body", grid: 3, offset: [0, 0, z] }] }),
      );
      return (await test.core.client.execute("asset.reload", { assetId })).version;
    };
    const before = await save(0.05);
    await test.window.client.execute("chat.send", { assetId, text: "Make it taller" });
    await untilIdle(test);
    const saves = [];
    for (let step = 1; step <= HELD_VERSIONS + 1; step++) saves.push(await save(step / 10));
    expect((await summary())?.baseline).toBe(before);
    expect((await summary())?.earlierVersions).toContain(before);

    await test.window.client.execute("chat.send", { assetId, text: "A bit more" });
    await untilIdle(test);
    await save(1);
    expect((await summary())?.baseline).toBe(saves.at(-1));
  });

  it("names a chat from its first message with Codex's quickest model, keeps the name, and names a new chat again", async () => {
    const asked: string[] = [];
    const test = await setup({
      prepare: (fake) => {
        fake.onEphemeralTurn = (turn) => {
          asked.push(turn.input.map((part) => (part as { text?: string }).text ?? "").join("\n"));
          turn.item({ type: "agentMessage", id: `${turn.turnId}-name`, text: '"Wider thumb pose."\n' });
          turn.complete();
        };
      },
    });
    const { assetId } = test;
    await test.core.client.execute("comment.create", pinComment(assetId));
    await test.window.client.execute("chat.send", { assetId, text: "Make it wider" });
    await untilIdle(test);
    await test.settle();
    expect((await test.state()).title).toBe("Wider thumb pose");
    expect(test.changes).toContainEqual({ type: "title", title: "Wider thumb pose" });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("Hero.fbx");
    expect(asked[0]).toContain("Their message: Make it wider");
    expect(asked[0]).toContain("- The thumb bends outward.");
    const naming = test.fake().calls("turn/start").at(-1)?.params;
    expect(naming).toMatchObject({ model: "gpt-5.5-mini", effort: "low" });
    expect(test.fake().calls("thread/start").at(-1)?.params).toMatchObject({ ephemeral: true });

    await test.window.client.execute("chat.send", { assetId, text: "And taller" });
    await untilIdle(test);
    await test.settle();
    expect(asked).toHaveLength(1);
    const chatFile = JSON.parse(await test.platform.readText(`${HERO_REVIEW}/chat.json`));
    expect(chatFile.title).toBe("Wider thumb pose");

    await test.window.client.execute("asset.close", { assetId });
    const reopened = await openAsset(test);
    await test.window.client.query("chat.get", { assetId: reopened });
    await test.settle();
    expect((await test.window.client.query("chat.get", { assetId: reopened })).title).toBe("Wider thumb pose");

    await test.window.client.execute("chat.clear", { assetId: reopened });
    expect((await test.window.client.query("chat.get", { assetId: reopened })).title).toBeNull();
    await test.window.client.execute("chat.send", { assetId: reopened, text: "Shorter horns" });
    await untilIdleOf(test, reopened);
    await test.settle();
    expect(asked).toHaveLength(2);
    expect(asked[1]).toContain("Their message: Shorter horns");
  });

  it("tells Codex about the model with the first message, and what the person looks at when a message carries no comments", async () => {
    const test = await setup();
    const { assetId } = test;
    await test.settle();
    await test.window.client.execute("view.reportState", {
      assetId,
      state: {
        camera: { position: [3, 0, 0], target: [0, 0, 0], up: [0, 1, 0], fov: 40 },
        clip: null,
        frame: 0,
        range: null,
        display: { mode: "wireframe", skeleton: false },
        parts: { hidden: [], shown: [], isolated: null, lod: 0 },
        outlineOpen: false,
      },
    });
    await test.window.client.execute("chat.send", { assetId, text: "What is this?" });
    await untilIdle(test);
    await test.window.client.execute("chat.send", { assetId, text: "And now?" });
    await untilIdle(test);
    const thread = test.fake().keptCalls("thread/start")[0]?.params as { developerInstructions: string };
    expect(thread).toMatchObject({ approvalPolicy: "on-request", approvalsReviewer: "auto_review" });
    expect(thread.developerInstructions).toContain('They are looking at "Hero.fbx" (/work/game/Assets/Art/Hero.fbx).');
    expect(thread.developerInstructions).not.toContain("The model has");
    expect(thread.developerInstructions).toContain("Never wait or sleep for their answer.");
    const contexts = test
      .fake()
      .keptCalls("turn/start")
      .map((call) => (call.params as { input: { type: string; text?: string }[] }).input[1]?.text);
    const view = "The person is looking at the rest pose, from the left side, in wireframe.";
    expect(contexts[0]).toMatch(/^<arcue-review>\nThe model, as its file describes it:\nThe model has 1 mesh, /);
    expect(contexts[0]?.endsWith(`\n\n${view}\n</arcue-review>`)).toBe(true);
    expect(contexts[1]).toBe(`<arcue-review>\n${view}\n</arcue-review>`);
  });

  it("gives Codex Arcue's own tools where the host has them, and says what they are for", async () => {
    const tools = {
      name: "arcue",
      command: "/apps/arcue",
      args: ["mcp"],
      env: {},
      hidden: ["send_round"],
      guide: "arcue-app",
    };
    const test = await setup({ tools });
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "Hi" });
    await untilIdle(test);
    const thread = test.fake().keptCalls("thread/start")[0]?.params as {
      developerInstructions: string;
      config: { mcp_servers: Record<string, { command: string; disabled_tools: string[] }> };
    };
    expect(thread.config.mcp_servers.arcue).toMatchObject({ command: "/apps/arcue", disabled_tools: ["send_round"] });
    expect(thread.developerInstructions).toContain("Arcue's own tools, the arcue MCP server, reach this Arcue");
    expect(thread.developerInstructions).toContain("Read the arcue-app skill before you change the model");
    expect(thread.developerInstructions).toContain("call open_model with compare: true");

    const without = await setup();
    await without.window.client.execute("chat.send", { assetId: without.assetId, text: "Hi" });
    await untilIdle(without);
    const plain = without.fake().keptCalls("thread/start")[0]?.params as { developerInstructions: string };
    expect(plain).not.toHaveProperty("config");
    expect(plain.developerInstructions).not.toContain("MCP server");
    for (const instructions of [thread.developerInstructions, plain.developerInstructions]) {
      expect(instructions).toContain(
        "Arcue's own settings are in /app-data/settings.json, with a comment above each one",
      );
      expect(instructions).toContain("leave each agent's connected and ownSignIn to Arcue");
    }
  });

  it("logs each turn with its timings: the message, the first text, every step and how the turn ended", async () => {
    const lines: string[] = [];
    const test = await setup({
      log: (line) => lines.push(line),
      prepare: (fake) =>
        (fake.onTurn = async (turn) => {
          test.clock.advance(1500);
          turn.item({ type: "agentMessage", id: "a1", text: "" }, "started");
          turn.delta("a1", "Looking.");
          const shot = { type: "mcpToolCall", id: "m1", server: "arcue", tool: "screenshot", status: "inProgress" };
          turn.item(shot, "started");
          await Promise.resolve();
          test.clock.advance(134_000);
          turn.complete();
        }),
    });
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "Smaller head" });
    await untilIdle(test);
    const records = lines
      .filter((line) => line.startsWith("chat-trace "))
      .map((line) => JSON.parse(line.slice("chat-trace ".length)) as Record<string, unknown>);
    expect(records.map((record) => record.event)).toEqual(["sent", "started", "first-text", "step", "turn"]);
    expect(records[0]).toMatchObject({ asset: "Hero.fbx", mode: "turn", chars: 12 });
    expect(records[2]).toMatchObject({ afterMs: 1500 });
    expect(records[3]).toMatchObject({
      state: "stopped",
      ms: 134_000,
      title: "Used Arcue",
      detail: "arcue.screenshot",
    });
    expect(records[4]).toMatchObject({ outcome: "completed", steps: 1, stopped: 1 });
  });

  it("logs and counts a step once when Codex reports it finished as it starts and again as it completes", async () => {
    const lines: string[] = [];
    const test = await setup({
      log: (line) => lines.push(line),
      prepare: (fake) =>
        (fake.onTurn = (turn) => {
          const image = { type: "imageView", id: "v1", path: "/work/hands.png" };
          turn.item(image, "started");
          turn.item(image, "completed");
          turn.complete();
        }),
    });
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "Look" });
    await untilIdle(test);
    const records = lines
      .filter((line) => line.startsWith("chat-trace "))
      .map((line) => JSON.parse(line.slice("chat-trace ".length)) as Record<string, unknown>);
    expect(records.filter((record) => record.event === "step")).toEqual([
      expect.objectContaining({ state: "done", title: "Looked at hands.png" }),
    ]);
    expect(records.at(-1)).toMatchObject({ event: "turn", steps: 1 });
  });

  it("gathers streamed text, so windows get a few updates a second however fast it comes", async () => {
    const test = await setup({
      prepare: (fake) => {
        fake.onEphemeralTurn = () => undefined;
        fake.onTurn = (turn) => {
          turn.item({ type: "agentMessage", id: "m", text: "" }, "started");
          for (let index = 0; index < 100; index++) turn.delta("m", "x");
        };
      },
    });
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "go" });
    await test.settle();
    expect(test.changes.filter((change) => change.type === "append")).toEqual([]);
    test.clock.advance(100);
    await test.settle();
    const appends = test.changes.filter((change) => change.type === "append");
    expect(appends).toEqual([{ type: "append", itemId: "turn-2/m", text: "x".repeat(100) }]);
    expect((await test.state()).items.at(-1)).toEqual({ kind: "agent", id: "turn-2/m", text: "x".repeat(100) });
  });

  it("numbers the changes, so a window that reads the chat while text streams shows each part once", async () => {
    let more: () => void = () => {};
    const test = await setup({
      prepare: (fake) => {
        fake.onTurn = (turn) => {
          turn.item({ type: "agentMessage", id: "m", text: "" }, "started");
          turn.delta("m", "first ");
          more = () => turn.delta("m", "second");
        };
      },
    });
    const events: EventPayload<"chat.changed">[] = [];
    test.window.client.subscribe("chat.changed", (event: EventPayload<"chat.changed">) => events.push(event));
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "go" });
    await test.settle();
    await test.settle();
    const read = await test.state();
    expect(read.items.at(-1)).toEqual({ kind: "agent", id: "turn-2/m", text: "first " });
    more();
    await test.settle();
    test.clock.advance(100);
    await test.settle();
    const later = events.filter((event) => event.version > read.version);
    expect(later.flatMap((event) => event.changes)).toEqual([{ type: "append", itemId: "turn-2/m", text: "second" }]);
    expect(events.map((event) => event.version)).toEqual(events.map((_, index) => index + 1));
  });

  it("refuses an empty message", async () => {
    const test = await setup();
    await expect(test.window.client.execute("chat.send", { assetId: test.assetId, text: "  " })).rejects.toMatchObject({
      code: "invalid-input",
    });
  });

  it("refuses to send while signed out, before the comments leave the queue", async () => {
    const test = await setup({ signedIn: false });
    await test.window.client.execute("agent.check", { provider: "codex" });
    await test.settle();
    await test.core.client.execute("comment.create", pinComment(test.assetId));
    await expect(test.window.client.execute("chat.send", { assetId: test.assetId, text: "Fix" })).rejects.toMatchObject(
      {
        code: "unavailable",
        message: "Sign in to ChatGPT to chat.",
      },
    );
    const review = await test.core.client.query("review.get", { assetId: test.assetId });
    expect(review.queue).toHaveLength(1);
    expect(review.rounds).toEqual([]);
  });

  it("says Codex is missing and refuses to send", async () => {
    const test = await setup({ missing: true });
    await test.window.client.execute("agent.check", { provider: "codex" });
    await test.settle();
    expect((await test.window.client.query("agent.status", {})).providers[0]?.state).toBe("missing");
    await expect(test.window.client.execute("chat.send", { assetId: test.assetId, text: "Hi" })).rejects.toMatchObject({
      code: "unavailable",
      message: "Install ChatGPT to chat.",
    });
  });

  it("steers a running turn, and queues what Codex will not take until the turn ends", async () => {
    let finish: () => void = () => undefined;
    const test = await setup({
      prepare: (fake) => {
        fake.onTurn = (turn) => {
          finish = () => turn.complete();
        };
      },
    });
    const { assetId } = test;
    await test.window.client.execute("chat.send", { assetId, text: "Start" });
    await test.settle();
    expect((await test.state()).status).toBe("working");
    expect(await test.window.client.execute("chat.send", { assetId, text: "Also the tail" })).toEqual({
      delivered: "steer",
    });
    expect(await test.window.client.execute("chat.send", { assetId, text: "Then the head", when: "queue" })).toEqual({
      delivered: "queue",
    });
    let state = await test.state();
    expect(
      state.items.filter((item) => item.kind === "user").map((item) => item.kind === "user" && item.delivery),
    ).toEqual(["turn", "steer"]);
    const turns = state.items.flatMap((item) => (item.kind === "user" ? [item.turn] : []));
    expect(turns).toEqual([expect.stringMatching(/^turn-/), turns[0]]);
    expect(state.queue.map((entry) => entry.text)).toEqual(["Then the head"]);
    finish();
    await test.settle();
    state = await test.state();
    expect(state.queue).toEqual([]);
    expect(test.fake().keptCalls("turn/start")).toHaveLength(2);
    expect(state.status).toBe("working");
  });

  it("queues a message once however often the window sends it with the same item id", async () => {
    const test = await setup({ prepare: (fake) => (fake.onTurn = () => undefined) });
    const { assetId } = test;
    await test.window.client.execute("chat.send", { assetId, text: "Start" });
    await test.settle();
    const later = { assetId, text: "Later", when: "queue" as const, itemId: "arcue:user:later" };
    expect(await test.window.client.execute("chat.send", later)).toEqual({ delivered: "queue" });
    expect(await test.window.client.execute("chat.send", later)).toEqual({ delivered: "queue" });
    expect((await test.state()).queue.map((entry) => entry.text)).toEqual(["Later"]);
    await test.window.client.execute("chat.stop", { assetId });
    await untilIdle(test);
    await test.window.client.execute("chat.resume", { assetId });
    await test.settle();
    expect((await test.state()).items.filter((item) => item.kind === "user").map((item) => item.id)).toContain(
      "arcue:user:later",
    );
    expect(await test.window.client.execute("chat.send", later)).toEqual({ delivered: "turn" });
    expect(test.fake().keptCalls("turn/start")).toHaveLength(2);
  });

  it("holds the queue after a stop until the person resumes it", async () => {
    const test = await setup({ prepare: (fake) => (fake.onTurn = () => undefined) });
    const { assetId } = test;
    await test.window.client.execute("chat.send", { assetId, text: "Start" });
    await test.settle();
    await test.window.client.execute("chat.send", { assetId, text: "Later", when: "queue" });
    await test.window.client.execute("chat.stop", { assetId });
    await test.settle();
    let state = await test.state();
    expect(state).toMatchObject({ status: "idle", paused: true, queue: [{ text: "Later" }] });
    expect(state.items.at(-1)).toMatchObject({ kind: "notice", tone: "info", text: "Stopped." });
    await test.window.client.execute("chat.resume", { assetId });
    await test.settle();
    state = await test.state();
    expect(state).toMatchObject({ status: "working", paused: false, queue: [] });
  });

  it("removes a queued message", async () => {
    const test = await setup({ prepare: (fake) => (fake.onTurn = () => undefined) });
    const { assetId } = test;
    await test.window.client.execute("chat.send", { assetId, text: "Start" });
    await test.settle();
    await test.window.client.execute("chat.send", { assetId, text: "Never mind", when: "queue" });
    const [queued] = (await test.state()).queue;
    expect(await test.window.client.execute("chat.unqueue", { assetId, id: queued?.id ?? "" })).toEqual({
      queued: { id: queued?.id, text: "Never mind" },
    });
    expect((await test.state()).queue).toEqual([]);
  });

  it("shows an approval, waits for the person, and passes the answer on", async () => {
    let answer: unknown;
    const test = await setup({
      prepare: (fake) => {
        fake.onTurn = async (turn) => {
          answer = await turn.request("item/fileChange/requestApproval", { itemId: "f", reason: "Write the FBX" });
          turn.complete();
        };
      },
    });
    const { assetId } = test;
    await test.window.client.execute("chat.send", { assetId, text: "Widen" });
    await test.settle();
    const state = await test.state();
    expect(state.status).toBe("waiting");
    const request = state.items.find((item) => item.kind === "request");
    expect(request).toMatchObject({ request: "edit", detail: "Write the FBX", state: "pending" });
    await test.window.client.execute("chat.answer", {
      assetId,
      itemId: request?.id ?? "",
      answer: { type: "decision", decision: "accept" },
    });
    await untilIdle(test);
    expect(answer).toEqual({ decision: "accept" });
    await expect(
      test.window.client.execute("chat.answer", {
        assetId,
        itemId: request?.id ?? "",
        answer: { type: "decision", decision: "accept" },
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("shows why a turn failed, such as a usage limit", async () => {
    const test = await setup({
      prepare: (fake) => {
        fake.onTurn = (turn) =>
          turn.complete("failed", { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded" });
      },
    });
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "go" });
    const state = await untilIdle(test);
    expect(state.items.at(-1)).toMatchObject({
      kind: "notice",
      tone: "error",
      text: "You've hit your usage limit.",
      problem: { code: "limit" },
    });
  });

  it("shows the conversation it kept when the model opens again, before the agent starts, and goes on with it", async () => {
    const test = await setup();
    const { assetId } = test;
    await test.core.client.execute("comment.create", pinComment(assetId));
    await test.window.client.execute("chat.send", { assetId, text: "Fix it" });
    const before = await untilIdle(test);
    await test.window.client.execute("asset.close", { assetId });
    const fake = test.fake();
    const resumes = fake.calls("thread/resume").length;
    const reopened = await openAsset(test);
    await test.window.client.query("chat.get", { assetId: reopened });
    await test.settle();
    const loaded = await test.window.client.query("chat.get", { assetId: reopened });
    expect(loaded.loading).toBe(false);
    expect(loaded.items).toEqual(before.items);
    expect(fake.calls("thread/resume")).toHaveLength(resumes);

    await test.window.client.execute("chat.send", { assetId: reopened, text: "And the tail" });
    const after = await untilIdleOf(test, reopened);
    expect(fake.calls("thread/resume").at(-1)?.params).toMatchObject({ threadId: "thread-1" });
    expect(after.items.slice(0, before.items.length)).toEqual(before.items);
    expect(after.items.at(-3)).toMatchObject({ kind: "user", text: "And the tail" });
  });

  it("reads the conversation back from the agent for a chat an earlier build kept, with each message's comments", async () => {
    const test = await setup();
    const { assetId } = test;
    const { commentId } = await test.core.client.execute("comment.create", pinComment(assetId));
    await test.window.client.execute("chat.send", { assetId, text: "Fix it" });
    await untilIdle(test);
    await test.window.client.execute("asset.close", { assetId });
    await test.settle();
    const path = `${HERO_REVIEW}/chat.json`;
    const { items: _items, log: _log, ...earlier } = JSON.parse(await test.platform.readText(path));
    await test.platform.writeFile(path, JSON.stringify(earlier));
    await test.platform.remove(`${HERO_REVIEW}/chat`);
    const fake = test.fake();
    const reopened = await openAsset(test);
    const state = await test.window.client.query("chat.get", { assetId: reopened });
    expect(state.loading).toBe(true);
    await test.settle();
    const loaded = await test.window.client.query("chat.get", { assetId: reopened });
    expect(loaded.loading).toBe(false);
    await test.settle();
    expect(loaded.items).toEqual([
      { kind: "user", id: "turn-2/turn-2-user", text: "Fix it", comments: [commentId], round: 1, delivery: "turn" },
      { kind: "agent", id: "turn-2/turn-2-reply", text: "Hello there" },
      { kind: "turn", id: "turn-2/turn", outcome: "completed", durationMs: 1000 },
    ]);
    expect(fake.calls("thread/resume")[0]?.params).toMatchObject({ threadId: "thread-1" });
    expect(JSON.parse(await test.platform.readText(path)).items).toEqual([]);
    expect(await loggedItems(test)).toEqual(loaded.items);
  });

  it("gives a conversation it opens again the current instructions with the next message only", async () => {
    const test = await setup();
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "One" });
    await untilIdle(test);
    await test.window.client.execute("asset.close", { assetId: test.assetId });
    const reopened = await openAsset(test);
    await test.window.client.query("chat.get", { assetId: reopened });
    await test.settle();
    for (const text of ["Two", "Three"]) {
      await test.window.client.execute("chat.send", { assetId: reopened, text });
      await untilIdleOf(test, reopened);
    }
    const contexts = test
      .fake()
      .keptCalls("turn/start")
      .map((call) => (call.params as { input: { text?: string }[] }).input[1]?.text ?? "");
    expect(contexts.map((context) => context.includes("Arcue's notes for this conversation"))).toEqual([
      false,
      true,
      false,
    ]);
    expect(contexts[1]).toContain("The model has 1 mesh");
  });

  it("keeps a reply that closing the model cut off, and tells the agent what it had said", async () => {
    const test = await setup({
      prepare: (fake) =>
        (fake.onTurn = (turn) => {
          turn.item({ type: "agentMessage", id: `${turn.turnId}-reply`, text: "" }, "started");
          turn.delta(`${turn.turnId}-reply`, "1. Basalt is volcanic.");
          return new Promise(() => undefined);
        }),
    });
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "Facts" });
    await test.settle();
    test.clock.advance(200);
    await test.window.client.execute("asset.close", { assetId: test.assetId });
    await test.settle();
    const saved = JSON.parse(await test.platform.readText(`${HERO_REVIEW}/chat.json`));
    expect(saved.running).toBe(true);
    expect(saved.items.at(-1)).toEqual({ kind: "agent", id: "turn-2/turn-2-reply", text: "1. Basalt is volcanic." });

    const fake = test.fake();
    fake.onTurn = (turn) => turn.complete();
    const reopened = await openAsset(test);
    await test.window.client.query("chat.get", { assetId: reopened });
    await test.settle();
    const shown = (items: readonly ChatItem[]) => items.map((item) => (item.kind === "notice" ? item.text : item.kind));
    const loaded = await test.window.client.query("chat.get", { assetId: reopened });
    expect(shown(loaded.items)).toEqual(["user", "agent", "Stopped before it finished."]);
    await test.window.client.execute("chat.send", { assetId: reopened, text: "Go on" });
    await untilIdleOf(test, reopened);
    const next = fake.keptCalls("turn/start").at(-1)?.params as { input: { text?: string }[] };
    expect(next.input[1]?.text).toContain("It had said:\n1. Basalt is volcanic.");
    await test.settle();
    const after = JSON.parse(await test.platform.readText(`${HERO_REVIEW}/chat.json`));
    expect(after.running).toBeUndefined();

    await test.window.client.execute("asset.close", { assetId: reopened });
    const again = await openAsset(test);
    await test.window.client.query("chat.get", { assetId: again });
    await test.settle();
    const later = await test.window.client.query("chat.get", { assetId: again });
    expect(shown(later.items)).toEqual(["user", "agent", "Stopped before it finished.", "user", "turn"]);
  });

  it("stops a running turn when its model closes", async () => {
    const test = await setup({ prepare: (fake) => (fake.onTurn = () => undefined) });
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "Start" });
    await test.settle();
    await test.window.client.execute("asset.close", { assetId: test.assetId });
    await test.settle();
    expect(test.fake().calls("turn/interrupt")).toHaveLength(1);
  });

  it("clears the chat and starts a new conversation with the next message", async () => {
    const test = await setup();
    const { assetId } = test;
    await test.window.client.execute("chat.send", { assetId, text: "One" });
    await untilIdle(test);
    await test.window.client.execute("chat.clear", { assetId });
    expect((await test.state()).items).toEqual([]);
    await expect(test.platform.exists(`${HERO_REVIEW}/chat.json`)).resolves.toBe(false);
    await test.window.client.execute("chat.send", { assetId, text: "Two" });
    await untilIdle(test);
    expect(test.fake().keptCalls("thread/start")).toHaveLength(2);
  });

  it("fails the running turn when Codex stops, and starts it again for the next message", async () => {
    const test = await setup({ prepare: (fake) => (fake.onTurn = () => undefined) });
    const { assetId } = test;
    await test.window.client.execute("chat.send", { assetId, text: "Start" });
    await test.settle();
    test.fake().crash(null, "panicked");
    await test.settle();
    const state = await test.state();
    expect(state.status).toBe("idle");
    expect(state.items.at(-1)).toMatchObject({ kind: "notice", tone: "error", problem: { code: "stopped" } });
    await test.window.client.execute("chat.send", { assetId, text: "Again" });
    await test.settle();
    expect(test.fakes).toHaveLength(2);
    expect(test.fakes[1]?.calls("thread/resume")[0]?.params).toMatchObject({ threadId: "thread-1" });
  });

  it("shows a message at once, and keeps one whose turn Codex could not start where it shows, with why, until the person tries again", async () => {
    let crashOnStart = true;
    let release: () => void = () => undefined;
    const test = await setup({
      prepare: (fake) => {
        if (!crashOnStart) return;
        fake.handle("thread/start", async () => {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return { thread: { id: "thread-1", turns: [] }, sandbox: { type: "workspaceWrite" } };
        });
        fake.handle("turn/start", () => {
          crashOnStart = false;
          fake.crash(null, "panicked");
          return new Promise(() => undefined);
        });
      },
    });
    const { assetId } = test;
    const { commentId } = await test.core.client.execute("comment.create", pinComment(assetId));
    await expect(
      test.window.client.execute("chat.send", { assetId, text: "Widen", itemId: "arcue:user:widen" }),
    ).resolves.toEqual({ delivered: "turn" });
    let state = await test.state();
    expect(state.status).toBe("working");
    expect(state.items).toEqual([
      { kind: "user", id: "arcue:user:widen", text: "Widen", comments: [commentId], delivery: "turn" },
    ]);
    await test.settle();
    release();
    state = await untilIdle(test);
    expect(state.items).toEqual([
      {
        kind: "user",
        id: "arcue:user:widen",
        text: "Widen",
        comments: [commentId],
        round: 1,
        delivery: "turn",
        failed: "ChatGPT stopped.",
      },
    ]);
    expect(state).toMatchObject({ status: "idle", paused: true, queue: [] });
    await expect(test.window.client.execute("chat.unqueue", { assetId, id: "arcue:user:widen" })).rejects.toThrow(
      "Send it instead",
    );
    const chatFile = JSON.parse(await test.platform.readText(`${HERO_REVIEW}/chat.json`));
    expect(chatFile.queue).toMatchObject([{ text: "Widen", itemId: "arcue:user:widen" }]);
    const turnStarts = () => test.fakes.flatMap((fake) => fake.keptCalls("turn/start")).length;
    await expect(
      test.window.client.execute("chat.send", { assetId, text: "Widen", itemId: "arcue:user:widen" }),
    ).resolves.toEqual({ delivered: "queue" });
    await test.window.client.execute("chat.resume", { assetId });
    await test.settle();
    expect(turnStarts()).toBe(1);
    await test.window.client.execute("chat.resume", { assetId, itemId: "arcue:user:widen" });
    await untilIdle(test);
    const sent = test.fakes[1]?.keptCalls("turn/start")[0]?.params as { input: { type: string; text?: string }[] };
    expect(sent.input.map((part) => part.text ?? "").join("\n")).toContain("<arcue-review>");
    state = await test.state();
    expect(state.queue).toEqual([]);
    expect(state.items.filter((item) => item.kind === "user")).toEqual([
      {
        kind: "user",
        id: "arcue:user:widen",
        text: "Widen",
        comments: [commentId],
        round: 1,
        delivery: "turn",
        turn: "turn-2",
      },
    ]);
    await expect(
      test.window.client.execute("chat.send", { assetId, text: "Widen", itemId: "arcue:user:widen" }),
    ).resolves.toEqual({ delivered: "turn" });
    await untilIdle(test);
    expect(turnStarts()).toBe(2);
  });

  it("sends a new message while one that failed waits, and leaves that one for the person to send again", async () => {
    let refuse = true;
    const test = await setup({
      prepare: (fake) => {
        fake.refuseTurn = () => (refuse ? new FakeRpcError(-32600, "refused") : null);
      },
    });
    const { assetId } = test;
    await test.window.client.execute("chat.send", { assetId, text: "Taller", itemId: "arcue:user:taller" });
    await untilIdle(test);
    refuse = false;
    await test.window.client.execute("chat.send", { assetId, text: "Wider", itemId: "arcue:user:wider" });
    await untilIdle(test);
    const texts = () =>
      test
        .fake()
        .keptCalls("turn/start")
        .map((call) => (call.params as { input: { text: string }[] }).input[0]?.text);
    expect(texts()).toEqual(["Taller", "Wider"]);
    const state = await test.state();
    expect(state.items.filter((item) => item.kind === "user")).toMatchObject([
      { id: "arcue:user:taller", failed: expect.any(String) },
      { id: "arcue:user:wider" },
    ]);
    expect(state.items.find((item) => item.id === "arcue:user:wider")).not.toHaveProperty("failed");
    await test.window.client.execute("chat.resume", { assetId, itemId: "arcue:user:taller" });
    await untilIdle(test);
    expect(texts()).toEqual(["Taller", "Wider", "Taller"]);
    expect((await test.state()).items.filter((item) => item.kind === "user").map((item) => item.id)).toEqual([
      "arcue:user:wider",
      "arcue:user:taller",
    ]);
  });

  it("removes a message that never got sent, and shows one that waits after a restart", async () => {
    const test = await setup({
      prepare: (fake) => fake.handle("turn/start", () => Promise.reject(new Error("refused"))),
    });
    const { assetId } = test;
    await test.window.client.execute("chat.send", { assetId, text: "Hello", itemId: "arcue:user:hello" });
    await untilIdleOf(test, assetId);
    expect((await test.state()).items.at(-1)).toMatchObject({ id: "arcue:user:hello", failed: expect.any(String) });
    await test.window.client.execute("asset.close", { assetId });
    const reopened = await openAsset(test);
    await test.window.client.query("chat.get", { assetId: reopened });
    await test.settle();
    const state = await test.window.client.query("chat.get", { assetId: reopened });
    expect(state.items.at(-1)).toMatchObject({ kind: "user", id: "arcue:user:hello", text: "Hello" });
    expect(state).toMatchObject({ paused: true, queue: [] });
    await test.window.client.execute("chat.unqueue", { assetId: reopened, id: "arcue:user:hello" });
    expect(await test.window.client.query("chat.get", { assetId: reopened })).toMatchObject({
      paused: false,
      queue: [],
      items: [],
    });
  });

  it("keeps waiting messages when the model closes, and holds them when it opens again", async () => {
    const test = await setup({ prepare: (fake) => (fake.onTurn = () => undefined) });
    const { assetId } = test;
    await test.window.client.execute("chat.send", { assetId, text: "Start" });
    await test.settle();
    await test.window.client.execute("chat.send", { assetId, text: "Later", when: "queue" });
    await test.settle();
    await test.window.client.execute("asset.close", { assetId });
    const reopened = await openAsset(test);
    await test.window.client.query("chat.get", { assetId: reopened });
    await test.settle();
    const state = await test.window.client.query("chat.get", { assetId: reopened });
    expect(state).toMatchObject({ paused: true, queue: [{ text: "Later" }], loading: false });
    await test.window.client.execute("chat.resume", { assetId: reopened });
    await test.settle();
    expect(
      test
        .fake()
        .keptCalls("turn/start")
        .map((call) => (call.params as { input: { text: string }[] }).input[0]?.text),
    ).toEqual(["Start", "Later"]);
  });

  it("gives back a message sent while working that Codex never took, held after a stop", async () => {
    const test = await setup({
      prepare: (fake) => {
        fake.onTurn = () => undefined;
        fake.steerArrives = false;
      },
    });
    const { assetId } = test;
    await test.window.client.execute("chat.send", { assetId, text: "Start" });
    await test.settle();
    expect(await test.window.client.execute("chat.send", { assetId, text: "Also the tail" })).toEqual({
      delivered: "steer",
    });
    await test.window.client.execute("chat.stop", { assetId });
    await test.settle();
    expect(await test.state()).toMatchObject({ status: "idle", paused: true, queue: [{ text: "Also the tail" }] });
  });

  it("keeps a message the person stopped before it reached Codex where it shows, waiting to be sent", async () => {
    let release: () => void = () => undefined;
    const test = await setup({
      prepare: (fake) =>
        fake.handle(
          "thread/start",
          () =>
            new Promise((resolve) => {
              release = () => resolve({ thread: { id: "thread-9", turns: [] }, sandbox: { type: "workspaceWrite" } });
            }),
        ),
    });
    const { assetId } = test;
    await expect(test.window.client.execute("chat.send", { assetId, text: "Go" })).resolves.toEqual({
      delivered: "turn",
    });
    await test.settle();
    await test.window.client.execute("chat.stop", { assetId });
    release();
    await test.settle();
    const state = await test.state();
    expect(state).toMatchObject({ status: "idle", paused: true, queue: [] });
    expect(state.items).toMatchObject([{ kind: "user", text: "Go", failed: "Stopped before ChatGPT got it." }]);
    expect(test.fake().keptCalls("turn/start")).toHaveLength(0);
  });

  it("keeps a chat.json it cannot read as it is, and says so, until the person starts a new chat", async () => {
    const test = await setup();
    await test.window.client.execute("asset.close", { assetId: test.assetId });
    await test.platform.writeFile(`${HERO_REVIEW}/chat.json`, "{ not json");
    const reopened = await openAsset(test);
    await test.window.client.query("chat.get", { assetId: reopened });
    await test.settle();
    expect(await test.window.client.query("chat.get", { assetId: reopened })).toMatchObject({
      loading: false,
      items: [{ kind: "notice", tone: "warning", text: expect.stringContaining("couldn't read this chat") }],
      queue: [],
    });
    await expect(test.window.client.execute("chat.send", { assetId: reopened, text: "Hi" })).rejects.toThrow(
      "couldn't read this chat",
    );
    test.clock.advance(10_000);
    await test.settle();
    expect(await test.platform.readText(`${HERO_REVIEW}/chat.json`)).toBe("{ not json");

    await test.window.client.execute("chat.clear", { assetId: reopened });
    await expect(test.window.client.execute("chat.send", { assetId: reopened, text: "Hi" })).resolves.toEqual({
      delivered: "turn",
    });
    await untilIdleOf(test, reopened);
    expect(JSON.parse(await test.platform.readText(`${HERO_REVIEW}/chat.json`))).toMatchObject({ format: CHAT_FORMAT });
  });

  it("keeps a chat a newer Arcue saved as it is, and asks to update", async () => {
    const test = await setup();
    await test.window.client.execute("asset.close", { assetId: test.assetId });
    const newer = JSON.stringify({
      format: CHAT_FORMAT + 1,
      provider: "codex",
      threadId: "thread-7",
      queue: [],
      items: [],
    });
    await test.platform.writeFile(`${HERO_REVIEW}/chat.json`, newer);
    const reopened = await openAsset(test);
    await test.window.client.query("chat.get", { assetId: reopened });
    await test.settle();
    expect(await test.window.client.query("chat.get", { assetId: reopened })).toMatchObject({
      items: [{ kind: "notice", text: expect.stringContaining("newer version of Arcue") }],
      frozen: expect.stringContaining("newer version of Arcue"),
    });
    await expect(test.window.client.execute("chat.send", { assetId: reopened, text: "Hi" })).rejects.toThrow(
      "newer version of Arcue",
    );
    expect(await test.platform.readText(`${HERO_REVIEW}/chat.json`)).toBe(newer);
  });

  it("refuses a new chat over a chat a newer Arcue saved", async () => {
    const test = await setup();
    await test.window.client.execute("asset.close", { assetId: test.assetId });
    const newer = JSON.stringify({
      format: CHAT_FORMAT + 1,
      provider: "codex",
      threadId: "thread-7",
      queue: [],
      items: [],
    });
    await test.platform.writeFile(`${HERO_REVIEW}/chat.json`, newer);
    await test.platform.writeFile(`${HERO_REVIEW}/chat/000000.jsonl`, '{"items":[]}\n');
    const reopened = await openAsset(test);
    await untilIdleOf(test, reopened);
    await expect(test.window.client.execute("chat.clear", { assetId: reopened })).rejects.toThrow(
      "newer version of Arcue",
    );
    await test.settle();
    expect(await test.platform.readText(`${HERO_REVIEW}/chat.json`)).toBe(newer);
    expect(await test.platform.readText(`${HERO_REVIEW}/chat/000000.jsonl`)).toBe('{"items":[]}\n');
    expect((await test.window.client.query("chat.get", { assetId: reopened })).frozen).toContain("newer version");
  });

  it("reads the chat that came with an earlier path's review once review.relink brought it in, and goes on with it", async () => {
    const test = await setup();
    const { assetId } = test;
    await test.core.client.execute("comment.create", pinComment(assetId, "The thumb bends outward."));
    await test.window.client.execute("chat.send", { assetId, text: "One" });
    await untilIdle(test);
    await test.window.client.execute("asset.close", { assetId });
    await test.settle();
    await test.platform.remove(HERO);
    const striker = "/work/game/Assets/Art/Striker.fbx";
    await test.platform.writeFile(
      striker,
      fakeAsset({ ...heroSpec, clips: [{ name: "Armature|Charge", frames: 61 }] }),
    );
    const other = await openAsset(test, striker);
    const before = await untilIdleOf(test, other);
    const changes: ChatChange[] = [];
    const versions: number[] = [];
    test.window.client.subscribe("chat.changed", (event: EventPayload<"chat.changed">) => {
      if (event.assetId !== other) return;
      changes.push(...event.changes);
      versions.push(event.version);
    });
    await test.window.client.execute("review.relink", { assetId: other, from: HERO });
    const relinked = await untilIdleOf(test, other);
    expect(relinked.items.map((item) => (item.kind === "user" ? item.text : item.kind))).toEqual([
      "One",
      "agent",
      "turn",
    ]);
    expect(changes.filter((change) => change.type === "reset").at(-1)).toMatchObject({ state: { loading: false } });
    expect(versions).toEqual(versions.map((_, index) => before.version + index + 1));
    await test.window.client.execute("chat.send", { assetId: other, text: "Two" });
    const state = await untilIdleOf(test, other);
    expect(state.frozen).toBeNull();
    await test.settle();
    const saved = JSON.parse(
      await test.platform.readText("/work/game/.arcue/reviews/Assets/Art/Striker.fbx/chat.json"),
    );
    expect(saved.threadId).toBe("thread-1");
  });

  it("opens a long chat with its latest turns, and reads the earlier ones a file at a time", async () => {
    const test = await setup();
    for (let turn = 1; turn <= 40; turn++) {
      await test.window.client.execute("chat.send", { assetId: test.assetId, text: `Message ${turn}` });
      await untilIdle(test);
    }
    const whole = (await test.state()).items;
    expect(whole).toHaveLength(120);
    await test.window.client.execute("asset.close", { assetId: test.assetId });
    await test.settle();
    expect((await test.platform.list(`${HERO_REVIEW}/chat`)).map((entry) => entry.name)).toEqual([
      "000000.jsonl",
      "000016.jsonl",
      "000032.jsonl",
    ]);
    expect(JSON.parse(await test.platform.readText(`${HERO_REVIEW}/chat.json`))).toMatchObject({
      log: { blocks: 40 },
      items: [],
    });
    expect(await loggedItems(test)).toEqual(whole);

    const reopened = await openAsset(test);
    const latest = await untilIdleOf(test, reopened);
    expect(latest.items).toEqual(whole.slice(-24));
    expect(test.fake().calls("thread/resume")).toHaveLength(0);
    const pages: ChatItem[][] = [];
    let before = latest.earlier;
    while (before !== null) {
      const page = await test.window.client.query("chat.earlier", { assetId: reopened, before });
      pages.unshift(page.items);
      before = page.earlier;
    }
    expect(pages.map((page) => page.length)).toEqual([48, 48]);
    expect([...pages.flat(), ...latest.items]).toEqual(whole);

    await test.window.client.execute("chat.send", { assetId: reopened, text: "Message 41" });
    await untilIdleOf(test, reopened);
    await test.settle();
    expect((await loggedItems(test)).length).toBe(123);
    const firstFile = chunk(pages[0] ?? [], 3).map((items) => JSON.stringify({ items }));
    expect(await test.platform.readText(`${HERO_REVIEW}/chat/000000.jsonl`)).toBe(`${firstFile.join("\n")}\n`);

    const cursor = (await test.window.client.query("chat.get", { assetId: reopened })).earlier;
    await test.window.client.execute("chat.clear", { assetId: reopened });
    await test.settle();
    await expect(test.platform.exists(`${HERO_REVIEW}/chat`)).resolves.toBe(false);
    await expect(
      test.window.client.query("chat.earlier", { assetId: reopened, before: cursor ?? "" }),
    ).resolves.toEqual({ items: [], earlier: null });
  });

  it("leaves out turns a log file has past the count chat.json gives, as when Arcue closed between the two", async () => {
    const test = await setup();
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "One" });
    await untilIdle(test);
    await test.window.client.execute("asset.close", { assetId: test.assetId });
    await test.settle();
    const file = `${HERO_REVIEW}/chat/000000.jsonl`;
    const stray = { kind: "agent", id: "stray", text: "Never counted" };
    await test.platform.writeFile(file, `${await test.platform.readText(file)}${JSON.stringify({ items: [stray] })}\n`);
    const reopened = await openAsset(test);
    const state = await untilIdleOf(test, reopened);
    expect(state.items.map((item) => item.id)).not.toContain("stray");
    await test.window.client.execute("chat.send", { assetId: reopened, text: "Two" });
    await untilIdleOf(test, reopened);
    await test.settle();
    const logged = await loggedItems(test);
    expect(logged.map((item) => item.id)).not.toContain("stray");
    expect(logged.filter((item) => item.kind === "user").map((item) => item.kind === "user" && item.text)).toEqual([
      "One",
      "Two",
    ]);
  });

  it("says so when Codex no longer has the earlier conversation", async () => {
    const test = await setup();
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "One" });
    await untilIdle(test);
    await test.window.client.execute("asset.close", { assetId: test.assetId });
    test.fake().threads.delete("thread-1");
    const reopened = await openAsset(test);
    await test.window.client.query("chat.get", { assetId: reopened });
    await test.settle();
    const state = await test.window.client.query("chat.get", { assetId: reopened });
    expect(state.items.map((item) => item.kind)).toEqual(["user", "agent", "turn"]);

    await test.window.client.execute("chat.send", { assetId: reopened, text: "Two" });
    const after = await untilIdleOf(test, reopened);
    expect(after.items.map((item) => item.kind)).toEqual(["user", "agent", "turn", "user", "notice", "agent", "turn"]);
    expect(after.items[4]).toMatchObject({
      text: "ChatGPT no longer had the earlier conversation, so a new one starts from the messages.",
    });
    const next = test.fake().keptCalls("turn/start").at(-1)?.params as { input: { text?: string }[] };
    expect(next.input[1]?.text).toContain(
      "Your conversation with the person so far, which you no longer have:\nThe person: One\n\nChatGPT: Hello there",
    );
    expect(next.input[1]?.text).not.toContain("The person: Two");
  });

  it("tells the person when Codex can only read where the model is", async () => {
    const test = await setup({ readOnlyFolders: ["/work/game"] });
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "Fix" });
    const state = await untilIdle(test);
    expect(test.fake().keptCalls("thread/start")[0]?.params).toMatchObject({ sandbox: "read-only" });
    expect(state.items.slice(0, 2)).toMatchObject([
      { kind: "user", text: "Fix" },
      { kind: "notice", text: "ChatGPT can read the files in this folder but not change them." },
    ]);
  });

  it("marks a step still running as stopped when the turn stops", async () => {
    const test = await setup({
      prepare: (fake) => {
        fake.onTurn = (turn) => {
          turn.item(
            { type: "commandExecution", id: "c", command: "make", status: "inProgress", commandActions: [] },
            "started",
          );
        };
      },
    });
    await test.window.client.execute("chat.send", { assetId: test.assetId, text: "Build" });
    await test.settle();
    expect((await test.state()).items.find((item) => item.kind === "step")).toMatchObject({ state: "running" });
    await test.window.client.execute("chat.stop", { assetId: test.assetId });
    await test.settle();
    expect((await test.state()).items.find((item) => item.kind === "step")).toMatchObject({ state: "stopped" });
  });

  it("opens the conversation again after Codex let go of it", async () => {
    const test = await setup();
    const { assetId } = test;
    await test.window.client.execute("chat.send", { assetId, text: "One" });
    await untilIdle(test);
    test.fake().notify("thread/closed", { threadId: "thread-1" });
    await test.settle();
    await test.window.client.execute("chat.send", { assetId, text: "Two" });
    await untilIdle(test);
    expect(test.fake().calls("thread/resume")[0]?.params).toMatchObject({ threadId: "thread-1" });
    expect(test.fakes).toHaveLength(1);
  });
});
