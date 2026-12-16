import type { ReviewFile } from "@arcue/protocol";
import { REVIEW_FORMAT } from "@arcue/protocol";
import { describe, expect, it, vi } from "vitest";
import type { ArcueCore } from "./core";
import type { Database } from "./platform";
import { openTestDatabase } from "./test-database";
import type { FakeWindow, TestCore } from "./test-support";
import {
  fakeAsset,
  flush,
  HERO,
  HERO_REVIEW,
  heroFiles,
  heroSpec,
  openAsset,
  pinComment,
  readJson,
  startSecondCore,
  startTestCore,
} from "./test-support";

const ART = "/work/game/Assets/Art";
const STRIKER = `${ART}/Striker.fbx`;
const STRIKER_REVIEW = "/work/game/.arcue/reviews/Assets/Art/Striker.fbx";
const COPY = `${ART}/Copy.fbx`;
const COPY_REVIEW = "/work/game/.arcue/reviews/Assets/Art/Copy.fbx";
const KEY = /^asset_[0-9a-hjkmnp-tv-z]{26}$/;

interface Row {
  id: string;
  path: string;
  root: string | null;
  seen_at: number;
}

/** The asset rows, read through a connection of the test's own, as another process would read them. */
function rows(test: TestCore): Row[] {
  return withConnection(test, (db) =>
    db.all("SELECT id, path, root, seen_at FROM asset ORDER BY path, id").map((row) => ({
      id: String(row.id),
      path: String(row.path),
      root: row.root === null ? null : String(row.root),
      seen_at: Number(row.seen_at),
    })),
  );
}

function withConnection<T>(test: TestCore, use: (db: Database) => T): T {
  if (test.databasePath === null) throw new Error("The test has no database.");
  const db = openTestDatabase(test.databasePath);
  try {
    return use(db);
  } finally {
    db.close();
  }
}

async function savedKey(test: TestCore, folder = HERO_REVIEW): Promise<string | undefined> {
  return ((await readJson(test.platform, `${folder}/review.json`)) as ReviewFile).asset.key;
}

async function keyed(test: TestCore, path = HERO): Promise<{ assetId: string; key: string }> {
  const assetId = await openAsset(test, path);
  const key = await test.core.assetKey(assetId);
  await test.core.idle();
  return { assetId, key };
}

/** Lets file changes settle through the core's stability checks, including the wait for a missing model. */
async function settle(test: TestCore): Promise<void> {
  for (let check = 0; check < 20; check++) {
    await flush();
    await test.core.idle();
    if (test.clock.pendingTimers === 0) return;
    test.clock.advance(300);
  }
  throw new Error("The stability checks never settled.");
}

describe("a model's key", () => {
  it("is given once, when first asked for, saved in review.json in this build's format, and recorded", async () => {
    const test = await startTestCore(heroFiles(), { database: true });
    const assetId = await openAsset(test);
    await expect(savedKey(test)).resolves.toBeUndefined();
    expect(rows(test)).toEqual([]);

    const changed: ReviewFile[] = [];
    test.core.client.subscribe("review.changed", ({ review }) => changed.push(review));
    const key = await test.core.assetKey(assetId);
    expect(key).toMatch(KEY);
    await expect(test.core.assetKey(assetId)).resolves.toBe(key);
    const saved = (await readJson(test.platform, `${HERO_REVIEW}/review.json`)) as ReviewFile;
    expect(saved).toMatchObject({ format: REVIEW_FORMAT, asset: { path: "Assets/Art/Hero.fbx", key } });
    expect(REVIEW_FORMAT).toBe(4);
    expect(changed.map((review) => review.asset.key)).toEqual([key]);
    await expect(test.core.client.query("review.get", { assetId })).resolves.toMatchObject({ asset: { key } });
    expect(rows(test)).toEqual([{ id: key, path: HERO, root: "/work/game", seen_at: test.clock.now() }]);
    expect(test.errors).toEqual([]);
  });

  it("is kept when the model opens again, which marks its row seen", async () => {
    const test = await startTestCore(heroFiles(), { database: true });
    const { assetId, key } = await keyed(test);
    await test.core.client.execute("asset.close", { assetId });
    test.clock.advance(60_000);

    const reopened = await openAsset(test);
    await expect(test.core.assetKey(reopened)).resolves.toBe(key);
    expect(rows(test)).toEqual([{ id: key, path: HERO, root: "/work/game", seen_at: test.clock.now() }]);
  });

  it("is never given to a model that only opens, nor to another model", async () => {
    const test = await startTestCore(
      { ...heroFiles(), [STRIKER]: fakeAsset({ ...heroSpec, fps: 30 }) },
      {
        database: true,
      },
    );
    await openAsset(test);
    const { key } = await keyed(test, STRIKER);
    await expect(savedKey(test)).resolves.toBeUndefined();
    await expect(savedKey(test, STRIKER_REVIEW)).resolves.toBe(key);
    expect(rows(test).map((row) => row.path)).toEqual([STRIKER]);
  });

  it("is one key when two cores ask for it at once", async () => {
    const test = await startTestCore(heroFiles(), { database: true });
    const second = await startSecondCore(test);
    const first = await openAsset(test);
    const { assetId: other } = await second.window.client.execute("asset.open", { path: HERO });
    await second.core.idle();

    const [a, b] = await Promise.all([test.core.assetKey(first), second.core.assetKey(other)]);
    expect(a).toBe(b);
    await Promise.all([test.core.idle(), second.core.idle()]);
    await expect(savedKey(test)).resolves.toBe(a);
    expect(rows(test).map((row) => row.id)).toEqual([a]);
    expect([...test.errors, ...second.errors]).toEqual([]);
  });

  it("follows the model through a rename from its tab, a rename the core follows, and review.relink", async () => {
    const test = await startTestCore(heroFiles(), { database: true });
    const { assetId, key } = await keyed(test);
    await test.core.client.execute("comment.create", pinComment(assetId));

    await test.window.client.execute("asset.rename", { assetId, name: "Striker.fbx" });
    await test.core.idle();
    await expect(savedKey(test, STRIKER_REVIEW)).resolves.toBe(key);
    expect(rows(test)).toMatchObject([{ id: key, path: STRIKER }]);

    await test.platform.rename(STRIKER, `${ART}/Charger.fbx`);
    await settle(test);
    await expect(test.core.client.query("asset.list", {})).resolves.toMatchObject({
      assets: [{ assetId, path: `${ART}/Charger.fbx` }],
    });
    expect(rows(test)).toMatchObject([{ id: key, path: `${ART}/Charger.fbx` }]);
    await expect(test.core.assetKey(assetId)).resolves.toBe(key);

    await test.core.client.execute("asset.close", { assetId });
    await test.platform.remove(`${ART}/Charger.fbx`);
    await test.platform.writeFile(STRIKER, fakeAsset({ ...heroSpec, fps: 30 }));
    const relinked = await openAsset(test, STRIKER);
    await test.window.client.execute("review.relink", { assetId: relinked, from: `${ART}/Charger.fbx` });
    await test.core.idle();
    expect(rows(test)).toMatchObject([{ id: key, path: STRIKER }]);
    await expect(test.core.assetKey(relinked)).resolves.toBe(key);
    expect(test.errors).toEqual([]);
  });

  it("is recorded once a reviews lock another holder kept is free, without reporting the wait", async () => {
    const test = await startTestCore(heroFiles(), { database: true, lockTimeoutMs: 1000 });
    const { assetId, key } = await keyed(test);
    await test.core.client.execute("asset.close", { assetId });
    withConnection(test, (db) => db.run("DELETE FROM asset"));
    const lock = test.platform.lockKey("/work/game", "reviews");
    const unlock = await test.platform.lock("/work/game", "reviews");

    await test.window.client.execute("asset.open", { path: HERO });
    for (let wait = 0; wait < 4; wait++) {
      await vi.waitFor(() => expect(test.platform.lockWaiters(lock)).toBeGreaterThan(0));
      test.clock.advance(1000);
      await flush();
    }
    expect(rows(test)).toEqual([]);
    await unlock();
    await settle(test);
    expect(rows(test)).toEqual([expect.objectContaining({ id: key, path: HERO })]);
    expect(test.errors).toEqual([]);
  });

  it("follows a review that moved to the model's new name as the model opened", async () => {
    const test = await startTestCore(heroFiles(), { database: true });
    const { assetId, key } = await keyed(test);
    await test.core.client.execute("comment.create", pinComment(assetId));
    await test.core.client.execute("asset.close", { assetId });
    await test.platform.rename(HERO, STRIKER);

    await openAsset(test, STRIKER);
    await expect(savedKey(test, STRIKER_REVIEW)).resolves.toBe(key);
    expect(rows(test)).toMatchObject([{ id: key, path: STRIKER }]);
  });

  it("passes from a review with only versions to the earlier review that replaces it, unless that has its own", async () => {
    const test = await startTestCore(heroFiles(), { database: true });
    const earlier = await openAsset(test);
    await test.core.client.execute("comment.create", pinComment(earlier));
    await test.core.client.execute("asset.close", { assetId: earlier });
    await test.platform.remove(HERO);
    await test.platform.writeFile(STRIKER, fakeAsset({ ...heroSpec, fps: 30 }));
    const { assetId, key } = await keyed(test, STRIKER);

    await test.window.client.execute("review.relink", { assetId, from: HERO });
    await test.core.idle();
    const review = (await readJson(test.platform, `${STRIKER_REVIEW}/review.json`)) as ReviewFile;
    expect(review).toMatchObject({ asset: { key }, comments: [{ text: "The thumb bends outward." }] });
    expect(rows(test)).toMatchObject([{ id: key, path: STRIKER }]);
    expect(test.errors).toEqual([]);
  });

  it("hands the key of a replaced review with only versions over to the earlier review's key", async () => {
    const test = await startTestCore(heroFiles(), { database: true });
    const { assetId: kept, key } = await keyed(test);
    await test.core.client.execute("comment.create", pinComment(kept));
    await test.core.client.execute("asset.close", { assetId: kept });
    await test.platform.remove(HERO);
    await test.platform.writeFile(STRIKER, fakeAsset({ ...heroSpec, fps: 30 }));
    const { assetId, key: replaced } = await keyed(test, STRIKER);
    expect(replaced).not.toBe(key);
    const relinked: Row[][] = [];
    test.core.client.subscribe("review.relinked", () => relinked.push(rows(test)));

    await test.window.client.execute("review.relink", { assetId, from: HERO });
    await test.core.idle();
    await expect(savedKey(test, STRIKER_REVIEW)).resolves.toBe(key);
    await expect(test.core.assetKey(assetId)).resolves.toBe(key);
    expect(relinked).toEqual([[expect.objectContaining({ id: key, path: STRIKER })]]);
    expect(rows(test)).toEqual([expect.objectContaining({ id: key, path: STRIKER })]);
    expect(test.errors).toEqual([]);
  });

  it("hands a replaced key over as the model next opens when the row could not change with the move", async () => {
    const failing = { writes: false };
    const test = await startTestCore(heroFiles(), {
      database: (path) => {
        const db = openTestDatabase(path);
        return {
          ...db,
          run: (sql, params) => {
            if (failing.writes && sql.includes("asset")) throw new Error("disk I/O error");
            return db.run(sql, params);
          },
        };
      },
    });
    const { assetId: kept, key } = await keyed(test);
    await test.core.client.execute("comment.create", pinComment(kept));
    await test.core.client.execute("asset.close", { assetId: kept });
    await test.platform.remove(HERO);
    await test.platform.writeFile(STRIKER, fakeAsset({ ...heroSpec, fps: 30 }));
    const { assetId, key: replaced } = await keyed(test, STRIKER);

    failing.writes = true;
    await test.window.client.execute("review.relink", { assetId, from: HERO });
    await test.core.idle();
    await test.core.client.execute("asset.close", { assetId });
    expect(rows(test)).toEqual([
      expect.objectContaining({ id: key, path: HERO }),
      expect.objectContaining({ id: replaced, path: STRIKER }),
    ]);
    expect(test.errors.length).toBeGreaterThan(0);
    expect(test.errors).toEqual(test.errors.map(() => expect.objectContaining({ message: "disk I/O error" })));
    test.errors.splice(0);

    failing.writes = false;
    const reopened = await openAsset(test, STRIKER);
    expect(rows(test)).toEqual([expect.objectContaining({ id: key, path: STRIKER })]);
    await expect(test.core.assetKey(reopened)).resolves.toBe(key);
    expect(test.errors).toEqual([]);
  });

  it("drops a row left where another model's review is now, without handing its key over, until its review opens", async () => {
    const failing = { writes: false };
    const test = await startTestCore(heroFiles(), {
      database: (path) => {
        const db = openTestDatabase(path);
        return {
          ...db,
          run: (sql, params) => {
            if (failing.writes && sql.includes("asset")) throw new Error("disk I/O error");
            return db.run(sql, params);
          },
        };
      },
    });
    const { assetId, key: moved } = await keyed(test);
    await test.core.client.execute("comment.create", pinComment(assetId));
    failing.writes = true;
    await test.window.client.execute("asset.rename", { assetId, name: "Striker.fbx" });
    await test.core.client.execute("asset.close", { assetId });
    failing.writes = false;
    test.errors.splice(0);
    expect(rows(test)).toEqual([expect.objectContaining({ id: moved, path: HERO })]);

    await test.platform.writeFile(HERO, fakeAsset({ ...heroSpec, fps: 24 }));
    const { key } = await keyed(test, HERO);
    expect(rows(test)).toEqual([expect.objectContaining({ id: key, path: HERO })]);
    await expect(test.core.assetKey(await openAsset(test, STRIKER))).resolves.toBe(moved);
    expect(rows(test)).toEqual([
      expect.objectContaining({ id: key, path: HERO }),
      expect.objectContaining({ id: moved, path: STRIKER }),
    ]);
    expect(test.errors).toEqual([]);
  });

  it("follows the review as it moves, before the model loads again, through each kind of move", async () => {
    const test = await startTestCore(heroFiles(), { database: true });
    const { assetId, key } = await keyed(test);
    await test.core.client.execute("comment.create", pinComment(assetId));
    const relinked: string[][] = [];
    test.core.client.subscribe("review.relinked", () => relinked.push(rows(test).map((row) => row.path)));
    const CHARGER = `${ART}/Charger.fbx`;

    await test.window.client.execute("asset.rename", { assetId, name: "Striker.fbx" });
    await test.platform.rename(STRIKER, CHARGER);
    await settle(test);
    await test.core.client.execute("asset.close", { assetId });
    await test.platform.remove(CHARGER);
    await test.platform.writeFile(STRIKER, fakeAsset({ ...heroSpec, fps: 30 }));
    const relinking = await openAsset(test, STRIKER);
    await test.window.client.execute("review.relink", { assetId: relinking, from: CHARGER });
    await test.core.idle();
    await test.core.client.execute("asset.close", { assetId: relinking });
    await test.platform.rename(STRIKER, HERO);
    const reopened = await openAsset(test, HERO);

    expect(relinked).toEqual([[STRIKER], [CHARGER], [STRIKER], [HERO]]);
    await expect(test.core.assetKey(reopened)).resolves.toBe(key);
    expect(test.errors).toEqual([]);
  });
});

describe("two review folders with one key", () => {
  async function copied(test: TestCore): Promise<void> {
    await test.platform.writeFile(COPY, await test.platform.readFile(HERO));
    await test.platform.writeFile(
      `${COPY_REVIEW}/review.json`,
      await test.platform.readText(`${HERO_REVIEW}/review.json`),
    );
  }

  it("give the copy a key of its own as it opens, so the copy and the original stay two models", async () => {
    const test = await startTestCore(heroFiles(), { database: true });
    const { assetId, key } = await keyed(test);
    await test.core.client.execute("comment.create", pinComment(assetId));
    await copied(test);

    const copy = await openAsset(test, COPY);
    const copyKey = await savedKey(test, COPY_REVIEW);
    expect(copyKey).toMatch(KEY);
    expect(copyKey).not.toBe(key);
    await expect(test.core.assetKey(copy)).resolves.toBe(copyKey);
    await expect(test.core.assetKey(assetId)).resolves.toBe(key);
    await expect(savedKey(test)).resolves.toBe(key);
    expect(rows(test)).toEqual([
      expect.objectContaining({ id: copyKey, path: COPY }),
      expect.objectContaining({ id: key, path: HERO }),
    ]);
    expect((await test.core.client.query("review.get", { assetId: copy })).comments).toHaveLength(1);
    expect(test.errors).toEqual([]);
  });

  /**
   * Gives Hero a key and a comment, copies Hero and its review folder to Copy by hand, and renames Hero to Striker
   * outside Arcue, so that Striker's review moves as it opens.
   */
  async function copiedThenRenamed(test: TestCore): Promise<string> {
    const { assetId, key } = await keyed(test);
    await test.core.client.execute("comment.create", pinComment(assetId));
    await test.core.client.execute("asset.close", { assetId });
    await copied(test);
    await test.platform.rename(HERO, STRIKER);
    return key;
  }

  /** Opens the copy and then the original in a core, and checks that only the original has the key and the comment. */
  async function originalKeeps(test: TestCore, key: string, core: { core: ArcueCore; window: FakeWindow }) {
    const open = async (path: string) => {
      const { assetId } = await core.window.client.execute("asset.open", { path });
      await core.core.idle();
      return assetId;
    };
    const copy = await open(COPY);
    const copyKey = await core.core.assetKey(copy);
    expect(copyKey).not.toBe(key);
    const original = await open(STRIKER);
    await expect(core.core.assetKey(original)).resolves.toBe(key);
    expect((await core.core.client.query("review.get", { assetId: original })).comments).toHaveLength(1);
    expect(rows(test)).toEqual([
      expect.objectContaining({ id: copyKey, path: COPY }),
      expect.objectContaining({ id: key, path: STRIKER }),
    ]);
  }

  it("leave the key with the original whose review moved as it opened, though its tab closed before it loaded", async () => {
    const test = await startTestCore(heroFiles(), { database: true });
    const key = await copiedThenRenamed(test);
    const { assetId } = await test.window.client.execute("asset.open", { path: STRIKER });
    await test.window.client.execute("asset.close", { assetId });
    await test.core.idle();
    expect(rows(test)).toEqual([expect.objectContaining({ id: key, path: STRIKER })]);

    await originalKeeps(test, key, test);
    expect(test.errors).toEqual([]);
  });

  it("leave the key with the original whose review moved as it opened, though its core stopped before it loaded", async () => {
    const test = await startTestCore(heroFiles(), { database: true });
    const key = await copiedThenRenamed(test);
    await test.window.client.execute("asset.open", { path: STRIKER });
    test.core.dispose();

    const second = await startSecondCore(test);
    await originalKeeps(test, key, second);
    expect([...test.errors, ...second.errors]).toEqual([]);
  });

  it("leave the key with the original whose review moved as another core opened it", async () => {
    const test = await startTestCore(heroFiles(), { database: true });
    const second = await startSecondCore(test);
    const key = await copiedThenRenamed(test);
    const { assetId } = await test.window.client.execute("asset.open", { path: STRIKER });
    await test.window.client.execute("asset.close", { assetId });

    await originalKeeps(test, key, second);
    await test.core.idle();
    expect(rows(test).map((row) => row.path)).toEqual([COPY, STRIKER]);
    expect([...test.errors, ...second.errors]).toEqual([]);
  });

  it("leave the key with the folder the database saw first when it had no row for it", async () => {
    const test = await startTestCore(heroFiles(), { database: true });
    const { assetId, key } = await keyed(test);
    await test.core.client.execute("asset.close", { assetId });
    await copied(test);
    withConnection(test, (db) => db.run("DELETE FROM asset"));

    await openAsset(test, COPY);
    await openAsset(test);
    await expect(savedKey(test, COPY_REVIEW)).resolves.toBe(key);
    const heroKey = await savedKey(test);
    expect(heroKey).toMatch(KEY);
    expect(heroKey).not.toBe(key);
    expect(rows(test)).toEqual([
      expect.objectContaining({ id: key, path: COPY }),
      expect.objectContaining({ id: heroKey, path: HERO }),
    ]);
  });

  it("end as two keys when two cores open the original and the copy at once", async () => {
    const test = await startTestCore(heroFiles(), { database: true });
    const { assetId, key } = await keyed(test);
    await test.core.client.execute("asset.close", { assetId });
    await copied(test);
    withConnection(test, (db) => db.run("DELETE FROM asset"));
    const second = await startSecondCore(test);

    const [hero, copy] = await Promise.all([
      test.window.client.execute("asset.open", { path: HERO }),
      second.window.client.execute("asset.open", { path: COPY }),
    ]);
    await Promise.all([test.core.idle(), second.core.idle()]);
    const keys = [await test.core.assetKey(hero.assetId), await second.core.assetKey(copy.assetId)];
    expect(keys).toContain(key);
    expect(new Set(keys).size).toBe(2);
    expect(rows(test).map((row) => [row.path, row.id])).toEqual([
      [COPY, keys[1]],
      [HERO, keys[0]],
    ]);
    expect([...test.errors, ...second.errors]).toEqual([]);
  });

  it("leave the key with the original while it is renamed, though a copy in another repository opens meanwhile", async () => {
    const props = "/work/props";
    const copy = `${props}/Hero.fbx`;
    const copyReview = `${props}/.arcue/reviews/Hero.fbx`;
    const test = await startTestCore(
      { ...heroFiles(), [`${props}/.git/HEAD`]: "ref: refs/heads/main" },
      { database: true },
    );
    const { assetId, key } = await keyed(test);
    await test.core.client.execute("comment.create", pinComment(assetId));
    await test.platform.writeFile(copy, await test.platform.readFile(HERO));
    await test.platform.writeFile(
      `${copyReview}/review.json`,
      await test.platform.readText(`${HERO_REVIEW}/review.json`),
    );
    const second = await startSecondCore(test);
    const moved = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    test.platform.beforeWrite = async (path, _op, actor) => {
      if (actor !== "core-1" || path !== `${STRIKER_REVIEW}/review.json`) return;
      test.platform.beforeWrite = null;
      moved.resolve();
      await release.promise;
    };

    const renamed = test.window.client.execute("asset.rename", { assetId, name: "Striker.fbx" });
    await moved.promise;
    expect(await test.platform.exists(`${HERO_REVIEW}/review.json`)).toBe(false);
    const { assetId: copied } = await second.window.client.execute("asset.open", { path: copy });
    await second.core.idle();
    const copyKey = await second.core.assetKey(copied);
    release.resolve();
    await renamed;
    await test.core.idle();

    expect(copyKey).toMatch(KEY);
    expect(copyKey).not.toBe(key);
    await expect(test.core.assetKey(assetId)).resolves.toBe(key);
    await expect(savedKey(test, STRIKER_REVIEW)).resolves.toBe(key);
    expect(rows(test).map((row) => [row.path, row.id])).toEqual([
      [STRIKER, key],
      [copy, copyKey],
    ]);
    expect([...test.errors, ...second.errors]).toEqual([]);
  });

  it("pass to a review whose original went, once a move another core never recorded is a minute old", async () => {
    const moved = "/work/props/Hero.fbx";
    const test = await startTestCore(
      { ...heroFiles(), "/work/props/.git/HEAD": "ref: refs/heads/main" },
      { database: true },
    );
    const { assetId, key } = await keyed(test);
    await test.core.client.execute("asset.close", { assetId });
    withConnection(test, (db) => db.run("UPDATE asset SET moving_until = ?", [test.clock.now() + 60_000]));
    await test.platform.writeFile(moved, await test.platform.readFile(HERO));
    await test.platform.writeFile(
      "/work/props/.arcue/reviews/Hero.fbx/review.json",
      await test.platform.readText(`${HERO_REVIEW}/review.json`),
    );
    await test.platform.remove(`${HERO_REVIEW}/review.json`);
    await test.platform.remove(HERO);
    test.clock.advance(60_001);

    const { key: kept } = await keyed(test, moved);
    expect(kept).toBe(key);
    expect(rows(test).map((row) => [row.path, row.id])).toEqual([[moved, key]]);
    expect(test.errors).toEqual([]);
  });

  it("are checked again when another core records the key between this core's check and its write", async () => {
    let meanwhile: (() => void) | null = null;
    const test = await startTestCore(heroFiles(), {
      database: (path) => {
        const db = openTestDatabase(path);
        return {
          ...db,
          get: (sql, params) => {
            const row = db.get(sql, params);
            if (!sql.startsWith("SELECT path, root FROM asset")) return row;
            const write = meanwhile;
            meanwhile = null;
            write?.();
            return row;
          },
        };
      },
    });
    const { assetId, key } = await keyed(test);
    await test.core.client.execute("asset.close", { assetId });
    await copied(test);
    withConnection(test, (db) => db.run("DELETE FROM asset"));
    meanwhile = () =>
      withConnection(test, (db) =>
        db.run("INSERT INTO asset (id, path, root, seen_at) VALUES (?, ?, ?, 0)", [key, COPY, "/work/game"]),
      );

    await openAsset(test);
    const heroKey = await savedKey(test);
    expect(heroKey).toMatch(KEY);
    expect(heroKey).not.toBe(key);
    expect(rows(test)).toEqual([
      expect.objectContaining({ id: key, path: COPY }),
      expect.objectContaining({ id: heroKey, path: HERO }),
    ]);
    expect(test.errors).toEqual([]);
  });

  it("are one review when a link or another spelling reaches the same folder, which keeps its key", async () => {
    const test = await startTestCore(heroFiles(), { database: true });
    const { assetId, key } = await keyed(test);
    await test.core.client.execute("asset.close", { assetId });
    await test.platform.symlink("/link/game", "/work/game");

    const linked = await openAsset(test, "/link/game/Assets/Art/Hero.fbx");
    await expect(test.core.assetKey(linked)).resolves.toBe(key);
    await expect(savedKey(test)).resolves.toBe(key);
    expect(rows(test)).toEqual([expect.objectContaining({ id: key, path: "/link/game/Assets/Art/Hero.fbx" })]);
  });

  it("give a folder a key of its own while the drive of the folder the database names is not connected", async () => {
    const usb = "/Volumes/USB/game";
    const files = { [`${usb}/.git/HEAD`]: "ref: refs/heads/main", [`${usb}/Hero.fbx`]: fakeAsset(heroSpec) };
    const test = await startTestCore(files, { database: true });
    const { assetId, key } = await keyed(test, `${usb}/Hero.fbx`);
    await test.core.client.execute("asset.close", { assetId });
    const review = await test.platform.readText(`${usb}/.arcue/reviews/Hero.fbx/review.json`);
    await test.platform.writeFile("/work/copy/.git/HEAD", "ref: refs/heads/main");
    await test.platform.writeFile("/work/copy/Hero.fbx", fakeAsset(heroSpec));
    await test.platform.writeFile("/work/copy/.arcue/reviews/Hero.fbx/review.json", review);
    await test.platform.remove("/Volumes/USB");

    const copy = await openAsset(test, "/work/copy/Hero.fbx");
    const copyKey = await test.core.assetKey(copy);
    expect(copyKey).toMatch(KEY);
    expect(copyKey).not.toBe(key);
    await expect(savedKey(test, "/work/copy/.arcue/reviews/Hero.fbx")).resolves.toBe(copyKey);
    expect(rows(test)).toEqual([
      expect.objectContaining({ id: key, path: `${usb}/Hero.fbx`, root: usb }),
      expect.objectContaining({ id: copyKey, path: "/work/copy/Hero.fbx" }),
    ]);

    for (const [path, data] of Object.entries(files)) await test.platform.writeFile(path, data);
    await test.platform.writeFile(`${usb}/.arcue/reviews/Hero.fbx/review.json`, review);
    await expect(test.core.assetKey(await openAsset(test, `${usb}/Hero.fbx`))).resolves.toBe(key);
    expect(rows(test).map((row) => row.id)).toEqual([key, copyKey]);
    expect(test.errors).toEqual([]);
  });

  it("give a folder a key of its own while the folder the database names can't be read", async () => {
    const test = await startTestCore(heroFiles(), { database: true });
    const { assetId, key } = await keyed(test);
    await test.core.client.execute("asset.close", { assetId });
    await copied(test);
    const review = await test.platform.readText(`${HERO_REVIEW}/review.json`);
    await test.platform.writeFile(`${HERO_REVIEW}/review.json`, "{ broken");

    const copy = await openAsset(test, COPY);
    const copyKey = await test.core.assetKey(copy);
    expect(copyKey).not.toBe(key);
    await expect(savedKey(test, COPY_REVIEW)).resolves.toBe(copyKey);
    expect(rows(test)).toEqual([
      expect.objectContaining({ id: copyKey, path: COPY }),
      expect.objectContaining({ id: key, path: HERO }),
    ]);

    await test.platform.writeFile(`${HERO_REVIEW}/review.json`, review);
    await expect(test.core.assetKey(await openAsset(test))).resolves.toBe(key);
    expect(test.errors).toEqual([]);
  });
});

describe("a model's key without Arcue's database", () => {
  it("is given and kept in review.json when the host keeps no database", async () => {
    const test = await startTestCore(heroFiles());
    const { assetId, key } = await keyed(test);
    expect(key).toMatch(KEY);
    await expect(savedKey(test)).resolves.toBe(key);
    await test.window.client.execute("asset.rename", { assetId, name: "Striker.fbx" });
    await expect(test.core.assetKey(assetId)).resolves.toBe(key);
    expect(test.errors).toEqual([]);
  });

  it("is given while the database opens read only, which gets no row", async () => {
    const test = await startTestCore(heroFiles(), {
      database: (path) => {
        const db = openTestDatabase(path);
        db.exec("PRAGMA user_version = 99");
        return db;
      },
    });
    const { assetId, key } = await keyed(test);
    await test.core.client.execute("comment.create", pinComment(assetId));
    await expect(savedKey(test)).resolves.toBe(key);
    withConnection(test, (db) =>
      expect(db.get("SELECT count(*) AS tables FROM sqlite_master WHERE name = 'asset'")).toEqual({ tables: 0 }),
    );
    expect(test.errors).toEqual([]);
  });

  it("is given without a row, and without an error, once a newer Arcue changed the database the core has open", async () => {
    const logged: string[] = [];
    const test = await startTestCore(heroFiles(), {
      database: true,
      core: { log: (message) => logged.push(message) },
    });
    withConnection(test, (db) => db.exec(`ALTER TABLE asset ADD COLUMN later TEXT; PRAGMA user_version = 99`));

    const { assetId, key } = await keyed(test);
    await expect(savedKey(test)).resolves.toBe(key);
    expect(rows(test)).toEqual([]);
    await test.window.client.execute("asset.rename", { assetId, name: "Striker.fbx" });
    await expect(test.core.assetKey(assetId)).resolves.toBe(key);
    expect(rows(test)).toEqual([]);
    expect(logged.filter((message) => message.includes("read only from now on"))).toHaveLength(1);
    expect(test.errors).toEqual([]);
  });

  it("is given when writing its row fails, which is reported, and the model is reviewed as before", async () => {
    const test = await startTestCore(heroFiles(), {
      database: (path) => {
        const db = openTestDatabase(path);
        return {
          ...db,
          run: (sql, params) => {
            if (sql.includes("INTO asset")) throw new Error("disk I/O error");
            return db.run(sql, params);
          },
        };
      },
    });
    const { assetId, key } = await keyed(test);
    await expect(savedKey(test)).resolves.toBe(key);
    expect(test.errors).toEqual([expect.objectContaining({ message: "disk I/O error" })]);
    await test.core.client.execute("comment.create", pinComment(assetId));
    expect((await test.core.client.query("review.get", { assetId })).comments).toHaveLength(1);
    expect(rows(test)).toEqual([]);
  });

  it("is read in another shape from a review a newer Arcue saved, which still opens with its comments", async () => {
    const test = await startTestCore(heroFiles(), { database: true });
    const assetId = await openAsset(test);
    await test.core.client.execute("comment.create", pinComment(assetId));
    await test.core.client.execute("asset.close", { assetId });
    const saved = (await readJson(test.platform, `${HERO_REVIEW}/review.json`)) as ReviewFile;
    const key = "model:01M4GP93004TFF59TDWH9EDD1R/2";
    const newer = { ...saved, format: REVIEW_FORMAT + 1, asset: { ...saved.asset, key } };
    await test.platform.writeFile(`${HERO_REVIEW}/review.json`, JSON.stringify(newer));

    const reopened = await openAsset(test);
    await expect(test.core.client.query("review.get", { assetId: reopened })).resolves.toMatchObject({
      asset: { key },
      comments: [{ text: "The thumb bends outward." }],
    });
    await expect(test.core.assetKey(reopened)).resolves.toBe(key);
    await expect(savedKey(test)).resolves.toBe(key);
    expect(test.errors).toEqual([]);
  });

  it("is read from a review a newer Arcue saved, which gets none it lacks", async () => {
    const test = await startTestCore(heroFiles(), { database: true });
    const { assetId, key } = await keyed(test);
    await test.core.client.execute("asset.close", { assetId });
    const saved = (await readJson(test.platform, `${HERO_REVIEW}/review.json`)) as ReviewFile;
    const newer = (review: ReviewFile) => JSON.stringify({ ...review, format: REVIEW_FORMAT + 1, notes: "Kept." });
    await test.platform.writeFile(`${HERO_REVIEW}/review.json`, newer(saved));
    await expect(test.core.assetKey(await openAsset(test))).resolves.toBe(key);

    await test.platform.writeFile(STRIKER, fakeAsset({ ...heroSpec, fps: 30 }));
    const striker = await openAsset(test, STRIKER);
    const { key: _key, ...asset } = saved.asset;
    await test.platform.writeFile(
      `${STRIKER_REVIEW}/review.json`,
      newer({ ...saved, asset: { ...asset, path: "Assets/Art/Striker.fbx" } }),
    );
    await settle(test);
    await expect(test.core.assetKey(striker)).rejects.toMatchObject({ code: "forbidden" });
    await expect(test.platform.readText(`${STRIKER_REVIEW}/review.json`)).resolves.toContain("Kept.");
  });
});
