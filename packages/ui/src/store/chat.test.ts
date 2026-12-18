import type {
  AssetSummary,
  ChatChange,
  ChatItem,
  ChatState,
  CoreClient,
  QueryInput,
  QueryName,
  QueryOutput,
  ReviewFile,
} from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import {
  AgentsStore,
  applyChatChanges,
  ChatSession,
  chatModelOf,
  movesOn,
  type OpenModel,
  type OpenModels,
  openModelOf,
  pendingModelLine,
} from "./chat";
import { Store } from "./observable";

const CHAT = "chat_01m4gp93004tff59tdwh9edd1r";
const HERO: OpenModel = { assetId: "a1", key: null, path: "/models/Hero.fbx", name: "Hero.fbx" };

function chat(overrides: Partial<ChatState> = {}): ChatState {
  return {
    version: 0,
    provider: "codex",
    status: "idle",
    startedAt: null,
    items: [],
    queue: [],
    paused: false,
    loading: false,
    retrying: null,
    title: null,
    earlier: null,
    frozen: null,
    model: null,
    ...overrides,
  };
}

describe("applyChatChanges", () => {
  it("adds and replaces items, appends text, and keeps unchanged items as they were", () => {
    const user: ChatItem = { kind: "user", id: "u", text: "Hi", comments: [], delivery: "turn" };
    const start = chat({ items: [user] });
    const next = applyChatChanges(start, [
      { type: "item", item: { kind: "agent", id: "a", text: "Hel" } },
      { type: "append", itemId: "a", text: "lo" },
      { type: "item", item: { kind: "step", id: "s", tool: "command", title: "Ran ls", state: "running" } },
      { type: "item", item: { kind: "step", id: "s", tool: "command", title: "Ran ls", state: "done" } },
      { type: "append", itemId: "b", text: "New" },
    ]);
    expect(next.items).toEqual([
      user,
      { kind: "agent", id: "a", text: "Hello" },
      { kind: "step", id: "s", tool: "command", title: "Ran ls", state: "done" },
      { kind: "agent", id: "b", text: "New" },
    ]);
    expect(next.items[0]).toBe(user);
    expect(start.items).toEqual([user]);
  });

  it("takes a reset whole and a state change over the fields it names", () => {
    const reset = chat({ items: [{ kind: "agent", id: "x", text: "Fresh" }] });
    const changes: ChatChange[] = [
      { type: "item", item: { kind: "agent", id: "old", text: "Gone" } },
      { type: "reset", state: reset },
      {
        type: "state",
        status: "working",
        startedAt: 5,
        queue: [{ id: "q", text: "Next" }],
        paused: false,
        loading: false,
        retrying: null,
      },
    ];
    const next = applyChatChanges(chat(), changes);
    expect(next.items).toBe(reset.items);
    expect(next.status).toBe("working");
    expect(next.queue).toEqual([{ id: "q", text: "Next" }]);
  });
});

class ChatCore {
  reads: ((state: ChatState) => void)[] = [];
  readonly client = {
    query: <Name extends QueryName>(_name: Name, _input: QueryInput<Name>) =>
      new Promise<QueryOutput<Name>>((resolve) => {
        this.reads.push((state) => resolve(state as QueryOutput<Name>));
      }),
  } as unknown as CoreClient;

  answer(state: ChatState): void {
    const read = this.reads.shift();
    if (!read) throw new Error("No read waits.");
    read(state);
  }
}

const append = (text: string): ChatChange[] => [{ type: "append", itemId: "a", text }];
const agentText = (session: ChatSession) => {
  const item = session.state.get().chat?.items[0];
  return item?.kind === "agent" ? item.text : null;
};

describe("ChatSession", () => {
  it("applies changes that arrive during a read only if the state read does not hold them", async () => {
    const core = new ChatCore();
    const session = new ChatSession(CHAT, core.client);
    const loading = session.load();
    session.apply(3, append(" two"));
    session.apply(4, append(" three"));
    core.answer(chat({ version: 3, items: [{ kind: "agent", id: "a", text: "one two" }] }));
    await loading;
    expect(agentText(session)).toBe("one two three");
    expect(session.state.get().chat?.version).toBe(4);
    session.apply(4, append(" again"));
    session.apply(5, append(" four"));
    expect(agentText(session)).toBe("one two three four");
  });

  it("reads the chat again after a gap, and shows the chat it has until then", async () => {
    const core = new ChatCore();
    const session = new ChatSession(CHAT, core.client);
    const loading = session.load();
    core.answer(chat({ version: 1, items: [{ kind: "agent", id: "a", text: "one" }] }));
    await loading;
    session.apply(3, append(" three"));
    expect(core.reads).toHaveLength(1);
    expect(agentText(session)).toBe("one");
    core.answer(chat({ version: 2, items: [{ kind: "agent", id: "a", text: "one two" }] }));
    await Promise.resolve();
    await Promise.resolve();
    expect(agentText(session)).toBe("one two three");
  });
});

describe("ChatSession for a new chat", () => {
  it("shows a chat the window named as new without reading it, and reads it once it may have missed changes", async () => {
    const core = new ChatCore();
    const session = new ChatSession(CHAT, core.client);
    session.showNew("codex");
    expect(session.state.get().chat).toMatchObject({ provider: "codex", items: [], status: "idle" });
    expect(session.isEmpty()).toBe(true);
    await session.load();
    await session.refresh();
    expect(core.reads).toHaveLength(0);
    session.markStale();
    const refreshing = session.refresh();
    void session.refresh();
    expect(core.reads).toHaveLength(1);
    core.answer(chat({ version: 1, items: [{ kind: "agent", id: "a", text: "Hi" }] }));
    await refreshing;
    expect(session.isEmpty()).toBe(false);
  });

  it("sends with its own chat id and the model on screen", async () => {
    const inputs: unknown[] = [];
    const client = {
      query: () => Promise.resolve(chat({ version: 1 })),
      execute: (_name: string, input: unknown) => {
        inputs.push(input);
        return Promise.resolve({ delivered: "turn" });
      },
    } as unknown as CoreClient;
    const session = new ChatSession(CHAT, client);
    session.showNew("codex");
    const sending = session.send({ ...HERO, assetId: "a2" }, "Make it taller");
    expect(session.isEmpty()).toBe(false);
    await sending;
    expect(inputs).toEqual([
      { chatId: CHAT, assetId: "a2", text: "Make it taller", when: "now", itemId: expect.any(String) },
    ]);
  });
});

describe("ChatSession earlier pages", () => {
  const agent = (id: string): ChatItem => ({ kind: "agent", id, text: id });

  function pagedCore(start: ChatState) {
    const asked: { name: string; input: unknown; answer(page: { items: ChatItem[]; earlier: string | null }): void }[] =
      [];
    const client = {
      query: (name: string, input: unknown) =>
        name === "chat.get"
          ? Promise.resolve(start)
          : new Promise((resolve) => asked.push({ name, input, answer: resolve })),
    } as unknown as CoreClient;
    return { client, asked };
  }

  it("reads the conversation before what it has, a page at a time and once however often it is asked", async () => {
    const core = pagedCore(chat({ version: 1, items: [agent("c")], earlier: "log:2" }));
    const session = new ChatSession(CHAT, core.client);
    await session.load();
    const first = session.loadEarlier();
    void session.loadEarlier();
    expect(core.asked).toHaveLength(1);
    expect(core.asked[0]?.input).toEqual({ chatId: CHAT, before: "log:2" });
    expect(session.state.get().earlier).toMatchObject({ loading: true, items: [] });
    core.asked[0]?.answer({ items: [agent("b")], earlier: "log:1" });
    await first;
    expect(session.state.get().earlier).toEqual({ from: "log:2", items: [agent("b")], next: "log:1", loading: false });

    const second = session.loadEarlier();
    expect(core.asked[1]?.input).toEqual({ chatId: CHAT, before: "log:1" });
    core.asked[1]?.answer({ items: [agent("a")], earlier: null });
    await second;
    expect(session.state.get().earlier?.items).toEqual([agent("a"), agent("b")]);
    await session.loadEarlier();
    expect(core.asked).toHaveLength(2);
  });

  it("lets go of the earlier pages once the chat no longer continues them, as after a new chat", async () => {
    const core = pagedCore(chat({ version: 1, items: [agent("c")], earlier: "log:2" }));
    const session = new ChatSession(CHAT, core.client);
    await session.load();
    const loading = session.loadEarlier();
    core.asked[0]?.answer({ items: [agent("b")], earlier: null });
    await loading;
    session.apply(2, [{ type: "item", item: agent("d") }]);
    expect(session.state.get().earlier?.items).toEqual([agent("b")]);
    session.apply(3, [{ type: "reset", state: chat({ version: 3 }) }]);
    expect(session.state.get().earlier).toBeNull();
  });
});

class AgentCore {
  calls: { name: string; input: unknown }[] = [];
  #waits: (() => void)[] = [];
  connectUrl: string | null = null;
  holdConnect = false;
  readonly client = {
    execute: (name: string, input: unknown) => {
      this.calls.push({ name, input });
      if (name === "agent.connect" && this.holdConnect) {
        return new Promise((resolve) => this.#waits.push(() => resolve({ url: this.connectUrl })));
      }
      if (name === "agent.connect") return Promise.resolve({ url: this.connectUrl });
      return new Promise<void>((resolve) => this.#waits.push(resolve));
    },
  } as unknown as CoreClient;

  finish(): void {
    for (const wait of this.#waits.splice(0)) wait();
  }
}

describe("AgentsStore", () => {
  it("checks an agent once at a time, and not while it is ready", async () => {
    const core = new AgentCore();
    const agents = new AgentsStore(core.client, () => true);
    const first = agents.check("codex");
    void agents.check("codex");
    expect(core.calls).toHaveLength(1);
    core.finish();
    await first;
    void agents.check("codex");
    expect(core.calls).toHaveLength(2);
    core.finish();
    agents.state.patch({
      providers: [
        {
          provider: "codex",
          name: "Codex",
          state: "ready",
          version: null,
          account: null,
          usage: null,
          models: [],
          problem: null,
          progress: null,
          installable: false,
          bundled: false,
          ownSignIn: false,
          windowsSandbox: null,
        },
      ],
    });
    await agents.check("codex");
    expect(core.calls).toHaveLength(2);
  });

  it("signs out, downloads and restarts once however fast their buttons are clicked again, and stays busy until all end", async () => {
    const core = new AgentCore();
    const agents = new AgentsStore(core.client, () => true);
    void agents.signOut("codex");
    void agents.signOut("codex");
    void agents.install("codex");
    void agents.install("codex");
    const choosing = [agents.configure("codex", { model: "a" }), agents.configure("codex", { effort: "high" })];
    expect(core.calls.map((call) => call.name)).toEqual([
      "agent.signOut",
      "agent.install",
      "agent.configure",
      "agent.configure",
    ]);
    expect(agents.state.get().busy).toBe(true);
    core.finish();
    await Promise.all(choosing);
    expect(agents.state.get().busy).toBe(false);
    void agents.signOut("codex");
    expect(core.calls).toHaveLength(5);
  });

  it("opens only the agent's own pages, and offers the sign-in page again when the browser blocked it", async () => {
    const core = new AgentCore();
    const opened: string[] = [];
    let allow = false;
    const agents = new AgentsStore(core.client, (url) => {
      opened.push(url);
      return allow;
    });
    core.connectUrl = "https://auth.openai.com/oauth/authorize?x=1";
    await agents.connect("codex");
    expect(agents.state.get()).toMatchObject({ signInUrl: core.connectUrl, signInOpened: false, error: null });
    allow = true;
    agents.openSignIn("codex");
    expect(agents.state.get().signInOpened).toBe(true);
    expect(opened).toEqual([core.connectUrl, core.connectUrl]);

    core.connectUrl = "https://example.com/login";
    await agents.connect("codex");
    expect(agents.state.get().error).toMatch(/only the agent's own pages/);
    agents.open("codex", "javascript:alert(1)");
    expect(opened).toHaveLength(2);
  });

  it("opens no browser for a sign-in the person stopped before its address came", async () => {
    const core = new AgentCore();
    const opened: string[] = [];
    const agents = new AgentsStore(core.client, (url) => opened.push(url) > 0);
    core.connectUrl = "https://auth.openai.com/oauth/authorize?x=1";
    core.holdConnect = true;
    const connecting = agents.connect("codex");
    void agents.cancelSignIn("codex");
    core.finish();
    await connecting;
    expect(opened).toEqual([]);
    expect(agents.state.get().signInUrl).toBeNull();
  });
});

describe("ChatSession answers", () => {
  it("says whether the core took an answer, and why not when it refused it", async () => {
    let fail = true;
    const client = {
      execute: () => (fail ? Promise.reject(new Error("Codex is busy.")) : Promise.resolve()),
    } as unknown as CoreClient;
    const session = new ChatSession(CHAT, client);
    const answer = { type: "answers", answers: { q1: "Blue", q2: "Tall" } } as const;
    expect(await session.answer("r1", answer)).toBe(false);
    expect(session.state.get().error).toBe("Codex is busy.");
    fail = false;
    expect(await session.answer("r1", answer)).toBe(true);
  });
});

describe("ChatSession sending", () => {
  function sendingCore() {
    const sends: { input: { text: string; itemId: string }; settle(result: Error | "turn" | "queue"): void }[] = [];
    const client = {
      query: () => Promise.resolve(chat({ version: 1 })),
      execute: (_name: string, input: { text: string; itemId: string }) =>
        new Promise((resolve, reject) => {
          sends.push({
            input,
            settle: (result) => (result instanceof Error ? reject(result) : resolve({ delivered: result })),
          });
        }),
    } as unknown as CoreClient;
    return { client, sends };
  }

  it("shows a message the moment it is sent, until the core shows it under the same id", async () => {
    const { client, sends } = sendingCore();
    const session = new ChatSession(CHAT, client);
    await session.load();
    const sending = session.send(HERO, "Make it taller", "now", ["c1"]);
    const outgoing = session.state.get().outgoing;
    expect(outgoing?.item).toMatchObject({ kind: "user", text: "Make it taller", comments: ["c1"], delivery: "turn" });
    const sent = sends[0];
    if (!sent || !outgoing) throw new Error("Nothing was sent.");
    expect(sent.input.itemId).toBe(outgoing.item.id);
    session.apply(2, [{ type: "item", item: { ...outgoing.item, comments: ["c1"] } }]);
    expect(session.state.get().outgoing).toBe(outgoing);
    session.apply(3, [
      { type: "state", status: "working", startedAt: 1, queue: [], paused: false, loading: false, retrying: null },
    ]);
    expect(session.state.get().outgoing).toBeNull();
    sent.settle("turn");
    expect(await sending).toBe(true);
    expect(session.state.get().sending).toBe(false);
  });

  it("stops showing a message on its own once the core shows it failed, or answered for it", async () => {
    const { client, sends } = sendingCore();
    const session = new ChatSession(CHAT, client);
    await session.load();
    const failing = session.send(HERO, "Make it taller");
    const outgoing = session.state.get().outgoing;
    if (!outgoing) throw new Error("Nothing was sent.");
    session.apply(2, [{ type: "item", item: { ...outgoing.item, failed: "Usage limit reached." } }]);
    expect(session.state.get().outgoing).toBeNull();
    sends[0]?.settle("turn");
    expect(await failing).toBe(true);

    const answered = session.send(HERO, "Make it wider");
    const next = session.state.get().outgoing;
    if (!next) throw new Error("Nothing was sent.");
    session.apply(3, [{ type: "item", item: next.item }]);
    expect(session.state.get().outgoing).toBe(next);
    sends[1]?.settle("turn");
    expect(await answered).toBe(true);
    expect(session.state.get().outgoing).toBeNull();

    const early = session.send(HERO, "Make it lighter");
    const last = session.state.get().outgoing;
    if (!last) throw new Error("Nothing was sent.");
    sends[2]?.settle("turn");
    expect(await early).toBe(true);
    expect(session.state.get().outgoing).toBe(last);
    session.apply(4, [{ type: "item", item: last.item }]);
    expect(session.state.get().outgoing).toBeNull();
  });

  it("takes the message back with why when the core refuses it, and shows none for one that waits in the queue", async () => {
    const { client, sends } = sendingCore();
    const session = new ChatSession(CHAT, client);
    await session.load();
    const refused = session.send(HERO, "Hi");
    sends[0]?.settle(new Error("Set up Codex in the chat first."));
    expect(await refused).toBe(false);
    expect(session.state.get()).toMatchObject({ outgoing: null, error: "Set up Codex in the chat first." });

    session.apply(2, [
      { type: "state", status: "working", startedAt: 1, queue: [], paused: false, loading: false, retrying: null },
    ]);
    const queued = session.send(HERO, "Then the arms", "queue");
    expect(session.state.get().outgoing).toBeNull();
    sends[1]?.settle("queue");
    expect(await queued).toBe(true);

    const steer = session.send(HERO, "Faster");
    expect(session.state.get().outgoing?.item.delivery).toBe("steer");
    sends[2]?.settle("queue");
    await steer;
    expect(session.state.get().outgoing).toBeNull();
  });

  it("sends a message once however fast Send is clicked again", async () => {
    const { client, sends } = sendingCore();
    const session = new ChatSession(CHAT, client);
    await session.load();
    const first = session.send(HERO, "Make it taller");
    const again = await Promise.all([session.send(HERO, "Make it taller"), session.send(HERO, "Make it taller")]);
    expect(again).toEqual([false, false]);
    expect(sends).toHaveLength(1);
    const outgoing = session.state.get().outgoing;
    if (!outgoing) throw new Error("Nothing shows.");
    session.apply(2, [{ type: "item", item: outgoing.item }]);
    sends[0]?.settle("turn");
    expect(await first).toBe(true);
    void session.send(HERO, "Then the arms");
    expect(sends.map((send) => send.input.text)).toEqual(["Make it taller", "Then the arms"]);
  });
});

describe("ChatSession retrying", () => {
  const failed: ChatItem = {
    kind: "user",
    id: "arcue:user:one",
    text: "Make it taller",
    comments: [],
    delivery: "turn",
    failed: "Lost the connection to OpenAI.",
  };

  function retryingCore() {
    const calls: { name: string; input: unknown; settle(error?: Error): void }[] = [];
    const client = {
      query: () => Promise.resolve(chat({ version: 1, items: [failed] })),
      execute: (name: string, input: unknown) =>
        new Promise<void>((resolve, reject) => {
          calls.push({ name, input, settle: (error) => (error ? reject(error) : resolve()) });
        }),
    } as unknown as CoreClient;
    return { client, calls };
  }

  it("sends a failed message again once, and shows it as sending until the core shows it sent", async () => {
    const { client, calls } = retryingCore();
    const session = new ChatSession(CHAT, client);
    await session.load();
    const retry = session.retry(failed.id);
    void session.retry(failed.id);
    expect(await session.send(HERO, "Something else")).toBe(false);
    expect(calls.map(({ name, input }) => ({ name, input }))).toEqual([
      { name: "chat.resume", input: { chatId: CHAT, itemId: failed.id } },
    ]);
    expect(session.state.get().retrying).toBe(failed.id);
    const { failed: _failed, ...sent } = failed;
    session.apply(2, [
      { type: "item", item: sent },
      { type: "state", status: "working", startedAt: 1, queue: [], paused: false, loading: false, retrying: null },
    ]);
    expect(session.state.get().retrying).toBeNull();
    calls[0]?.settle();
    await retry;
    expect(session.state.get().retrying).toBeNull();
  });

  it("shows the message as failed again when sending it again fails", async () => {
    const { client, calls } = retryingCore();
    const session = new ChatSession(CHAT, client);
    await session.load();
    const retry = session.retry(failed.id);
    session.apply(2, [{ type: "item", item: { ...failed, failed: "Codex isn't signed in." } }]);
    expect(session.state.get().retrying).toBe(failed.id);
    calls[0]?.settle();
    await retry;
    expect(session.state.get().retrying).toBeNull();

    const refused = session.retry(failed.id);
    calls[1]?.settle(new Error("Set up Codex in the chat first."));
    await refused;
    expect(session.state.get()).toMatchObject({ retrying: null, error: "Set up Codex in the chat first." });
  });

  it("answers and stops once however fast their buttons are clicked again", async () => {
    const { client, calls } = retryingCore();
    const session = new ChatSession(CHAT, client);
    const answer = { type: "decision", decision: "accept" } as const;
    const answering = [session.answer("r1", answer), session.answer("r1", answer), session.answer("r2", answer)];
    const stopping = [session.stop(), session.stop()];
    expect(calls.map(({ name }) => name)).toEqual(["chat.answer", "chat.answer", "chat.stop"]);
    expect(calls[2]?.input).toEqual({ chatId: CHAT });
    for (const call of calls) call.settle();
    await Promise.all([...answering, ...stopping]);
    void session.stop();
    expect(calls).toHaveLength(4);
  });
});

describe("a chat's model", () => {
  const HERO_KEY = "asset_01m4gp93004tff59tdwh9edd1r";
  const ROCK_KEY = "asset_01m4gp93004tff59tdwh9edd2r";
  const hero = { asset: HERO_KEY, name: "Hero.fbx", path: "/models/Hero.fbx" };
  const heroTab: OpenModel = { assetId: "a1", key: HERO_KEY, path: hero.path, name: hero.name };
  const rockTab: OpenModel = { assetId: "a2", key: ROCK_KEY, path: "/models/Rock.fbx", name: "Rock.fbx" };
  const line = (id: string, asset: string, name: string): ChatItem => ({ kind: "model", id, asset, name });

  it("is the chat's state's model whatever older lines say, else its latest model line", () => {
    expect(chatModelOf(chat())).toBeNull();
    expect(chatModelOf(chat({ model: hero }))).toEqual({ key: HERO_KEY, name: "Hero.fbx", path: hero.path });
    const renamed = { ...hero, name: "Champion.fbx", path: "/models/Champion.fbx" };
    expect(chatModelOf(chat({ items: [line("m1", HERO_KEY, "Hero.fbx")], model: renamed }))).toEqual({
      key: HERO_KEY,
      name: "Champion.fbx",
      path: "/models/Champion.fbx",
    });
    expect(
      chatModelOf(chat({ items: [line("m1", HERO_KEY, "Hero.fbx"), line("m2", ROCK_KEY, "Rock.fbx")], model: hero })),
    ).toEqual({ key: HERO_KEY, name: "Hero.fbx", path: hero.path });
    expect(chatModelOf(chat({ items: [line("m1", HERO_KEY, "Hero.fbx"), line("m2", ROCK_KEY, "Rock.fbx")] }))).toEqual({
      key: ROCK_KEY,
      name: "Rock.fbx",
      path: null,
    });
  });

  it("goes on from the chat's model on the model a relink handed its key over to", () => {
    const fresh = "asset_01m4gp93004tff59tdwh9edd3r";
    const handedOver = chat({
      items: [line("m1", HERO_KEY, "Hero.fbx"), line("u2:model", fresh, "Striker.fbx")],
      model: { asset: HERO_KEY, name: "Striker.fbx", path: "/models/Striker.fbx" },
    });
    const strikerTab: OpenModel = { assetId: "a3", key: HERO_KEY, path: "/models/Striker.fbx", name: "Striker.fbx" };
    expect(chatModelOf(handedOver)).toEqual({ key: HERO_KEY, name: "Striker.fbx", path: "/models/Striker.fbx" });
    expect(movesOn(handedOver, strikerTab, { a3: strikerTab })).toBe(false);
    expect(pendingModelLine({ chat: handedOver, outgoing: null }, strikerTab)).toBeNull();
    expect(movesOn(handedOver, rockTab, { a2: rockTab, a3: strikerTab })).toBe(true);
    const freshTab: OpenModel = { ...strikerTab, assetId: "a4", key: fresh };
    expect(movesOn(handedOver, freshTab, { a4: freshTab })).toBe(false);
    expect(movesOn(handedOver, strikerTab, { a3: strikerTab, a4: freshTab })).toBe(true);
  });

  it("goes on from a line the core shows before its state names the model, while a tab has that model", () => {
    const sent = chat({
      items: [
        line("m1", HERO_KEY, "Hero.fbx"),
        line("u2:model", ROCK_KEY, "Rock.fbx"),
        { kind: "user", id: "u2", text: "Same here", comments: [], delivery: "turn", asset: ROCK_KEY },
      ],
      model: hero,
    });
    const models = { a1: heroTab, a2: rockTab };
    expect(movesOn(sent, rockTab, models)).toBe(false);
    expect(movesOn(sent, heroTab, models)).toBe(true);
    expect(pendingModelLine({ chat: sent, outgoing: null }, rockTab, models)).toBeNull();
    expect(pendingModelLine({ chat: sent, outgoing: null }, heroTab, models)).toBe("Hero.fbx");
  });

  it("counts the line of a message that failed to send, which a message on another model differs from", () => {
    const failed = (id: string, asset: string): ChatItem => ({
      kind: "user",
      id,
      text: id,
      comments: [],
      delivery: "turn",
      asset,
      failed: "Usage limit reached.",
    });
    const sent = (id: string, asset: string): ChatItem => ({
      kind: "user",
      id,
      text: id,
      comments: [],
      delivery: "turn",
      asset,
    });
    const models = { a1: heroTab, a2: rockTab };
    const afterFailure = chat({
      items: [
        line("u1:model", HERO_KEY, "Hero.fbx"),
        sent("u1", HERO_KEY),
        line("u2:model", ROCK_KEY, "Rock.fbx"),
        failed("u2", ROCK_KEY),
      ],
      model: hero,
    });
    expect(movesOn(afterFailure, heroTab, models)).toBe(true);
    expect(movesOn(afterFailure, rockTab, models)).toBe(false);
    expect(pendingModelLine({ chat: afterFailure, outgoing: null }, heroTab, models)).toBe("Hero.fbx");
    expect(pendingModelLine({ chat: afterFailure, outgoing: null }, rockTab, models)).toBeNull();
    expect(movesOn(afterFailure, heroTab, { a1: heroTab })).toBe(true);
    expect(pendingModelLine({ chat: afterFailure, outgoing: null }, heroTab, { a1: heroTab })).toBe("Hero.fbx");

    const underFailure = chat({
      items: [...afterFailure.items, line("u3:model", ROCK_KEY, "Rock.fbx"), sent("u3", ROCK_KEY)],
      model: { asset: ROCK_KEY, name: "Rock.fbx", path: rockTab.path },
    });
    expect(pendingModelLine({ chat: underFailure, outgoing: null }, rockTab, models)).toBeNull();
    expect(pendingModelLine({ chat: underFailure, outgoing: null }, heroTab, models)).toBe("Hero.fbx");

    const onlyFailed = chat({ items: [line("u2:model", ROCK_KEY, "Rock.fbx"), failed("u2", ROCK_KEY)], model: hero });
    expect(movesOn(onlyFailed, rockTab, models)).toBe(false);
    expect(pendingModelLine({ chat: onlyFailed, outgoing: null }, heroTab, models)).toBe("Hero.fbx");
    expect(movesOn(chat({ items: [failed("u2", HERO_KEY)], model: hero }), heroTab, models)).toBe(false);
  });

  it("moves on from a tab with another model, by key when the tab's model has one and else by path", () => {
    const onHero = chat({ items: [line("m1", HERO_KEY, "Hero.fbx")], model: hero });
    expect(movesOn(onHero, heroTab)).toBe(false);
    expect(movesOn(onHero, { ...heroTab, path: "/moved/Hero.fbx" })).toBe(false);
    expect(movesOn(onHero, rockTab)).toBe(true);
    expect(movesOn(onHero, { ...rockTab, key: null, path: hero.path })).toBe(false);
    expect(movesOn(onHero, { ...rockTab, key: null })).toBe(true);
    expect(movesOn(onHero, null)).toBe(false);
    expect(movesOn(chat(), heroTab)).toBe(true);
    const lineOnly = chat({ items: [line("m2", ROCK_KEY, "Rock.fbx")], model: hero });
    expect(movesOn(lineOnly, { ...rockTab, key: null })).toBe(true);
  });

  it("ends with a line for the tab's model only while a message from it would move the chat on", () => {
    const onHero = chat({ items: [line("m1", HERO_KEY, "Hero.fbx")], model: hero });
    const view = { chat: onHero, outgoing: null };
    expect(pendingModelLine(view, rockTab)).toBe("Rock.fbx");
    expect(pendingModelLine(view, heroTab)).toBeNull();
    expect(pendingModelLine(view, null)).toBeNull();
    expect(pendingModelLine({ chat: null, outgoing: null }, rockTab)).toBeNull();
    expect(
      pendingModelLine({ chat: { ...onHero, frozen: "Arcue can't keep this chat." }, outgoing: null }, rockTab),
    ).toBeNull();
    expect(pendingModelLine({ chat: chat(), outgoing: null }, heroTab)).toBe("Hero.fbx");
  });

  it("counts a message on its way as sent, from the model it went with", () => {
    const onHero = chat({ items: [line("m1", HERO_KEY, "Hero.fbx")], model: hero });
    const item: Extract<ChatItem, { kind: "user" }> = {
      kind: "user",
      id: "u1",
      text: "Hi",
      comments: [],
      delivery: "turn",
    };
    const fromRock = { item, at: 0, model: { ...rockTab, key: null }, line: "Rock.fbx" };
    expect(pendingModelLine({ chat: onHero, outgoing: fromRock }, rockTab)).toBeNull();
    expect(pendingModelLine({ chat: onHero, outgoing: fromRock }, heroTab)).toBe("Hero.fbx");
    const unseen = { item, at: 0, model: null, line: null };
    expect(pendingModelLine({ chat: onHero, outgoing: unseen }, rockTab)).toBe("Rock.fbx");
    expect(pendingModelLine({ chat: onHero, outgoing: unseen }, heroTab)).toBeNull();
  });

  it("knows a tab's key from its review before its summary names it", () => {
    const summary: AssetSummary = {
      assetId: "a1",
      path: hero.path,
      name: hero.name,
      status: "ready",
      version: "v1",
      error: null,
    };
    expect(openModelOf({ summary, review: null }).key).toBeNull();
    const review: ReviewFile = {
      schemaVersion: 1,
      asset: { path: "Hero.fbx", key: HERO_KEY },
      versions: [],
      comments: [],
      queue: [],
      rounds: [],
      revision: 1,
    };
    expect(openModelOf({ summary, review }).key).toBe(HERO_KEY);
    expect(openModelOf({ summary: { ...summary, key: ROCK_KEY }, review })).toEqual({ ...heroTab, key: ROCK_KEY });
  });

  function modelCore() {
    const sends: unknown[] = [];
    const reads: ((state: ChatState) => void)[] = [];
    const client = {
      query: () => new Promise<ChatState>((resolve) => reads.push(resolve)),
      execute: (_name: string, input: unknown) => {
        sends.push(input);
        return Promise.resolve({ delivered: "turn" });
      },
    } as unknown as CoreClient;
    return { client, sends, reads };
  }

  it("sends a message that moves the chat on after a model line, and one that stays without", async () => {
    const { client, sends, reads } = modelCore();
    const tabs = new Store<OpenModels>({ a1: heroTab, a2: rockTab });
    const session = new ChatSession(CHAT, client, tabs);
    const loading = session.load();
    reads.shift()?.(chat({ version: 1, items: [line("m1", HERO_KEY, "Hero.fbx")], model: hero }));
    await loading;
    void session.send(rockTab, "Same stone here", "now", ["c1"]);
    expect(session.state.get().outgoing).toMatchObject({
      item: { text: "Same stone here", comments: ["c1"], asset: ROCK_KEY },
      model: rockTab,
      line: "Rock.fbx",
    });
    expect(sends).toEqual([
      { chatId: CHAT, assetId: "a2", text: "Same stone here", when: "now", itemId: expect.any(String) },
    ]);
    const sent = session.state.get().outgoing?.item;
    if (!sent) throw new Error("Nothing shows.");
    session.apply(2, [
      { type: "item", item: line("m2", ROCK_KEY, "Rock.fbx") },
      { type: "item", item: sent },
    ]);
    await Promise.resolve();
    expect(session.state.get().outgoing).toBeNull();
    expect(pendingModelLine(session.state.get(), rockTab, tabs.get())).toBeNull();
    expect(pendingModelLine(session.state.get(), heroTab, tabs.get())).toBe("Hero.fbx");

    void session.send(rockTab, "And darker");
    expect(session.state.get().outgoing?.line).toBeNull();
  });

  it("sends with no model and no comments from a tab without one, and never moves the chat on", async () => {
    const { client, sends, reads } = modelCore();
    const session = new ChatSession(CHAT, client);
    const loading = session.load();
    reads.shift()?.(chat({ version: 1, items: [line("m1", HERO_KEY, "Hero.fbx")], model: hero }));
    await loading;
    void session.send(null, "Which models did we change?", "now", ["c1"]);
    expect(session.state.get().outgoing).toMatchObject({ model: null, line: null, item: { comments: [] } });
    expect(session.state.get().outgoing?.item).not.toHaveProperty("asset");
    expect(sends).toEqual([
      { chatId: CHAT, assetId: null, text: "Which models did we change?", when: "now", itemId: expect.any(String) },
    ]);
    expect(pendingModelLine(session.state.get(), null)).toBeNull();
  });

  it("takes a renamed model's new name and path, also when the rename lands while the chat is read", async () => {
    const { client, reads } = modelCore();
    const session = new ChatSession(CHAT, client);
    const renamed = { ...hero, name: "Champion.fbx", path: "/models/Champion.fbx" };
    const loading = session.load();
    session.moveModel(renamed);
    reads.shift()?.(chat({ version: 1, model: hero }));
    await loading;
    expect(session.state.get().chat?.model).toEqual(renamed);
    const before = session.state.get().chat;
    session.moveModel({ asset: ROCK_KEY, name: "Boulder.fbx", path: "/models/Boulder.fbx" });
    session.moveModel(renamed);
    expect(session.state.get().chat).toBe(before);
    const reading = session.reload();
    reads.shift()?.(chat({ version: 2, model: renamed }));
    await reading;
    const again = session.reload();
    reads.shift()?.(chat({ version: 3, model: hero }));
    await again;
    expect(session.state.get().chat?.model).toEqual(hero);
  });
});
