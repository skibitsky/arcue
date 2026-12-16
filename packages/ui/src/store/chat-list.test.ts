import type { ChatSummary, CoreClient } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import { ChatList, chatMatches, chatName, SEARCH_DELAY_MS, UNDO_MS } from "./chat-list";

function id(n: number): string {
  return `chat_${String(n).padStart(26, "0")}`;
}

/** A chat that changed `n` steps before the newest. */
const HERO_KEY = "asset_01m4gp93004tff59tdwh9edd1r";

function chat(n: number, overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    id: id(n),
    title: `Chat ${n}`,
    preview: `Message ${n}`,
    provider: "codex",
    status: "idle",
    unread: false,
    models: [{ asset: HERO_KEY, name: "Hero.fbx", path: "/models/Hero.fbx" }],
    updatedAt: 10_000 - n,
    ...overrides,
  };
}

interface Pending<Input> {
  name: string;
  input: Input;
  resolve(value?: unknown): void;
  reject(error: Error): void;
}

/** A core whose every answer the test gives, and a clock the test moves. */
class ListCore {
  readonly queries: Pending<{ before?: string; search?: string }>[] = [];
  readonly commands: Pending<{ chatId: string; title?: string }>[] = [];
  readonly alerts: string[] = [];
  readonly gone: string[] = [];
  /** The chats of `gone` that another window deleted. */
  readonly elsewhere: string[] = [];
  #now = 0;
  #timers: { at: number; callback: () => void; cancelled: boolean }[] = [];
  readonly client = {
    query: (name: string, input: { before?: string; search?: string }) =>
      new Promise((resolve, reject) => this.queries.push({ name, input, resolve, reject })),
    execute: (name: string, input: { chatId: string }) =>
      new Promise((resolve, reject) => this.commands.push({ name, input, resolve, reject })),
  } as unknown as CoreClient;
  readonly list = new ChatList(this.client, {
    setTimer: (delayMs, callback) => {
      const timer = { at: this.#now + delayMs, callback, cancelled: false };
      this.#timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    alert: (message) => this.alerts.push(message),
    gone: (chatId, elsewhere) => {
      this.gone.push(chatId);
      if (elsewhere) this.elsewhere.push(chatId);
    },
  });

  advance(ms: number): void {
    this.#now += ms;
    for (const timer of this.#timers.filter((entry) => entry.at <= this.#now && !entry.cancelled)) {
      timer.cancelled = true;
      timer.callback();
    }
  }

  /** Answers the oldest unanswered read. */
  async page(chats: ChatSummary[], next: string | null = null): Promise<void> {
    const query = this.queries.shift();
    if (!query) throw new Error("No read waits.");
    query.resolve({ chats, next });
    await flush();
  }

  async settle(index = 0, error?: Error): Promise<void> {
    const [command] = this.commands.splice(index, 1);
    if (!command) throw new Error("No command waits.");
    if (error) command.reject(error);
    else command.resolve();
    await flush();
  }

  ids(): string[] {
    const { found, all } = this.list.state.get();
    return (found ?? all).chats.map((entry) => entry.id);
  }
}

async function flush(): Promise<void> {
  for (let index = 0; index < 5; index++) await Promise.resolve();
}

describe("ChatList pages", () => {
  it("reads the first page once, then the next pages in order, and stops after the last", async () => {
    const core = new ListCore();
    void core.list.load();
    void core.list.load();
    expect(core.queries).toHaveLength(1);
    expect(core.queries[0]?.input).toEqual({});
    await core.page([chat(1), chat(2)], "c2");
    expect(core.list.state.get().all).toMatchObject({ loaded: true, next: "c2", loading: false });

    void core.list.loadMore();
    void core.list.loadMore();
    expect(core.queries.map((query) => query.input)).toEqual([{ before: "c2" }]);
    expect(core.list.state.get().all.loading).toBe(true);
    await core.page([chat(2), chat(3)]);
    expect(core.ids()).toEqual([id(1), id(2), id(3)]);
    await core.list.loadMore();
    expect(core.queries).toHaveLength(0);
  });

  it("keeps a chat that changed while a page was on its way as it changed, never as the page read it", async () => {
    const core = new ListCore();
    void core.list.load();
    await core.page([chat(1), chat(2)], "c2");
    void core.list.loadMore();
    core.list.listed(chat(4, { updatedAt: 20_000, status: "working" }));
    core.list.removed(id(5));
    expect(core.ids()).toEqual([id(4), id(1), id(2)]);
    await core.page([chat(3), chat(4), chat(5), chat(6)]);
    expect(core.ids()).toEqual([id(4), id(1), id(2), id(3), id(6)]);
    expect(core.list.summary(id(4))?.status).toBe("working");
  });

  it("leaves a changed chat whose place is past the pages read to its page", async () => {
    const core = new ListCore();
    void core.list.load();
    core.list.listed(chat(9));
    await core.page([chat(1), chat(2)], "c2");
    core.list.listed(chat(7, { title: "Renamed" }));
    expect(core.ids()).toEqual([id(1), id(2)]);
    core.list.listed(chat(8, { updatedAt: 20_000 }));
    expect(core.ids()).toEqual([id(8), id(1), id(2)]);
  });

  it("asks again for a page that failed, at once when the person asks, and otherwise a moment later", async () => {
    const core = new ListCore();
    void core.list.load();
    core.queries.shift()?.reject(new Error("The core restarted."));
    await flush();
    expect(core.list.state.get().all).toMatchObject({ loaded: false, failed: true, loading: false });
    void core.list.retry();
    await core.page([chat(1)], "c1");
    void core.list.loadMore();
    core.queries.shift()?.reject(new Error("The core restarted."));
    await flush();
    expect(core.list.state.get().all.failed).toBe(true);
    await core.list.loadMore();
    expect(core.queries).toHaveLength(0);
    void core.list.retry();
    expect(core.queries[0]?.input).toEqual({ before: "c1" });
  });

  it("reads the first page again after a reconnect, showing what it had until then", async () => {
    const core = new ListCore();
    void core.list.load();
    await core.page([chat(1), chat(2)], "c2");
    void core.list.reload();
    expect(core.ids()).toEqual([id(1), id(2)]);
    await core.page([chat(2), chat(3)], "c3");
    expect(core.ids()).toEqual([id(2), id(3)]);
    expect(core.list.state.get().all.next).toBe("c3");
  });

  it("reads as many chats again after a reconnect as it had, shows them at once, and keeps a deleted row's Undo", async () => {
    const core = new ListCore();
    void core.list.load();
    await core.page([chat(1), chat(2)], "c2");
    void core.list.loadMore();
    await core.page([chat(3), chat(4)], "c4");
    core.list.delete(id(2));
    await core.settle();
    core.list.removed(id(2));
    void core.list.reload();
    await core.page([chat(1), chat(3)], "c3");
    expect(core.ids()).toEqual([id(1), id(2), id(3), id(4)]);
    expect(core.queries.map((query) => query.input)).toEqual([{ before: "c3" }]);
    await core.page([chat(4), chat(5)], "c5");
    expect(core.ids()).toEqual([id(1), id(2), id(3), id(4), id(5)]);
    expect(core.list.state.get().deleted).toEqual({ [id(2)]: true });
    expect(core.list.state.get().all.next).toBe("c5");
    core.advance(UNDO_MS);
    expect(core.ids()).toEqual([id(1), id(3), id(4), id(5)]);
    expect(core.gone).toEqual([id(2)]);
    expect(core.elsewhere).toEqual([]);
  });

  it("reads as many matches of a search again after a reconnect as it had", async () => {
    const core = new ListCore();
    void core.list.load();
    await core.page([chat(1)]);
    core.list.setSearch("chat");
    core.advance(SEARCH_DELAY_MS);
    await core.page([chat(1), chat(2)], "s2");
    void core.list.loadMore();
    await core.page([chat(3)]);
    void core.list.reload();
    await core.page([chat(1)]);
    await core.page([chat(1), chat(2)], "s2");
    expect(core.queries.map((query) => query.input)).toEqual([{ before: "s2", search: "chat" }]);
    await core.page([chat(3)]);
    expect(core.ids()).toEqual([id(1), id(2), id(3)]);
  });
});

describe("ChatList search", () => {
  it("shows the matches it has at once, asks the core once the typing pauses, and never shows an earlier answer", async () => {
    const core = new ListCore();
    void core.list.load();
    await core.page([
      chat(1, { title: "Beetle walk" }),
      chat(2, { title: "Crate" }),
      chat(3, { title: "Beetle legs" }),
    ]);
    core.list.setSearch("be");
    expect(core.ids()).toEqual([id(1), id(3)]);
    core.advance(SEARCH_DELAY_MS / 2);
    core.list.setSearch("bee");
    core.advance(SEARCH_DELAY_MS);
    expect(core.queries.map((query) => query.input)).toEqual([{ search: "bee" }]);
    core.list.setSearch("beet");
    core.advance(SEARCH_DELAY_MS);
    expect(core.queries.map((query) => query.input)).toEqual([{ search: "bee" }, { search: "beet" }]);
    const older = core.queries.shift();
    await core.page([chat(3, { title: "Beetle legs" }), chat(40, { title: "Old beetle" })]);
    older?.resolve({ chats: [chat(50, { title: "Bees" })], next: null });
    await flush();
    expect(core.ids()).toEqual([id(3), id(40)]);
    expect(core.list.state.get().found?.search).toBe("beet");
  });

  it("goes back to every chat at once when the field is cleared, and pages within a search", async () => {
    const core = new ListCore();
    void core.list.load();
    await core.page([chat(1, { title: "Beetle" }), chat(2)], "c2");
    core.list.setSearch("beetle");
    core.advance(SEARCH_DELAY_MS);
    await core.page([chat(1, { title: "Beetle" })], "s1");
    void core.list.loadMore();
    expect(core.queries[0]?.input).toEqual({ before: "s1", search: "beetle" });
    await core.page([chat(30, { models: [{ asset: "asset_beetle", name: "beetle.fbx", path: "/beetle.fbx" }] })]);
    expect(core.ids()).toEqual([id(1), id(30)]);
    core.list.setSearch("  ");
    expect(core.ids()).toEqual([id(1), id(2)]);
    expect(core.list.state.get().found).toBeNull();
    core.advance(SEARCH_DELAY_MS);
    expect(core.queries).toHaveLength(0);
  });

  it("keeps the results current: a chat renamed out of the search leaves, one that starts and matches joins", async () => {
    const core = new ListCore();
    void core.list.load();
    await core.page([chat(1, { title: "Beetle" })]);
    core.list.setSearch("beetle");
    core.advance(SEARCH_DELAY_MS);
    await core.page([chat(1, { title: "Beetle" })]);
    core.list.listed(chat(1, { title: "Crate", updatedAt: 20_000 }));
    expect(core.ids()).toEqual([]);
    core.list.listed(chat(0, { title: null, preview: "Fix the beetle's legs", updatedAt: 30_000 }));
    expect(core.ids()).toEqual([id(0)]);
  });

  it("matches names, first messages and models' names, whatever their case", () => {
    const listed = chat(1, {
      title: null,
      preview: "Wider shoulders",
      models: [{ asset: "asset_stone", name: "Stone.FBX", path: "/s" }],
    });
    expect(chatMatches(listed, "SHOULDER")).toBe(true);
    expect(chatMatches(listed, "stone.fbx")).toBe(true);
    expect(chatMatches(listed, "beetle")).toBe(false);
    expect(chatName(listed)).toBe("Wider shoulders");
    expect(chatName({ title: "  ", preview: "\nFirst line\nSecond" })).toBe("First line");
  });
});

describe("ChatList deleting", () => {
  it("shows a deleted chat's row with Undo until the time runs out, then lets it go", async () => {
    const core = new ListCore();
    void core.list.load();
    await core.page([chat(1), chat(2)]);
    core.list.delete(id(1));
    core.list.delete(id(1));
    expect(core.commands.map(({ name, input }) => ({ name, input }))).toEqual([
      { name: "chat.delete", input: { chatId: id(1) } },
    ]);
    expect(core.list.state.get().deleted).toEqual({ [id(1)]: true });
    core.list.removed(id(1));
    await core.settle();
    expect(core.ids()).toEqual([id(1), id(2)]);
    expect(core.gone).toEqual([]);
    core.advance(UNDO_MS);
    expect(core.ids()).toEqual([id(2)]);
    expect(core.list.state.get().deleted).toEqual({});
    expect(core.gone).toEqual([id(1)]);
  });

  it("brings a chat back once however fast Undo is clicked, after its delete reached the core", async () => {
    const core = new ListCore();
    void core.list.load();
    await core.page([chat(1), chat(2)]);
    core.list.delete(id(1));
    const undo = core.list.undo(id(1));
    void core.list.undo(id(1));
    expect(core.list.state.get().deleted).toEqual({});
    expect(core.commands.map(({ name }) => name)).toEqual(["chat.delete"]);
    core.list.removed(id(1));
    expect(core.ids()).toEqual([id(1), id(2)]);
    await core.settle();
    expect(core.commands.map(({ name }) => name)).toEqual(["chat.restore"]);
    await core.settle();
    await undo;
    core.list.listed(chat(1));
    core.advance(UNDO_MS);
    expect(core.ids()).toEqual([id(1), id(2)]);
    expect(core.gone).toEqual([]);
  });

  it("puts a chat back with why when the core refuses to delete it", async () => {
    const core = new ListCore();
    void core.list.load();
    await core.page([chat(1)]);
    core.list.delete(id(1));
    await core.settle(0, new Error("The core restarted."));
    expect(core.list.state.get().deleted).toEqual({});
    expect(core.alerts).toEqual(["Couldn't delete the chat. The core restarted."]);
    core.advance(UNDO_MS);
    expect(core.ids()).toEqual([id(1)]);
  });

  it("lets a chat go at once when another window deleted it, and ends Undo when another window brought it back", async () => {
    const core = new ListCore();
    void core.list.load();
    await core.page([chat(1), chat(2)]);
    core.list.removed(id(2));
    expect(core.ids()).toEqual([id(1)]);
    expect(core.gone).toEqual([id(2)]);
    expect(core.elsewhere).toEqual([id(2)]);

    core.list.delete(id(1));
    await core.settle();
    core.list.listed(chat(1));
    expect(core.list.state.get().deleted).toEqual({});
    core.advance(UNDO_MS);
    expect(core.ids()).toEqual([id(1)]);
  });

  it("leaves deleted rows out of what other chats need from the person", async () => {
    const core = new ListCore();
    void core.list.load();
    await core.page([
      chat(1, { status: "working" }),
      chat(2, { unread: true }),
      chat(3, { status: "waiting", unread: true }),
    ]);
    expect(core.list.attention(null)).toBe("waiting");
    expect(core.list.attention(id(3))).toBe("unread");
    core.list.delete(id(2));
    expect(core.list.attention(id(3))).toBeNull();
    expect(core.list.statusOf({ key: HERO_KEY, path: "/models/Moved.fbx" })).toBe("waiting");
    expect(core.list.statusOf({ key: null, path: "/models/Hero.fbx" })).toBe("waiting");
    expect(core.list.statusOf({ key: "asset_other", path: "/models/Hero.fbx" })).toBeNull();
    expect(core.list.statusOf({ key: null, path: "/models/Other.fbx" })).toBeNull();
  });
});

describe("ChatList renaming", () => {
  it("shows a new name at once, keeps it over older news, and goes back with why when the core refuses it", async () => {
    const core = new ListCore();
    void core.list.load();
    await core.page([chat(1, { title: "Wider" })]);
    const renaming = core.list.rename(id(1), "  Broader shoulders ");
    void core.list.rename(id(1), "Broader shoulders");
    expect(core.commands.map(({ name, input }) => ({ name, input }))).toEqual([]);
    await flush();
    expect(core.commands.map(({ name, input }) => ({ name, input }))).toEqual([
      { name: "chat.rename", input: { chatId: id(1), title: "Broader shoulders" } },
    ]);
    expect(core.list.summary(id(1))?.title).toBe("Broader shoulders");
    expect(core.list.state.get().renamed).toEqual({ [id(1)]: "Broader shoulders" });
    core.list.listed(chat(1, { title: "Wider", status: "working" }));
    expect(core.list.summary(id(1))).toMatchObject({ title: "Broader shoulders", status: "working" });
    await core.settle(0, new Error("No such chat."));
    await renaming;
    expect(core.list.summary(id(1))?.title).toBe("Wider");
    expect(core.list.state.get().renamed).toEqual({});
    expect(core.alerts).toEqual(["Couldn't rename the chat. No such chat."]);
  });

  it("does nothing for an empty name or the name it has", async () => {
    const core = new ListCore();
    void core.list.load();
    await core.page([chat(1, { title: null, preview: "Make it wider" })]);
    await core.list.rename(id(1), "   ");
    await core.list.rename(id(1), "Make it wider");
    expect(core.commands).toHaveLength(0);
  });
});

describe("ChatList seen", () => {
  it("marks a chat read at once and tells the core once at a time", async () => {
    const core = new ListCore();
    void core.list.load();
    await core.page([chat(1, { unread: true })]);
    core.list.seen(id(1));
    core.list.seen(id(1));
    expect(core.list.summary(id(1))?.unread).toBe(false);
    expect(core.commands.map(({ name, input }) => ({ name, input }))).toEqual([
      { name: "chat.seen", input: { chatId: id(1) } },
    ]);
    await core.settle();
    core.list.seen(id(1));
    expect(core.commands).toHaveLength(1);
  });
});

describe("ChatList models", () => {
  const ROCK = { asset: "asset_rock", name: "Rock.fbx", path: "/models/Rock.fbx" };
  const moved = { asset: HERO_KEY, name: "Champion.fbx", path: "/models/Champion.fbx" };
  const names = (core: ListCore) =>
    (core.list.state.get().found ?? core.list.state.get().all).chats.map((entry) =>
      entry.models.map((model) => model.name).join(", "),
    );

  it("names a renamed model anew in every row that names its key, and leaves other rows as they are", async () => {
    const core = new ListCore();
    void core.list.load();
    await core.page([chat(1), chat(2, { models: [ROCK] }), chat(3, { models: [ROCK, { ...ROCK, asset: HERO_KEY }] })]);
    const rock = core.list.state.get().all.chats[1];
    core.list.modelMoved(moved);
    expect(names(core)).toEqual(["Champion.fbx", "Rock.fbx", "Rock.fbx, Champion.fbx"]);
    expect(core.list.state.get().all.chats[1]).toBe(rock);
    expect(core.list.summary(id(3))?.models[1]).toEqual(moved);
    const before = core.list.state.get();
    core.list.modelMoved(moved);
    core.list.modelMoved({ asset: "asset_unknown", name: "Other.fbx", path: "/Other.fbx" });
    expect(core.list.state.get()).toBe(before);
  });

  it("keeps a rename that lands while a page is read, in the list and in a search", async () => {
    const core = new ListCore();
    void core.list.load();
    await core.page([chat(1)], "c1");
    void core.list.loadMore();
    core.list.modelMoved(moved);
    await core.page([chat(2)]);
    expect(names(core)).toEqual(["Champion.fbx", "Champion.fbx"]);

    core.list.setSearch("chat");
    core.advance(SEARCH_DELAY_MS);
    core.list.modelMoved({ ...moved, name: "Hero.fbx" });
    await core.page([chat(1), chat(2)]);
    expect(names(core)).toEqual(["Hero.fbx", "Hero.fbx"]);
  });

  it("marks a tab whose model a chat works on by the model's key, or by its path before it has one", async () => {
    const core = new ListCore();
    void core.list.load();
    await core.page([chat(1, { status: "working" }), chat(2, { status: "waiting", models: [ROCK] })]);
    expect(core.list.statusOf({ key: HERO_KEY, path: "/elsewhere/Hero.fbx" })).toBe("working");
    expect(core.list.statusOf({ key: null, path: ROCK.path })).toBe("waiting");
    expect(core.list.statusOf({ key: "asset_new", path: ROCK.path })).toBeNull();
  });
});
