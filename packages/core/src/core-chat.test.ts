import { AgentInstallError } from "@arcue/agents";
import { FakeRpcError } from "@arcue/agents/testing";
import type { ChatItem, EventPayload } from "@arcue/protocol";
import { CHAT_FORMAT } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import { handoffText } from "./chat";
import {
  blockItems,
  modelLine,
  newChatId,
  pump,
  restartChat,
  setupChat,
  storedChat,
  userTexts,
} from "./chat-test-support";
import { HELD_VERSIONS } from "./open-asset";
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
} from "./test-support";

const setup = setupChat;

describe("the conversation an agent starts from when it lost its own", () => {
  it("keeps the person's earlier message when the latest reply is long", () => {
    const text = handoffText(
      [
        { kind: "user", id: "u1", text: "Make the horns shorter", comments: [], delivery: "turn" },
        { kind: "agent", id: "a1", text: `Start ${"x".repeat(12_500)} end` },
      ],
      "ChatGPT",
    );
    expect(text).toContain("The person: Make the horns shorter");
    expect(text).toContain("ChatGPT: Start x");
    expect(text).toContain("x end");
    expect(text?.length).toBeLessThan(4_000);
  });

  it("keeps the latest part of a long conversation, and says that more came before", () => {
    const items: ChatItem[] = Array.from({ length: 40 }, (_, index) => ({
      kind: "user",
      id: `u${index}`,
      text: `Message ${index} ${"y".repeat(1_000)}`,
      comments: [],
      delivery: "turn",
    }));
    const text = handoffText(items, "ChatGPT") ?? "";
    expect(text.startsWith("…")).toBe(true);
    expect(text).toContain("Message 39");
    expect(text).not.toContain("Message 0 ");
    expect(text.length).toBeLessThanOrEqual(12_000 + 200);
  });
});

describe("agents", () => {
  it("reports no agents where none run, as in a browser, and has no chats there", async () => {
    const test = await startTestCore(heroFiles(), { database: true });
    const { providers } = await test.window.client.query("agent.status", {});
    expect(providers).toEqual([]);
    const assetId = await openAsset(test);
    const chatId = newChatId();
    await expect(test.window.client.query("chat.get", { chatId })).rejects.toMatchObject({ code: "unavailable" });
    await expect(test.window.client.execute("chat.send", { chatId, assetId, text: "Hi" })).rejects.toMatchObject({
      code: "unavailable",
      message: "Agents don't run here. Use the Arcue desktop app to chat.",
    });
    expect(await test.window.client.query("chat.list", {})).toEqual({ chats: [], next: null });
  });

  it("has no chats where the host keeps no database, and says so in a chat that takes no messages", async () => {
    const test = await setup({ database: false });
    const why = "Agents don't run here. Use the Arcue desktop app to chat.";
    expect(await test.state()).toMatchObject({
      frozen: why,
      items: [{ kind: "notice", tone: "warning", text: why }],
      status: "idle",
      earlier: null,
    });
    await expect(test.send("Hi")).rejects.toMatchObject({ code: "unavailable", message: why });
    for (const command of ["chat.rename", "chat.delete", "chat.restore", "chat.seen"] as const) {
      const args = command === "chat.rename" ? { chatId: test.chatId, title: "Name" } : { chatId: test.chatId };
      await expect(test.window.client.execute(command, args)).rejects.toMatchObject({ code: "unavailable" });
    }
    expect(await test.window.client.query("chat.list", {})).toEqual({ chats: [], next: null });
    expect(test.fakes).toEqual([]);
  });

  it("says that chats can't be kept in a chat that takes no messages where the database can't open", async () => {
    const test = await setup({
      database: () => {
        throw new Error("unable to open database file");
      },
    });
    const why = "Arcue couldn't open its saved chats. Restart Arcue to chat.";
    expect(await test.window.client.query("chat.list", {})).toEqual({ chats: [], next: null });
    expect(await test.state()).toMatchObject({
      frozen: why,
      items: [{ kind: "notice", tone: "warning", text: why }],
      status: "idle",
      queue: [],
      earlier: null,
    });
    await expect(test.send("Hi")).rejects.toMatchObject({ code: "unavailable", message: why });
    await expect(test.window.client.execute("chat.stop", { chatId: test.chatId })).rejects.toMatchObject({
      code: "unavailable",
      message: why,
    });
    expect(test.fakes.flatMap((fake) => fake.keptCalls("turn/start"))).toEqual([]);
    expect(test.errors.map(String)).toEqual([expect.stringContaining("could not be opened")]);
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

  it("stops before a sign-in when the window asks, so the person starts it with their own click", async () => {
    const test = await setup({ signedIn: false, connected: false });
    await expect(test.window.client.execute("agent.connect", { provider: "codex", signIn: false })).resolves.toEqual({
      url: null,
    });
    await test.settle();
    expect(test.fakes.flatMap((fake) => fake.calls("account/login/start"))).toHaveLength(0);
    expect((await test.window.client.query("agent.status", {})).providers[0]).toMatchObject({ state: "signed-out" });
    expect((await test.window.client.query("settings.get", {})).agents?.codex).toBeUndefined();

    const { url } = await test.window.client.execute("agent.connect", { provider: "codex" });
    expect(url).toMatch(/^https:\/\/auth\.openai\.com\//);
  });

  it("stops a setup the person cancels, and says so when ChatGPT is still missing after its download", async () => {
    let finish = () => {};
    const test = await setup({
      connected: false,
      missing: true,
      install: ({ signal }) =>
        new Promise<void>((resolve, reject) => {
          finish = resolve;
          signal.addEventListener("abort", () => reject(new AgentInstallError("network", "The download stopped.")));
        }),
    });
    const installing = async () => {
      for (let tries = 0; tries < 200; tries++) {
        const [status] = (await test.window.client.query("agent.status", {})).providers;
        if (status?.state === "installing") return;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error("The download never started.");
    };

    const cancelled = test.window.client.execute("agent.connect", { provider: "codex", signIn: false });
    await installing();
    await test.window.client.execute("agent.cancelInstall", { provider: "codex" });
    await expect(cancelled).resolves.toEqual({ url: null });
    expect((await test.window.client.query("agent.status", {})).providers[0]).toMatchObject({
      state: "missing",
      problem: null,
    });

    const finished = test.window.client.execute("agent.connect", { provider: "codex", signIn: false });
    await installing();
    finish();
    await expect(finished).rejects.toThrow();
    expect((await test.window.client.query("settings.get", {})).agents?.codex).toBeUndefined();
  });

  it("asks for the chosen model on each turn, and for the default one by name once the person goes back to it", async () => {
    const test = await setup();
    await test.window.client.execute("agent.check", { provider: "codex" });
    await test.settle();
    await expect(
      test.window.client.execute("agent.configure", { provider: "codex", model: "o-unknown" }),
    ).rejects.toThrow("doesn't offer");
    await test.window.client.execute("agent.configure", { provider: "codex", model: "gpt-5.5-mini" });
    await test.send("Small one");
    await test.untilIdle();
    await test.window.client.execute("agent.configure", { provider: "codex", model: null });
    await test.send("Default one");
    await test.untilIdle();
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
    await test.send("Think hard");
    await test.untilIdle();
    await test.window.client.execute("agent.configure", { provider: "codex", model: "gpt-5.5-mini" });
    await test.send("Small one");
    await test.untilIdle();
    expect((await test.window.client.query("settings.get", {})).agents).toEqual({
      codex: { connected: true, model: "gpt-5.5-mini", effort: "high" },
    });
    await test.window.client.execute("agent.configure", { provider: "codex", model: null });
    await test.send("Back to it");
    await test.untilIdle();
    await test.window.client.execute("agent.configure", { provider: "codex", effort: null });
    await test.send("Default again");
    await test.untilIdle();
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
    await expect(test.send("Hi")).rejects.toThrow("Set up ChatGPT");
    expect(test.fakes.flatMap((fake) => fake.keptCalls("turn/start"))).toEqual([]);
  });
});

describe("chat", () => {
  it("sends the message with the queued comments as a round, then streams the reply", async () => {
    const test = await setup({ prepare: (fake) => (fake.onEphemeralTurn = () => undefined) });
    const { assetId } = test;
    const { commentId: pinned } = await test.core.client.execute("comment.create", pinComment(assetId));
    const { commentId: loose } = await test.core.client.execute("comment.create", looseComment(assetId));
    expect(await test.state()).toMatchObject({ loading: false, items: [], title: null });
    expect(storedChat(test.sql(), test.chatId)).toBeNull();

    const sent = await test.send("Fix these two", { itemId: "arcue:user:shown-1" });
    expect(sent).toEqual({ delivered: "turn" });
    const state = await test.untilIdle();

    const review = await test.core.client.query("review.get", { assetId });
    expect(review.queue).toEqual([]);
    expect(review.rounds.map((round) => round.number)).toEqual([1]);
    const start = test.fake().keptCalls("turn/start")[0]?.params as {
      input: { type: string; text?: string; path?: string }[];
      clientUserMessageId: string;
    };
    expect(start.clientUserMessageId).toMatch(/^arcue:round-1-/);
    expect(start.input[0]).toEqual({ type: "text", text: "Fix these two", text_elements: [] });
    const prompt = await test.platform.readText(`${HERO_REVIEW}/rounds/round-1/prompt.md`);
    const { version } = (await test.core.client.query("asset.list", {})).assets[0] ?? { version: null };
    expect(start.input[1]?.text).toMatch(
      new RegExp(
        `^<arcue-review>\\nThe person is looking at "Hero.fbx" \\("${HERO}"\\), version ${version?.slice(0, 7)}\\.\\n\\n"Hero.fbx", as its file describes it:\\nThe model has 1 mesh`,
      ),
    );
    expect(start.input[1]?.text?.endsWith(`\n\n${prompt}\n</arcue-review>`)).toBe(true);
    expect(start.input.slice(2)).toEqual([{ type: "localImage", path: `${HERO_REVIEW}/rounds/round-1/${pinned}.png` }]);

    const key = await test.core.assetKey(assetId);
    expect(state.model).toEqual({ asset: key, name: "Hero.fbx", path: HERO });
    expect(state.items).toEqual([
      modelLine("arcue:user:shown-1", key),
      {
        kind: "user",
        id: "arcue:user:shown-1",
        text: "Fix these two",
        comments: [pinned, loose],
        round: 1,
        asset: key,
        delivery: "turn",
        turn: "turn-2",
      },
      { kind: "agent", id: "turn-2/turn-2-reply", text: "Hello there" },
      { kind: "turn", id: "turn-2/turn", outcome: "completed", durationMs: 1000 },
    ]);
    const stored = storedChat(test.sql(), test.chatId);
    expect(stored?.row).toMatchObject({
      provider: "codex",
      agent_thread: "thread-1",
      status: "idle",
      driver: null,
      preview: "Fix these two",
    });
    expect(stored?.head).toEqual({
      format: CHAT_FORMAT,
      queue: [],
      items: [],
      asset: key,
      path: HERO,
      cwd: "/work/game",
      open: { conversation: "thread-1#0", models: HERO },
    });
    expect(stored?.blocks).toEqual([state.items]);
    await expect(test.platform.exists(`${HERO_REVIEW}/chat.json`)).resolves.toBe(false);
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
    await test.send("Make it taller");
    await test.untilIdle();
    const saves = [];
    for (let step = 1; step <= HELD_VERSIONS + 1; step++) saves.push(await save(step / 10));
    expect((await summary())?.baseline).toBe(before);
    expect((await summary())?.earlierVersions).toContain(before);

    await test.send("A bit more");
    await test.untilIdle();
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
    await test.send("Make it wider");
    await test.untilIdle();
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

    await test.send("And taller");
    await test.untilIdle();
    await test.settle();
    expect(asked).toHaveLength(1);
    expect(storedChat(test.sql(), test.chatId)?.row.title).toBe("Wider thumb pose");
    expect(test.listed.at(-1)).toMatchObject({ id: test.chatId, title: "Wider thumb pose" });

    await test.window.client.execute("asset.close", { assetId });
    const reopened = await openAsset(test);
    expect((await test.state()).title).toBe("Wider thumb pose");

    const next = newChatId();
    expect((await test.state(next)).title).toBeNull();
    await test.send("Shorter horns", { chatId: next, assetId: reopened });
    await test.untilIdle(next);
    await test.settle();
    expect(asked).toHaveLength(2);
    expect(asked[1]).toContain("Their message: Shorter horns");
    expect((await test.state()).title).toBe("Wider thumb pose");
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
    await test.send("What is this?");
    await test.untilIdle();
    await test.send("And now?");
    await test.untilIdle();
    const thread = test.fake().keptCalls("thread/start")[0]?.params as { developerInstructions: string };
    expect(thread).toMatchObject({ approvalPolicy: "on-request", approvalsReviewer: "auto_review" });
    expect(thread.developerInstructions).not.toContain("Hero.fbx");
    expect(thread.developerInstructions).not.toContain("The model has");
    expect(thread.developerInstructions).toContain("Never wait or sleep for their answer.");
    const contexts = test
      .fake()
      .keptCalls("turn/start")
      .map((call) => (call.params as { input: { type: string; text?: string }[] }).input[1]?.text);
    const { version } = (await test.core.client.query("asset.list", {})).assets[0] ?? { version: null };
    const view = `The person is looking at "Hero.fbx" ("${HERO}"), version ${version?.slice(0, 7)}: the rest pose, from the left side, in wireframe.`;
    expect(contexts[0]).toMatch(/\n\n"Hero.fbx", as its file describes it:\nThe model has 1 mesh, /);
    expect(contexts[0]?.startsWith(`<arcue-review>\n${view}\n\n`)).toBe(true);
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
    await test.send("Hi");
    await test.untilIdle();
    const thread = test.fake().keptCalls("thread/start")[0]?.params as {
      developerInstructions: string;
      config: { mcp_servers: Record<string, { command: string; disabled_tools: string[] }> };
    };
    expect(thread.config.mcp_servers.arcue).toMatchObject({
      command: "/apps/arcue",
      env: { ARCUE_CHAT_ID: test.chatId },
      disabled_tools: ["send_round"],
    });
    expect(thread.developerInstructions).toContain("Arcue's own tools, the arcue MCP server, reach this Arcue");
    expect(thread.developerInstructions).toContain("Read the arcue-app skill before you change the model");
    expect(thread.developerInstructions).toContain("call open_model with compare: true");
    expect(thread.developerInstructions).toContain("Give them a model's absolute path");

    const without = await setup();
    await without.send("Hi");
    await without.untilIdle();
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

  it("removes unavailable tools from new and resumed instructions, including the first message after restart", async () => {
    const test = await setup({
      tools: { name: "arcue", command: "arcue", args: ["mcp"], env: {}, hidden: ["send_round"], guide: "arcue-app" },
      prepare: (fake) => {
        fake.beforeAnswer = (method, params) => {
          if ((method === "thread/start" || method === "thread/resume") && params.config)
            throw new FakeRpcError(-32600, "Invalid mcp_servers.arcue settings");
          return undefined;
        };
      },
    });
    for (const method of ["thread/start", "thread/resume"]) {
      const current = method === "thread/start" ? test : await restartChat(test);
      await current.send("Look again");
      const state = await current.untilIdle();
      const calls = test
        .fake()
        .keptCalls(method)
        .map((call) => JSON.stringify(call.params));
      expect(calls).toHaveLength(2);
      expect(calls[0]).toContain("call open_model");
      expect(calls[1]).not.toMatch(/mcp_servers|open_model|remember_blender|arcue-app/);
      expect(JSON.stringify(test.fake().keptCalls("turn/start"))).not.toMatch(/open_model|remember_blender|arcue-app/);
      expect(state.items).toContainEqual(
        expect.objectContaining({ kind: "notice", tone: "warning", text: expect.stringContaining("3D view") }),
      );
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
    await test.send("Smaller head");
    await test.untilIdle();
    const records = lines
      .filter((line) => line.startsWith("chat-trace "))
      .map((line) => JSON.parse(line.slice("chat-trace ".length)) as Record<string, unknown>);
    expect(records.map((record) => record.event)).toEqual(["sent", "started", "first-text", "step", "turn"]);
    expect(new Set(records.map((record) => record.chatId))).toEqual(new Set([test.chatId]));
    expect(new Set(records.map((record) => record.traceId)).size).toBe(1);
    expect(records[0]?.traceId).toMatch(/^trace_[0-9a-hjkmnp-tv-z]{26}$/);
    expect(records[1]?.thread).toEqual(expect.any(String));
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
    await test.send("Look");
    await test.untilIdle();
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
    await test.send("go");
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
    await test.send("go");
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
    await expect(test.send("  ")).rejects.toMatchObject({
      code: "invalid-input",
    });
  });

  it("refuses to send while signed out, before the comments leave the queue", async () => {
    const test = await setup({ signedIn: false });
    await test.window.client.execute("agent.check", { provider: "codex" });
    await test.settle();
    await test.core.client.execute("comment.create", pinComment(test.assetId));
    await expect(test.send("Fix")).rejects.toMatchObject({
      code: "unavailable",
      message: "Sign in to ChatGPT to chat.",
    });
    const review = await test.core.client.query("review.get", { assetId: test.assetId });
    expect(review.queue).toHaveLength(1);
    expect(review.rounds).toEqual([]);
  });

  it("says Codex is missing and refuses to send", async () => {
    const test = await setup({ missing: true });
    await test.window.client.execute("agent.check", { provider: "codex" });
    await test.settle();
    expect((await test.window.client.query("agent.status", {})).providers[0]?.state).toBe("missing");
    await expect(test.send("Hi")).rejects.toMatchObject({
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
    await test.send("Start");
    await test.settle();
    expect((await test.state()).status).toBe("working");
    expect(await test.send("Also the tail")).toEqual({
      delivered: "steer",
    });
    expect(await test.send("Then the head", { when: "queue" })).toEqual({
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

  it("queues a message once however often the window sends it with the same item id, after a restart too", async () => {
    const test = await setup({ prepare: (fake) => (fake.onTurn = () => undefined) });
    await test.send("Start");
    await test.settle();
    const later = { when: "queue" as const, itemId: "arcue:user:later" };
    expect(await test.send("Later", later)).toEqual({ delivered: "queue" });
    expect(await test.send("Later", later)).toEqual({ delivered: "queue" });
    expect((await test.state()).queue.map((entry) => entry.text)).toEqual(["Later"]);

    const again = await restartChat(test);
    expect(await again.send("Later", later)).toEqual({ delivered: "queue" });
    expect((await again.state()).queue.map((entry) => entry.text)).toEqual(["Later"]);
    await again.window.client.execute("chat.resume", { chatId: test.chatId });
    await test.settle();
    const users = (await again.state()).items.filter((item) => item.kind === "user");
    expect(users.map((item) => item.id).at(-1)).toBe("arcue:user:later");
    expect(await again.send("Later", later)).toEqual({ delivered: "turn" });
    expect(test.fake().keptCalls("turn/start")).toHaveLength(1);
    expect(userTexts((await again.state()).items)).toEqual(["Start", "Later"]);
  });

  it("holds the queue after a stop until the person resumes it", async () => {
    const test = await setup({ prepare: (fake) => (fake.onTurn = () => undefined) });
    await test.send("Start");
    await test.settle();
    await test.send("Later", { when: "queue" });
    await test.window.client.execute("chat.stop", { chatId: test.chatId });
    await test.settle();
    let state = await test.state();
    expect(state).toMatchObject({ status: "idle", paused: true, queue: [{ text: "Later" }] });
    expect(state.items.at(-1)).toMatchObject({ kind: "notice", tone: "info", text: "Stopped." });
    await test.window.client.execute("chat.resume", { chatId: test.chatId });
    await test.settle();
    state = await test.state();
    expect(state).toMatchObject({ status: "working", paused: false, queue: [] });
  });

  it("removes a queued message", async () => {
    const test = await setup({ prepare: (fake) => (fake.onTurn = () => undefined) });
    await test.send("Start");
    await test.settle();
    await test.send("Never mind", { when: "queue" });
    const [queued] = (await test.state()).queue;
    expect(await test.window.client.execute("chat.unqueue", { chatId: test.chatId, id: queued?.id ?? "" })).toEqual({
      queued: { id: queued?.id, text: "Never mind", asset: await test.core.assetKey(test.assetId) },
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
    await test.send("Widen");
    await test.settle();
    const state = await test.state();
    expect(state.status).toBe("waiting");
    const request = state.items.find((item) => item.kind === "request");
    expect(request).toMatchObject({ request: "edit", detail: "Write the FBX", state: "pending" });
    await test.window.client.execute("chat.answer", {
      chatId: test.chatId,
      itemId: request?.id ?? "",
      answer: { type: "decision", decision: "accept" },
    });
    await test.untilIdle();
    expect(answer).toEqual({ decision: "accept" });
    await expect(
      test.window.client.execute("chat.answer", {
        chatId: test.chatId,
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
    await test.send("go");
    const state = await test.untilIdle();
    expect(state.items.at(-1)).toMatchObject({
      kind: "notice",
      tone: "error",
      text: "You've hit your usage limit.",
      problem: { code: "limit" },
    });
  });

  it("keeps the conversation when its model closes, and goes on with it on the model that opens again", async () => {
    const test = await setup();
    await test.send("One");
    const before = await test.untilIdle();
    await test.window.client.execute("asset.close", { assetId: test.assetId });
    await test.settle();
    expect(await test.state()).toMatchObject({ status: "idle", items: before.items });
    const reopened = await openAsset(test);
    await test.send("Two", { assetId: reopened });
    const after = await test.untilIdle();
    expect(userTexts(after.items)).toEqual(["One", "Two"]);
    expect(test.fake().keptCalls("thread/start")).toHaveLength(1);
    expect(test.fake().calls("thread/resume")).toHaveLength(0);
  });

  it("shows the conversation it kept after a restart before the agent starts, and goes on with it", async () => {
    const test = await setup();
    await test.core.client.execute("comment.create", pinComment(test.assetId));
    await test.send("Fix it");
    const before = await test.untilIdle();
    const later = await restartChat(test);
    const resumes = () => test.fakes.flatMap((fake) => fake.calls("thread/resume")).length;
    const loaded = await later.state();
    expect(loaded.loading).toBe(false);
    expect(loaded.items).toEqual(before.items);
    expect(resumes()).toBe(0);

    await later.send("And the tail");
    const after = await later.untilIdle();
    expect(test.fake().calls("thread/resume").at(-1)?.params).toMatchObject({ threadId: "thread-1" });
    expect(after.items.slice(0, before.items.length)).toEqual(before.items);
    expect(after.items.at(-3)).toMatchObject({ kind: "user", text: "And the tail" });
  });

  it("leaves the chat files an earlier build kept beside the review as they are", async () => {
    const earlier = JSON.stringify({ format: 3, provider: "codex", threadId: "thread-7", queue: [], items: [] });
    const test = await setup({
      files: { [`${HERO_REVIEW}/chat.json`]: earlier, [`${HERO_REVIEW}/chat/000000.jsonl`]: "{}\n" },
    });
    await test.send("Fix it");
    await test.untilIdle();
    await test.window.client.execute("asset.close", { assetId: test.assetId });
    await test.settle();
    expect(await test.platform.readText(`${HERO_REVIEW}/chat.json`)).toBe(earlier);
    expect(await test.platform.readText(`${HERO_REVIEW}/chat/000000.jsonl`)).toBe("{}\n");
    expect((await test.window.client.query("chat.list", {})).chats.map((chat) => chat.id)).toEqual([test.chatId]);
  });

  it("gives a conversation it opens again the current instructions with the next message only, and no facts it had", async () => {
    const test = await setup();
    await test.send("One");
    await test.untilIdle();
    const later = await restartChat(test);
    for (const text of ["Two", "Three"]) {
      await later.send(text);
      await later.untilIdle();
    }
    const contexts = test.fakes
      .flatMap((fake) => fake.keptCalls("turn/start"))
      .map((call) => (call.params as { input: { text?: string }[] }).input[1]?.text ?? "");
    expect(contexts.map((context) => context.includes("Arcue's notes for this conversation"))).toEqual([
      false,
      true,
      false,
    ]);
    expect(contexts.map((context) => context.includes("The model has 1 mesh"))).toEqual([true, false, false]);
  });

  it("keeps a reply that quitting cut off, and tells the agent what it had said", async () => {
    let hold = true;
    const test = await setup({
      prepare: (fake) =>
        (fake.onTurn = (turn) => {
          if (!hold) return turn.complete();
          turn.item({ type: "agentMessage", id: `${turn.turnId}-reply`, text: "" }, "started");
          turn.delta(`${turn.turnId}-reply`, "1. Basalt is volcanic.");
          return new Promise(() => undefined);
        }),
    });
    await test.send("Facts");
    await test.settle();
    test.clock.advance(200);
    await test.settle();
    hold = false;
    const later = await restartChat(test);
    const saved = storedChat(test.sql(), test.chatId);
    expect(saved?.head.running).toBe(true);
    expect(saved?.head.items.at(-1)).toEqual({
      kind: "agent",
      id: "turn-2/turn-2-reply",
      text: "1. Basalt is volcanic.",
    });
    expect((await later.window.client.query("chat.list", {})).chats).toMatchObject([
      { id: test.chatId, status: "idle", unread: true },
    ]);

    const shown = (items: readonly ChatItem[]) => items.map((item) => (item.kind === "notice" ? item.text : item.kind));
    expect(shown((await later.state()).items)).toEqual(["model", "user", "agent", "Stopped before it finished."]);
    await later.send("Go on");
    await later.untilIdle();
    const next = test.fake().keptCalls("turn/start").at(-1)?.params as { input: { text?: string }[] };
    expect(next.input[1]?.text).toContain("It had said:\n1. Basalt is volcanic.");
    await test.settle();
    expect(storedChat(test.sql(), test.chatId)?.head).not.toHaveProperty("running");

    const again = await restartChat(test, later);
    expect(shown((await again.state()).items)).toEqual([
      "model",
      "user",
      "agent",
      "Stopped before it finished.",
      "user",
      "turn",
    ]);
  });

  it("keeps a running turn going when its model closes, and stops it when Arcue quits", async () => {
    const test = await setup({ prepare: (fake) => (fake.onTurn = () => undefined) });
    await test.send("Start");
    await test.settle();
    await test.window.client.execute("asset.close", { assetId: test.assetId });
    await test.settle();
    expect(test.fake().calls("turn/interrupt")).toHaveLength(0);
    expect((await test.state()).status).toBe("working");
    test.core.dispose();
    await test.settle();
    expect(test.fake().calls("turn/interrupt")).toHaveLength(1);
  });

  it("starts a new conversation in a new chat, and keeps the earlier chat", async () => {
    const test = await setup();
    await test.send("One");
    await test.untilIdle();
    const other = newChatId();
    await test.send("Two", { chatId: other });
    const state = await test.untilIdle(other);
    expect(userTexts(state.items)).toEqual(["Two"]);
    expect(userTexts((await test.state()).items)).toEqual(["One"]);
    expect(test.fake().keptCalls("thread/start")).toHaveLength(2);
  });

  it("fails the running turn when Codex stops, and starts it again for the next message", async () => {
    const test = await setup({ prepare: (fake) => (fake.onTurn = () => undefined) });
    await test.send("Start");
    await test.settle();
    test.fake().crash(null, "panicked");
    await test.settle();
    const state = await test.state();
    expect(state.status).toBe("idle");
    expect(state.items.at(-1)).toMatchObject({ kind: "notice", tone: "error", problem: { code: "stopped" } });
    await test.send("Again");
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
    await expect(test.send("Widen", { itemId: "arcue:user:widen" })).resolves.toEqual({ delivered: "turn" });
    const key = await test.core.assetKey(assetId);
    let state = await test.state();
    expect(state.status).toBe("working");
    expect(state.items).toEqual([
      modelLine("arcue:user:widen", key),
      { kind: "user", id: "arcue:user:widen", text: "Widen", comments: [commentId], asset: key, delivery: "turn" },
    ]);
    expect(state.model).toEqual({ asset: key, name: "Hero.fbx", path: HERO });
    await test.settle();
    release();
    state = await test.untilIdle();
    expect(state.items).toEqual([
      modelLine("arcue:user:widen", key),
      {
        kind: "user",
        id: "arcue:user:widen",
        text: "Widen",
        comments: [commentId],
        round: 1,
        asset: key,
        delivery: "turn",
        failed: "ChatGPT stopped.",
      },
    ]);
    expect(state).toMatchObject({ status: "idle", paused: true, queue: [] });
    await expect(
      test.window.client.execute("chat.unqueue", { chatId: test.chatId, id: "arcue:user:widen" }),
    ).rejects.toThrow("Send it instead");
    expect(storedChat(test.sql(), test.chatId)?.head).toMatchObject({
      queue: [{ text: "Widen", itemId: "arcue:user:widen", line: "Hero.fbx" }],
      items: [],
    });
    expect(storedChat(test.sql(), test.chatId)?.head).not.toHaveProperty("asset");
    const turnStarts = () => test.fakes.flatMap((fake) => fake.keptCalls("turn/start")).length;
    await expect(test.send("Widen", { itemId: "arcue:user:widen" })).resolves.toEqual({ delivered: "queue" });
    await test.window.client.execute("chat.resume", { chatId: test.chatId });
    await test.settle();
    expect(turnStarts()).toBe(1);
    await test.window.client.execute("chat.resume", { chatId: test.chatId, itemId: "arcue:user:widen" });
    await test.untilIdle();
    const sent = test.fakes[1]?.keptCalls("turn/start")[0]?.params as { input: { type: string; text?: string }[] };
    expect(sent.input.map((part) => part.text ?? "").join("\n")).toContain("<arcue-review>");
    state = await test.state();
    expect(state.queue).toEqual([]);
    expect(state.items.filter((item) => item.kind === "user" || item.kind === "model")).toEqual([
      modelLine("arcue:user:widen", key),
      {
        kind: "user",
        id: "arcue:user:widen",
        text: "Widen",
        comments: [commentId],
        round: 1,
        asset: key,
        delivery: "turn",
        turn: "turn-2",
      },
    ]);
    expect(storedChat(test.sql(), test.chatId)?.head).toMatchObject({ asset: key, path: HERO });
    await expect(test.send("Widen", { itemId: "arcue:user:widen" })).resolves.toEqual({ delivered: "turn" });
    await test.untilIdle();
    expect(turnStarts()).toBe(2);
  });

  it("refuses a message it could not save before the agent gets it, so the person keeps their text", async () => {
    const test = await setup();
    await test.send("One");
    await test.untilIdle();
    test.platform.failSql = (sql) => sql.startsWith("UPDATE chat SET head");
    await expect(test.send("Two", { itemId: "arcue:user:two" })).rejects.toThrow(
      "Arcue couldn't save this chat. Try again.",
    );
    const refused = await test.state();
    expect({ texts: userTexts(refused.items), status: refused.status }).toEqual({ texts: ["One"], status: "idle" });
    expect(test.fake().keptCalls("turn/start")).toHaveLength(1);
    test.platform.failSql = null;
    await test.send("Two", { itemId: "arcue:user:two" });
    expect(userTexts((await test.untilIdle()).items)).toEqual(["One", "Two"]);
    expect(userTexts(blockItems(test.sql(), test.chatId))).toEqual(["One", "Two"]);
  });

  it("starts no turn for a message whose chat it could not save once its round was, and keeps its comments", async () => {
    const test = await setup();
    const { commentId } = await test.core.client.execute("comment.create", pinComment(test.assetId));
    test.platform.beforeWrite = (path) => {
      if (path.includes("/rounds/")) test.platform.failSql = (sql) => sql.startsWith("UPDATE chat SET head");
    };
    await test.send("Fix", { itemId: "arcue:user:fix" });
    expect((await test.untilIdle()).items).toMatchObject([
      { kind: "model", id: "arcue:user:fix:model" },
      { id: "arcue:user:fix", comments: [commentId], round: 1, failed: "Arcue couldn't save this chat. Try again." },
    ]);
    expect(test.fakes.flatMap((fake) => fake.keptCalls("turn/start"))).toEqual([]);
    test.platform.beforeWrite = null;
    test.platform.failSql = null;
    await test.window.client.execute("chat.resume", { chatId: test.chatId, itemId: "arcue:user:fix" });
    const state = await test.untilIdle();
    expect(state.items[0]).toMatchObject({ kind: "model", id: "arcue:user:fix:model" });
    expect(state.items[1]).toMatchObject({ id: "arcue:user:fix", comments: [commentId], round: 1 });
    expect(state.items[1]).not.toHaveProperty("failed");
    expect(test.fake().keptCalls("turn/start")[0]?.params).toMatchObject({
      clientUserMessageId: expect.stringMatching(/^arcue:round-1-/),
    });
    const review = await test.window.client.query("review.get", { assetId: test.assetId });
    expect(review.rounds.map((round) => round.number)).toEqual([1]);
  });

  it("sends a new message while one that failed waits, and leaves that one for the person to send again", async () => {
    let refuse = true;
    const logs: string[] = [];
    const test = await setup({
      log: (line) => logs.push(line),
      prepare: (fake) => {
        fake.refuseTurn = () => (refuse ? new FakeRpcError(-32600, "refused") : null);
      },
    });
    await test.send("Taller", { itemId: "arcue:user:taller" });
    await test.untilIdle();
    refuse = false;
    await test.send("Wider", { itemId: "arcue:user:wider" });
    await test.untilIdle();
    const texts = () =>
      test
        .fake()
        .keptCalls("turn/start")
        .map((call) => (call.params as { input: { text: string }[] }).input[0]?.text);
    expect(texts()).toEqual(["Taller", "Wider"]);
    const state = await test.state();
    expect(state.items.filter((item) => item.kind === "user" || item.kind === "model")).toMatchObject([
      { id: "arcue:user:taller:model" },
      { id: "arcue:user:taller", failed: expect.any(String) },
      { id: "arcue:user:wider:model" },
      { id: "arcue:user:wider" },
    ]);
    expect(state.items.find((item) => item.id === "arcue:user:wider")).not.toHaveProperty("failed");
    await test.window.client.execute("chat.resume", { chatId: test.chatId, itemId: "arcue:user:taller" });
    await test.untilIdle();
    expect(texts()).toEqual(["Taller", "Wider", "Taller"]);
    const turns = logs
      .filter((line) => line.startsWith("chat-trace "))
      .map((line) => JSON.parse(line.slice("chat-trace ".length)) as Record<string, unknown>)
      .filter((entry) => entry.event === "turn");
    expect(turns.map((entry) => entry.outcome)).toEqual(["not sent", "completed", "completed"]);
    expect(new Set(turns.map((entry) => entry.traceId)).size).toBe(3);
    const shown = (await test.state()).items.filter((item) => item.kind === "user" || item.kind === "model");
    expect(shown.map((item) => item.id)).toEqual(["arcue:user:wider:model", "arcue:user:wider", "arcue:user:taller"]);
  });

  it("sends the screenshots of a message that waited from where its review went when the model was renamed", async () => {
    const test = await setup();
    const STRIKER_REVIEW = "/work/game/.arcue/reviews/Assets/Art/Striker.fbx";
    await test.send("One");
    await test.untilIdle();
    test.fake().refuseTurn = () => new FakeRpcError(-32603, "Usage limit reached.");
    const { commentId } = await test.core.client.execute("comment.create", pinComment(test.assetId));
    await test.send("Two", { itemId: "arcue:user:two" });
    expect((await test.untilIdle()).items.find((item) => item.id === "arcue:user:two")).toMatchObject({
      failed: "Usage limit reached.",
    });
    await test.platform.rename(HERO, "/work/game/Assets/Art/Striker.fbx");
    for (let round = 0; round < 40 && !(await test.platform.exists(STRIKER_REVIEW)); round++) {
      await pump(test, 300, 1);
    }
    await test.settle();
    test.fake().refuseTurn = () => null;
    await test.window.client.execute("chat.resume", { chatId: test.chatId, itemId: "arcue:user:two" });
    await test.untilIdle();
    const start = test.fake().keptCalls("turn/start").at(-1)?.params as { input: { type: string; path?: string }[] };
    const image = `${STRIKER_REVIEW}/rounds/round-1/${commentId}.png`;
    expect({
      images: start.input.filter((part) => part.type === "localImage").map((part) => part.path),
      there: await test.platform.exists(image),
    }).toEqual({ images: [image], there: true });
  });

  it("removes a message that never got sent, and shows one that waits after a restart", async () => {
    const test = await setup({
      prepare: (fake) => fake.handle("turn/start", () => Promise.reject(new Error("refused"))),
    });
    await test.send("Hello", { itemId: "arcue:user:hello" });
    await test.settle();
    expect((await test.state()).items.at(-1)).toMatchObject({ id: "arcue:user:hello", failed: expect.any(String) });
    const later = await restartChat(test);
    const state = await later.state();
    expect(state.items.at(-1)).toMatchObject({ kind: "user", id: "arcue:user:hello", text: "Hello" });
    expect(state).toMatchObject({ paused: true, queue: [] });
    await later.window.client.execute("chat.unqueue", { chatId: test.chatId, id: "arcue:user:hello" });
    expect(await later.state()).toMatchObject({ paused: false, queue: [], items: [] });
  });

  it("keeps waiting messages after a restart, and holds them until the person goes on", async () => {
    const test = await setup({ prepare: (fake) => (fake.onTurn = () => undefined) });
    await test.send("Start");
    await test.settle();
    await test.send("Later", { when: "queue" });
    await test.settle();
    const later = await restartChat(test);
    expect(await later.state()).toMatchObject({ paused: true, queue: [{ text: "Later" }], loading: false });
    await later.window.client.execute("chat.resume", { chatId: test.chatId });
    await test.settle();
    expect(
      test.fakes
        .flatMap((fake) => fake.keptCalls("turn/start"))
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
    await test.send("Start");
    await test.settle();
    expect(await test.send("Also the tail")).toEqual({
      delivered: "steer",
    });
    await test.window.client.execute("chat.stop", { chatId: test.chatId });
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
    await expect(test.send("Go")).resolves.toEqual({
      delivered: "turn",
    });
    await test.settle();
    await test.window.client.execute("chat.stop", { chatId: test.chatId });
    release();
    await test.settle();
    const state = await test.state();
    expect(state).toMatchObject({ status: "idle", paused: true, queue: [] });
    expect(state.items).toMatchObject([
      { kind: "model", name: "Hero.fbx" },
      { kind: "user", text: "Go", failed: "Stopped before ChatGPT got it." },
    ]);
    expect(test.fake().keptCalls("turn/start")).toHaveLength(0);
  });

  it("keeps a chat it cannot read as it is, and says so, until the person starts a new chat", async () => {
    const test = await setup();
    await test.send("One");
    await test.untilIdle();
    const later = await restartChat(test);
    test.sql().run("UPDATE chat SET head = ? WHERE id = ?", ["{ not json", test.chatId]);
    const state = await later.state();
    expect(state).toMatchObject({ loading: false, queue: [] });
    expect(userTexts(state.items)).toEqual(["One"]);
    expect(state.items.at(-1)).toMatchObject({
      kind: "notice",
      tone: "warning",
      text: expect.stringContaining("couldn't read this chat"),
    });
    await expect(later.send("Hi")).rejects.toThrow("couldn't read this chat");
    test.clock.advance(10_000);
    await test.settle();
    expect(test.sql().get("SELECT head FROM chat WHERE id = ?", [test.chatId])?.head).toBe("{ not json");

    const other = newChatId();
    await expect(later.send("Hi", { chatId: other })).resolves.toEqual({ delivered: "turn" });
    expect(userTexts((await later.untilIdle(other)).items)).toEqual(["Hi"]);
  });

  it("keeps a chat whose earlier turns it cannot read, and shows the rest", async () => {
    const test = await setup();
    for (const text of ["One", "Two"]) {
      await test.send(text);
      await test.untilIdle();
    }
    const later = await restartChat(test);
    test.sql().run("UPDATE chat_block SET items = ? WHERE chat_id = ? AND seq = 0", ["[{", test.chatId]);
    expect(userTexts((await later.state()).items)).toEqual(["Two"]);
    await later.send("Three");
    expect(userTexts((await later.untilIdle()).items)).toEqual(["Two", "Three"]);
  });

  it("keeps a chat a newer Arcue saved as it is, and asks to update, while a new chat works", async () => {
    const test = await setup();
    await test.send("One");
    await test.untilIdle();
    const later = await restartChat(test);
    const newer = JSON.stringify({ format: CHAT_FORMAT + 1, queue: [], items: [] });
    test.sql().run("UPDATE chat SET head = ? WHERE id = ?", [newer, test.chatId]);
    const state = await later.state();
    expect(state.frozen).toContain("newer version of Arcue");
    expect(state.items.at(-1)).toMatchObject({
      kind: "notice",
      text: expect.stringContaining("newer version of Arcue"),
    });
    await expect(later.send("Hi")).rejects.toThrow("newer version of Arcue");
    const fresh = newChatId();
    await later.send("Hi", { chatId: fresh });
    expect(userTexts((await later.untilIdle(fresh)).items)).toEqual(["Hi"]);
    test.clock.advance(10_000);
    await test.settle();
    expect(test.sql().get("SELECT head FROM chat WHERE id = ?", [test.chatId])?.head).toBe(newer);
  });

  it("opens a long chat with its latest turns, and reads the earlier ones a page at a time", async () => {
    const test = await setup();
    for (let turn = 1; turn <= 40; turn++) {
      await test.send(`Message ${turn}`);
      await test.untilIdle();
    }
    const whole = (await test.state()).items;
    expect(whole).toHaveLength(121);
    expect(whole.filter((item) => item.kind === "model")).toHaveLength(1);
    await test.settle();
    const stored = storedChat(test.sql(), test.chatId);
    expect(stored?.blocks).toHaveLength(40);
    expect(stored?.head.items).toEqual([]);
    expect(stored?.blocks.flat()).toEqual(whole);

    const later = await restartChat(test);
    const latest = await later.state();
    expect(latest.items).toEqual(whole.slice(-42));
    const pages: ChatItem[][] = [];
    let before = latest.earlier;
    while (before !== null) {
      const page = await later.window.client.query("chat.earlier", { chatId: test.chatId, before });
      pages.unshift(page.items);
      before = page.earlier;
    }
    expect(pages.map((page) => page.length)).toEqual([37, 42]);
    expect([...pages.flat(), ...latest.items]).toEqual(whole);

    await later.send("Message 41");
    await later.untilIdle();
    await test.settle();
    expect(blockItems(test.sql(), test.chatId)).toHaveLength(124);
    const again = await later.window.client.query("chat.earlier", {
      chatId: test.chatId,
      before: latest.earlier ?? "",
    });
    expect(again.items).toEqual(pages[1]);
    await expect(
      later.window.client.query("chat.earlier", { chatId: newChatId(), before: latest.earlier ?? "" }),
    ).resolves.toEqual({ items: [], earlier: null });
  });

  it("opens a chat that grew long since it opened from its latest page again, in the same conversation", async () => {
    const test = await setup();
    for (let turn = 1; turn <= 70; turn++) {
      await test.send(`Message ${turn}`);
      await test.untilIdle();
    }
    await test.settle();
    const whole = blockItems(test.sql(), test.chatId);
    expect(whole).toHaveLength(211);
    const shown = await test.state();
    expect(shown.items.length).toBeLessThan(60);
    expect(shown.items).toEqual(whole.slice(-shown.items.length));
    expect(shown.earlier).not.toBeNull();
    expect(test.changes.some((change) => change.type === "reset")).toBe(true);
    const resets = test.changes.filter((change) => change.type === "reset").length;
    await test.state();
    expect(test.changes.filter((change) => change.type === "reset")).toHaveLength(resets);
    await test.send("Message 71");
    expect(userTexts((await test.untilIdle()).items).at(-1)).toBe("Message 71");
    expect(test.fake().calls("thread/resume")).toEqual([]);
    expect(test.fake().keptCalls("thread/start")).toHaveLength(1);
  });

  it("shows a chat whose one turn holds over a page of items as it is at every look, in the same conversation", async () => {
    let long = true;
    const test = await setup({
      prepare: (fake) => {
        fake.onEphemeralTurn = () => undefined;
        fake.onTurn = (script) => {
          if (long)
            for (let i = 0; i < 230; i++)
              script.item({ type: "agentMessage", id: `${script.turnId}-m${i}`, text: `Step ${i}` });
          long = false;
          script.complete();
        };
      },
    });
    await test.send("Do a long job");
    await test.untilIdle();
    await pump(test);
    const resets = () => test.changes.filter((change) => change.type === "reset").length;
    const before = resets();
    for (let look = 0; look < 3; look++) expect((await test.state()).items).toHaveLength(233);
    expect(resets()).toBe(before);
    await test.send("Next");
    await test.untilIdle();
    await test.state();
    expect(resets()).toBe(before);
    expect(test.fake().calls("thread/resume")).toEqual([]);
    expect(test.fake().keptCalls("thread/start")).toHaveLength(1);
  });

  it("says so when Codex no longer has the earlier conversation", async () => {
    const test = await setup();
    await test.send("One");
    await test.untilIdle();
    test.fake().threads.delete("thread-1");
    const later = await restartChat(test);
    expect((await later.state()).items.map((item) => item.kind)).toEqual(["model", "user", "agent", "turn"]);

    await later.send("Two");
    const after = await later.untilIdle();
    expect(after.items.map((item) => item.kind)).toEqual([
      "model",
      "user",
      "agent",
      "turn",
      "user",
      "notice",
      "agent",
      "turn",
    ]);
    expect(after.items[5]).toMatchObject({
      text: "ChatGPT no longer had the earlier conversation, so a new one starts from the messages.",
    });
    const next = test.fake().keptCalls("turn/start").at(-1)?.params as { input: { text?: string }[] };
    expect(next.input[1]?.text).toContain(
      "Your conversation with the person so far, which you no longer have:\nThe person: One\n\nChatGPT: Hello there",
    );
    expect(next.input[1]?.text).not.toContain("The person: Two");
    expect(next.input[1]?.text).toContain('"Hero.fbx", as its file describes it:');
  });

  it("tells the person when Codex can only read where the model is", async () => {
    const test = await setup({ readOnlyFolders: ["/work/game"] });
    await test.send("Fix");
    const state = await test.untilIdle();
    expect(test.fake().keptCalls("thread/start")[0]?.params).toMatchObject({ sandbox: "read-only" });
    expect(state.items.slice(0, 3)).toMatchObject([
      { kind: "model", name: "Hero.fbx" },
      { kind: "user", text: "Fix" },
      { kind: "notice", text: "ChatGPT can read the files in this folder but not change them." },
    ]);
    await test.send("Again");
    expect((await test.untilIdle()).items.filter((item) => item.kind === "notice")).toHaveLength(1);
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
    await test.send("Build");
    await test.settle();
    expect((await test.state()).items.find((item) => item.kind === "step")).toMatchObject({ state: "running" });
    await test.window.client.execute("chat.stop", { chatId: test.chatId });
    await test.settle();
    expect((await test.state()).items.find((item) => item.kind === "step")).toMatchObject({ state: "stopped" });
  });

  it("opens the conversation again after Codex let go of it", async () => {
    const test = await setup();
    await test.send("One");
    await test.untilIdle();
    test.fake().notify("thread/closed", { threadId: "thread-1" });
    await test.settle();
    await test.send("Two");
    await test.untilIdle();
    expect(test.fake().calls("thread/resume")[0]?.params).toMatchObject({ threadId: "thread-1" });
    expect(test.fakes).toHaveLength(1);
  });
});
