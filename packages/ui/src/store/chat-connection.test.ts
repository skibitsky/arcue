import { ArcueError, type ChatItem, type ChatState, type CoreClient } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import { ChatSession, hasEarlier, type OpenModel } from "./chat";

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

describe("ChatSession sending", () => {
  it("does not report a message the core showed as refused when the connection drops before its answer", async () => {
    const sends: { input: { itemId: string }; fail(error: Error): void }[] = [];
    const client = {
      query: () => Promise.resolve(chat({ version: 1 })),
      execute: (_name: string, input: { itemId: string }) =>
        new Promise((_resolve, reject) => {
          sends.push({ input, fail: reject });
        }),
    } as unknown as CoreClient;
    const session = new ChatSession("chat_01m4gp93004tff59tdwh9edd1r", client);
    await session.load();
    const sending = session.send(HERO, "Make it taller");
    const outgoing = session.state.get().outgoing;
    if (!outgoing) throw new Error("Nothing shows.");
    session.apply(2, [{ type: "item", item: outgoing.item }]);
    sends[0]?.fail(new ArcueError("disconnected", "The connection closed before a response arrived."));
    const taken = await sending;
    expect(session.state.get().chat?.items.map((item) => item.id)).toEqual([outgoing.item.id]);
    expect(taken).toBe(true);
  });
});

describe("ChatSession earlier pages", () => {
  it("still offers the earlier conversation after reading a page of it failed once", async () => {
    const agent = (id: string): ChatItem => ({ kind: "agent", id, text: id });
    let fail = true;
    const client = {
      query: (name: string) =>
        name === "chat.get"
          ? Promise.resolve(chat({ version: 1, items: [agent("c")], earlier: "log:2" }))
          : fail
            ? Promise.reject(new Error("Arcue couldn't read the chat."))
            : Promise.resolve({ items: [agent("b")], earlier: "log:1" }),
    } as unknown as CoreClient;
    const session = new ChatSession("chat_01m4gp93004tff59tdwh9edd1r", client);
    await session.load();
    await session.loadEarlier();
    fail = false;
    expect(hasEarlier(session.state.get())).toBe(true);
  });
});

describe("ChatSession reading", () => {
  it("reads a chat whose first read failed again once the window reconnects, and no chat that never showed", async () => {
    let reads = 0;
    let fail = true;
    const client = {
      query: () => {
        reads++;
        return fail
          ? Promise.reject(new ArcueError("disconnected", "The connection closed before a response arrived."))
          : Promise.resolve(chat({ version: 1 }));
      },
    } as unknown as CoreClient;
    const unseen = new ChatSession("other", client);
    const session = new ChatSession("asset", client);
    await session.load();
    expect(session.state.get().chat).toBeNull();

    fail = false;
    await Promise.all([unseen.reload(), session.reload()]);
    expect(session.state.get().chat?.version).toBe(1);
    expect(unseen.state.get().chat).toBeNull();
    expect(reads).toBe(2);
  });
});
