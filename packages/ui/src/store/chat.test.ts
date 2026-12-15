import type { ChatChange, ChatItem, ChatState, CoreClient, QueryInput, QueryName, QueryOutput } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import { AgentsStore, applyChatChanges, ChatSession } from "./chat";

const CHAT = "chat_01m4gp93004tff59tdwh9edd1r";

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
    const sending = session.send("a2", "Make it taller");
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
  readonly client = {
    execute: (name: string, input: unknown) => {
      this.calls.push({ name, input });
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
});

describe("ChatSession answers", () => {
  it("keeps a started answer until it is sent, and keeps it when sending fails", async () => {
    let fail = true;
    const client = {
      execute: () => (fail ? Promise.reject(new Error("Codex is busy.")) : Promise.resolve()),
    } as unknown as CoreClient;
    const session = new ChatSession(CHAT, client);
    session.setAnswer("r1", "q1", "Blue");
    session.setAnswer("r1", "q2", "Tall");
    expect(session.answers.get()).toEqual({ r1: { q1: "Blue", q2: "Tall" } });
    await session.answer("r1", { type: "answers", answers: { q1: "Blue", q2: "Tall" } });
    expect(session.answers.get().r1).toEqual({ q1: "Blue", q2: "Tall" });
    expect(session.state.get().error).toBe("Codex is busy.");
    fail = false;
    await session.answer("r1", { type: "answers", answers: { q1: "Blue", q2: "Tall" } });
    expect(session.answers.get()).toEqual({});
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
    const sending = session.send("a1", "Make it taller", "now", ["c1"]);
    const outgoing = session.state.get().outgoing;
    expect(outgoing?.item).toMatchObject({ kind: "user", text: "Make it taller", comments: ["c1"], delivery: "turn" });
    const sent = sends[0];
    if (!sent || !outgoing) throw new Error("Nothing was sent.");
    expect(sent.input.itemId).toBe(outgoing.item.id);
    session.apply(2, [{ type: "item", item: { ...outgoing.item, comments: ["c1"] } }]);
    expect(session.state.get().outgoing).toBeNull();
    sent.settle("turn");
    expect(await sending).toBe(true);
    expect(session.state.get().sending).toBe(false);
  });

  it("takes the message back with why when the core refuses it, and shows none for one that waits in the queue", async () => {
    const { client, sends } = sendingCore();
    const session = new ChatSession(CHAT, client);
    await session.load();
    const refused = session.send("a1", "Hi");
    sends[0]?.settle(new Error("Set up Codex in the chat first."));
    expect(await refused).toBe(false);
    expect(session.state.get()).toMatchObject({ outgoing: null, error: "Set up Codex in the chat first." });

    session.apply(2, [
      { type: "state", status: "working", startedAt: 1, queue: [], paused: false, loading: false, retrying: null },
    ]);
    const queued = session.send("a1", "Then the arms", "queue");
    expect(session.state.get().outgoing).toBeNull();
    sends[1]?.settle("queue");
    expect(await queued).toBe(true);

    const steer = session.send("a1", "Faster");
    expect(session.state.get().outgoing?.item.delivery).toBe("steer");
    sends[2]?.settle("queue");
    await steer;
    expect(session.state.get().outgoing).toBeNull();
  });

  it("sends a message once however fast Send is clicked again", async () => {
    const { client, sends } = sendingCore();
    const session = new ChatSession(CHAT, client);
    await session.load();
    const first = session.send("a1", "Make it taller");
    const again = await Promise.all([session.send("a1", "Make it taller"), session.send("a1", "Make it taller")]);
    expect(again).toEqual([false, false]);
    expect(sends).toHaveLength(1);
    const outgoing = session.state.get().outgoing;
    if (!outgoing) throw new Error("Nothing shows.");
    session.apply(2, [{ type: "item", item: outgoing.item }]);
    sends[0]?.settle("turn");
    expect(await first).toBe(true);
    void session.send("a1", "Then the arms");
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
    expect(await session.send("a1", "Something else")).toBe(false);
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
