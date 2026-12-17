import { describe, expect, it, onTestFinished } from "vitest";
import { handOverKey } from "./asset-keys";
import { ChatStore, type ChatWrite, LIST_PAGE } from "./chat-store";
import { Ulids } from "./comment-ids";
import { ArcueDatabase, MIGRATIONS } from "./database";
import { openTestDatabase, testDatabaseFile } from "./test-database";

const HEAD = JSON.stringify({ format: 1, queue: [], items: [] });

function open(path: string, core: string): { db: ArcueDatabase; store: ChatStore } {
  const db = ArcueDatabase.open(openTestDatabase(path), { log: () => undefined, now: () => 1 });
  onTestFinished(() => db.close());
  return { db, store: new ChatStore(db, core) };
}

function setup(): { db: ArcueDatabase; store: ChatStore; path: string; ids: Ulids } {
  const file = testDatabaseFile();
  onTestFinished(() => file.remove());
  return { ...open(file.path, "core_a"), path: file.path, ids: new Ulids("chat_") };
}

function change(more: Partial<ChatWrite> = {}): ChatWrite {
  return {
    revision: 0,
    head: HEAD,
    thread: null,
    status: "idle",
    now: 1_000,
    updatedAt: 1_000,
    needed: null,
    read: null,
    blocks: [],
    models: [],
    briefed: [],
    create: null,
    listed: true,
    ...more,
  };
}

function make(store: ChatStore, id: string, at: number, more: Partial<ChatWrite> = {}): void {
  const made = store.write(
    id,
    change({ now: at, updatedAt: at, create: { provider: "codex", preview: "Hi" }, ...more }),
  );
  expect(made).toBe(1);
}

function addAsset(db: ArcueDatabase, id: string, path: string): void {
  db.transaction((sql) => sql.run("INSERT INTO asset (id, path, root, seen_at) VALUES (?, ?, NULL, 0)", [id, path]));
}

describe("the chat list", () => {
  it("pages the chats the one that changed last first, with a cursor that holds while chats change", () => {
    const { store, ids } = setup();
    const made = Array.from({ length: 35 }, (_, index) => {
      const id = ids.next(index);
      make(store, id, 1_000 + Math.floor(index / 2));
      return id;
    });
    const first = store.list({}, 0);
    expect(first.chats).toHaveLength(LIST_PAGE);
    expect(first.chats.map((chat) => chat.id)).toEqual(made.toReversed().slice(0, LIST_PAGE));
    expect(first.next).not.toBeNull();

    const moved = made[2] ?? "";
    expect(store.write(moved, change({ revision: 1, now: 5_000, updatedAt: 5_000 }))).toBe(2);
    const newest = ids.next(100);
    make(store, newest, 6_000);
    const second = store.list({ before: first.next ?? "" }, 0);
    expect(second.chats.map((chat) => chat.id)).toEqual([made[4], made[3], made[1], made[0]]);
    expect(second.next).toBeNull();
    expect(
      store
        .list({}, 0)
        .chats.slice(0, 2)
        .map((chat) => chat.id),
    ).toEqual([newest, moved]);
  });

  it("gives an empty page for a cursor it did not give", () => {
    const { store, ids } = setup();
    make(store, ids.next(1), 1_000);
    for (const before of ["", "1000", "x:chat_01", "1000:chat_' OR 1=1 --"]) {
      expect(store.list({ before }, 0)).toEqual({ chats: [], next: null });
    }
  });

  it("finds chats by title, first message and model name, taking wildcards as they are", () => {
    const { db, store, ids } = setup();
    addAsset(db, "asset_hero", "/work/game/Assets/Art/Hero.fbx");
    addAsset(db, "asset_rock", "/work/game/Assets/Props/Rock_01.blend");
    const titled = ids.next(1);
    const percent = ids.next(2);
    const underscore = ids.next(3);
    const slash = ids.next(4);
    const hero = ids.next(5);
    const rock = ids.next(6);
    const gone = ids.next(7);
    make(store, titled, 1_001);
    store.rename(titled, "Shorter horns");
    make(store, percent, 1_002, { create: { provider: "codex", preview: "Scale it to 50% please" } });
    make(store, underscore, 1_003, { create: { provider: "codex", preview: "Name it tail_end" } });
    make(store, slash, 1_004, { create: { provider: "codex", preview: "Use C:\\Art\\new" } });
    make(store, hero, 1_005, { models: [{ asset: "asset_hero", at: 1_005 }] });
    make(store, rock, 1_006, { models: [{ asset: "asset_rock", at: 1_006 }] });
    make(store, gone, 1_007, { create: { provider: "codex", preview: "Shorter tail" } });
    store.remove(gone, 2_000);
    const found = (search: string) => store.list({ search }, 0).chats.map((chat) => chat.id);
    expect(found("shorter")).toEqual([titled]);
    expect(found("%")).toEqual([percent]);
    expect(found("_")).toEqual([rock, underscore]);
    expect(found("\\")).toEqual([slash]);
    expect(found("hero.FBX")).toEqual([hero]);
    expect(found("Assets")).toEqual([]);
    expect(found("  ")).toHaveLength(6);
    expect(store.list({ search: "%" }, 0).chats[0]).toMatchObject({ preview: "Scale it to 50% please" });
  });

  it("names a chat's models, the latest first, and a path two keys share once", () => {
    const { db, store, ids } = setup();
    for (let index = 0; index < 25; index++) addAsset(db, `asset_${index}`, `/work/game/Model${index}.fbx`);
    const id = ids.next(1);
    make(store, id, 1_000, { models: [{ asset: "asset_0", at: 1_000 }] });
    let revision = 1;
    for (let index = 1; index < 25; index++) {
      revision =
        store.write(
          id,
          change({ revision, now: 1_000 + index, models: [{ asset: `asset_${index}`, at: 1_000 + index }] }),
        ) ?? -1;
    }
    revision = store.write(id, change({ revision, now: 2_000, models: [{ asset: "asset_3", at: 2_000 }] })) ?? -1;
    addAsset(db, "asset_again", "/work/game/Model24.fbx");
    revision = store.write(id, change({ revision, now: 1_500, models: [{ asset: "asset_again", at: 1_500 }] })) ?? -1;
    const [chat] = store.list({}, 0).chats;
    expect(chat?.models).toHaveLength(20);
    expect(chat?.models.slice(0, 3)).toEqual([
      { asset: "asset_3", name: "Model3.fbx", path: "/work/game/Model3.fbx" },
      { asset: "asset_again", name: "Model24.fbx", path: "/work/game/Model24.fbx" },
      { asset: "asset_23", name: "Model23.fbx", path: "/work/game/Model23.fbx" },
    ]);
  });
});

describe("chat rows", () => {
  it("writes a chat's conversation only on the revision it read, and makes a chat once", () => {
    const { store, path, ids } = setup();
    const other = open(path, "core_b").store;
    const id = ids.next(1);
    make(store, id, 1_000);
    expect(other.write(id, change({ create: { provider: "codex", preview: "Again" } }))).toBeNull();
    expect(other.write(id, change({ revision: 1 }))).toBe(2);
    expect(store.write(id, change({ revision: 1, blocks: [{ seq: 0, at: 1, items: "[]" }] }))).toBeNull();
    expect(store.blocks(id, null, 10)).toEqual([]);
    expect(store.record(id)?.revision).toBe(2);
  });

  it("writes blocks and head together, or neither", () => {
    const { store, ids } = setup();
    const id = ids.next(1);
    make(store, id, 1_000, { blocks: [{ seq: 0, at: 1, items: "[1]" }] });
    expect(() =>
      store.write(
        id,
        change({
          revision: 1,
          head: "changed",
          blocks: [
            { seq: 1, at: 2, items: "[2]" },
            { seq: 0, at: 2, items: "[3]" },
          ],
        }),
      ),
    ).toThrow();
    expect(store.record(id)).toMatchObject({ revision: 1, head: HEAD });
    expect(store.blocks(id, null, 10)).toEqual([{ seq: 0, items: "[1]" }]);
  });

  it("keeps the person's name over the agent's, and takes a chat out of the list and back", () => {
    const { store, ids } = setup();
    const id = ids.next(1);
    make(store, id, 1_000);
    expect(store.rename(id, "Horns")).toBe(true);
    expect(store.name(id, "Agent's name")).toBe(false);
    expect(store.record(id)?.title).toBe("Horns");
    expect(store.rename(ids.next(2), "Nothing")).toBe(false);

    expect(store.remove(id, 2_000)).toBe(true);
    expect(store.remove(id, 2_001)).toBe(false);
    expect(store.list({}, 0).chats).toEqual([]);
    expect(store.summary(id, 0)).toBeNull();
    expect(store.record(id)?.deletedAt).toBe(2_000);
    expect(store.restore(id)).toBe(true);
    expect(store.restore(id)).toBe(false);
    expect(store.list({}, 0).chats.map((chat) => chat.id)).toEqual([id]);
  });

  it("marks a chat unread when it comes to need the person after they last saw it", () => {
    const { store, ids } = setup();
    const id = ids.next(1);
    make(store, id, 1_000);
    expect(store.summary(id, 0)?.unread).toBe(false);
    expect(store.write(id, change({ revision: 1, now: 2_000, needed: 2_000 }))).toBe(2);
    expect(store.summary(id, 0)?.unread).toBe(true);
    expect(store.seen(id, 1_500)).toBe(true);
    expect(store.summary(id, 0)?.unread).toBe(false);
    expect(store.seen(id, 3_000)).toBe(false);
    expect(store.write(id, change({ revision: 2, now: 3_000, needed: 1_000 }))).toBe(3);
    expect(store.summary(id, 0)?.unread).toBe(true);
    expect(store.write(id, change({ revision: 3, now: 4_000, needed: 4_000, read: 4_000 }))).toBe(4);
    expect(store.summary(id, 0)?.unread).toBe(false);
  });

  it("shows a chat whose core stopped saying it drives it as idle, and ends its turn for the next core", () => {
    const { store, path, ids } = setup();
    const other = open(path, "core_b").store;
    const id = ids.next(1);
    make(store, id, 1_000, { status: "working" });
    expect(other.summary(id, 500)).toMatchObject({ status: "working", unread: false });
    expect(other.settle(500)).toEqual([]);
    expect(other.summary(id, 1_500)).toMatchObject({ status: "idle", unread: false });
    store.beat(2_000);
    expect(other.settle(1_500)).toEqual([]);
    expect(store.settle(3_000)).toEqual([]);
    const before = other.latestChange();
    expect(other.settle(3_000)).toEqual([id]);
    expect(
      store.write(id, change({ revision: 1, status: "working", blocks: [{ seq: 0, at: 1, items: "[]" }] })),
    ).toBeNull();
    expect(other.blocks(id, null, 5)).toEqual([]);
    expect(other.record(id)).toMatchObject({ status: "idle", driver: null, drivenAt: null, revision: 2 });
    expect(other.summary(id, 0)).toMatchObject({ status: "idle", unread: true });
    expect(other.changesSince(before)).toEqual([{ id, changed: before + 1, by: "core_b", deleted: false }]);
  });
});

describe("versions used by saved comparisons", () => {
  const asset = "asset_a";
  const start = (version: string) => ({ asset, comparison: { version } });
  const user = (version: string) => ({ kind: "user", ...start(version) });

  it("finds queued, active and finished starts across cores, including after a handover", () => {
    const { db, store, path, ids } = setup();
    const reader = open(path, "core_b").store;
    const id = ids.next(1);
    make(store, id, 1000, {
      models: [{ asset, at: 1000 }],
      head: JSON.stringify({ queue: [start("queued")], items: [user("working")] }),
      blocks: [
        { seq: 0, at: 1, items: JSON.stringify([user("saved"), user("saved"), { kind: "agent", text: "other" }]) },
      ],
    });
    for (const version of ["queued", "working", "saved"]) expect(reader.needsVersion(asset, version)).toBe(true);
    expect(reader.needsVersion(asset, "other")).toBe(false);
    expect(reader.needsVersion("asset_copy", "saved")).toBe(false);
    db.transaction((sql) => handOverKey(sql, asset, "asset_b"));
    for (const version of ["queued", "working", "saved"]) expect(reader.needsVersion("asset_b", version)).toBe(true);
    expect(store.write(id, change({ revision: 1, head: HEAD }))).toBe(2);
    expect(reader.needsVersion("asset_b", "queued")).toBe(false);
    expect(reader.needsVersion("asset_b", "saved")).toBe(true);
    expect(
      store.write(id, change({ revision: 1, blocks: [{ seq: 1, at: 2, items: JSON.stringify([user("stale")]) }] })),
    ).toBeNull();
    expect(reader.needsVersion("asset_b", "stale")).toBe(false);
  });

  it("indexes existing comparisons on upgrade without rewriting or requiring readable old blocks", () => {
    const file = testDatabaseFile();
    onTestFinished(() => file.remove());
    const older = ArcueDatabase.open(openTestDatabase(file.path), {
      log: () => undefined,
      now: () => 1,
      migrations: MIGRATIONS.slice(0, 4),
    });
    const store = new ChatStore(older, "older");
    const id = new Ulids("chat_").next(1);
    const blocks = [JSON.stringify([user("saved"), { kind: "user", asset }]), "not json", '["comparison", null]'].map(
      (items, seq) => ({ seq, at: 1, items }),
    );
    make(store, id, 1000, { models: [{ asset, at: 1000 }], blocks });
    const before = store.blocks(id, null, 10);
    older.close();
    const { db, store: upgraded } = open(file.path, "newer");
    expect(db.readOnly).toBeNull();
    expect(upgraded.blocks(id, null, 10)).toEqual(before);
    expect(upgraded.needsVersion(asset, "saved")).toBe(true);
    expect(upgraded.needsVersion(asset, "missing")).toBe(false);
  });
});

describe("keys handed over", () => {
  it("names the key each handed-over key ended with, through a chain, and none for a key in use again", () => {
    const { db, store } = setup();
    for (const [id, path] of [
      ["asset_a", "/a.fbx"],
      ["asset_b", "/b.fbx"],
      ["asset_c", "/c.fbx"],
    ]) {
      addAsset(db, id ?? "", path ?? "");
    }
    db.transaction((sql) => handOverKey(sql, "asset_a", "asset_b"));
    expect(store.aliases(["asset_a", "asset_b", "asset_x"])).toEqual(new Map([["asset_a", "asset_b"]]));
    db.transaction((sql) => handOverKey(sql, "asset_b", "asset_c"));
    expect(store.aliases(["asset_a", "asset_b", "asset_c"])).toEqual(
      new Map([
        ["asset_a", "asset_c"],
        ["asset_b", "asset_c"],
      ]),
    );
    db.transaction((sql) => handOverKey(sql, "asset_c", "asset_a"));
    expect(store.aliases(["asset_a", "asset_b", "asset_c"])).toEqual(
      new Map([
        ["asset_b", "asset_a"],
        ["asset_c", "asset_a"],
      ]),
    );
    expect(store.aliases([])).toEqual(new Map());
  });
});
