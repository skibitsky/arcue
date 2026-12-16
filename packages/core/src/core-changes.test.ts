import { FakeRpcError, type TurnScript } from "@arcue/agents/testing";
import type { ChangeEntry, EventPayload } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import { type ChatTest, newChatId, secondChatCore, setupChat } from "./chat-test-support";
import { ArcueCore } from "./core";
import { OBJECT_GRACE_MS, sha256Of } from "./objects";
import { HELD_VERSIONS } from "./open-asset";
import {
  type FakeAssetSpec,
  FakeWindow,
  fakeAsset,
  HERO,
  HERO_REVIEW,
  heroFiles,
  heroSpec,
  looseComment,
  openAsset,
  type SecondCore,
  startSecondCore,
  startTestCore,
  type TestCore,
} from "./test-support";
import { COLLECT_GAP_MS, TURN_GRACE_MS } from "./version-history";

const OBJECTS = "/work/game/.arcue/objects";

const raised = (z: number): FakeAssetSpec => ({ ...heroSpec, meshes: [{ name: "Body", grid: 3, offset: [0, 0, z] }] });

async function exportVersion(test: TestCore, assetId: string, spec: FakeAssetSpec): Promise<string> {
  await test.platform.writeFile(HERO, fakeAsset(spec));
  const { version } = await test.core.client.execute("asset.reload", { assetId });
  await test.core.idle();
  return version;
}

async function changes(test: TestCore, assetId: string, before?: string) {
  return test.window.client.query("changes.list", { assetId, ...(before === undefined ? {} : { before }) });
}

function recorded(test: TestCore, assetId: string): (ChangeEntry | null)[] {
  const events: (ChangeEntry | null)[] = [];
  test.window.client.subscribe("changes.updated", (event: EventPayload<"changes.updated">) => {
    if (event.assetId === assetId) events.push(event.change);
  });
  return events;
}

async function objects(test: TestCore): Promise<string[]> {
  return (await test.platform.list(OBJECTS))
    .map((entry) => entry.name)
    .filter((name) => /^[0-9a-f]{64}$/.test(name))
    .sort();
}

describe("the change history", () => {
  it("records the original once a model opens, and each change from outside, with copies of its files", async () => {
    const test = await startTestCore(heroFiles());
    const assetId = await openAsset(test);
    const events = recorded(test, assetId);
    await test.core.idle();
    const { changes: opened } = await changes(test, assetId);
    expect(opened).toHaveLength(1);
    const original = opened[0];
    const sha = await sha256Of(new TextEncoder().encode(fakeAsset(heroSpec)) as Uint8Array<ArrayBuffer>);
    expect(original).toMatchObject({
      from: null,
      cause: { kind: "opened" },
      files: [{ file: "Hero.fbx", sha256: sha }],
      shows: { from: false, to: true },
    });
    expect(await objects(test)).toEqual([sha]);
    await expect(test.platform.readText("/work/game/.arcue/.gitignore")).resolves.toBe("*\n");
    await expect(test.platform.readText(`${OBJECTS}/.gitignore`)).resolves.toBe("*\n");

    const second = await exportVersion(test, assetId, raised(0.1));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ from: original?.to, to: second, cause: { kind: "outside" } });
    const { changes: both, earlier } = await changes(test, assetId);
    expect(both.map((change) => change.to)).toEqual([second, original?.to]);
    expect(both[0]?.shows).toEqual({ from: true, to: true });
    expect(earlier).toBeNull();
    expect(await objects(test)).toHaveLength(2);
  });

  it("records nothing when the model opens again at the version its newest change ends at", async () => {
    const test = await startTestCore(heroFiles());
    let assetId = await openAsset(test);
    await exportVersion(test, assetId, raised(0.1));
    await test.core.client.execute("asset.close", { assetId });
    assetId = await openAsset(test);
    await test.core.idle();
    expect((await changes(test, assetId)).changes).toHaveLength(2);
    await test.platform.writeFile(HERO, fakeAsset(heroSpec));
    await test.core.client.execute("asset.close", { assetId });
    assetId = await openAsset(test);
    await test.core.idle();
    expect((await changes(test, assetId)).changes.map((change) => change.cause.kind)).toEqual([
      "outside",
      "outside",
      "opened",
    ]);
  });

  it("reads an earlier version back from its copies after Arcue restarts, and compares with it", async () => {
    const test = await startTestCore(heroFiles());
    let assetId = await openAsset(test);
    const { version: first } = await test.core.client.query("scene.get", { assetId });
    for (let step = 1; step <= HELD_VERSIONS + 1; step++) await exportVersion(test, assetId, raised(step / 10));
    await test.core.shutdown();
    const core = await ArcueCore.start({
      platform: test.platform.forCore("core-3"),
      onError: (error) => test.errors.push(error),
    });
    new FakeWindow(core, "window-3");
    const { assetId: reopened } = await core.client.execute("asset.open", { path: HERO });
    await core.idle();
    assetId = reopened;
    const read = await core.client.query("scene.get", { assetId, version: first });
    expect(read.scene.meshes[0]?.restPositions[2]).toBe(0);
    const diff = await core.client.query("scene.diff", { assetId, from: first });
    expect(diff.meshes[0]?.change).toBe("moved");
    await core.shutdown();
  });

  it("reads an earlier version back without the composition file it did not have yet", async () => {
    const test = await startTestCore(heroFiles());
    const assetId = await openAsset(test);
    const { version: first } = await test.core.client.query("scene.get", { assetId });
    await test.platform.writeFile(`${HERO_REVIEW}/composition.json`, JSON.stringify({ version: 1, hidden: ["Body"] }));
    await test.core.client.execute("asset.reload", { assetId });
    await test.core.idle();
    for (let step = 1; step <= HELD_VERSIONS + 1; step++) await exportVersion(test, assetId, raised(step / 10));
    const { changes: listed } = await changes(test, assetId);
    expect(listed.at(-2)?.files.map((file) => file.file)).toEqual(["Hero.fbx", "composition.json"]);
    const read = await test.core.client.query("scene.get", { assetId, version: first });
    expect(read.version).toBe(first);
  });

  it("reads an earlier version back without a member or an image that came after it", async () => {
    const prop = "/work/game/Assets/Art/Prop.fbx";
    const image = "/work/game/Assets/Art/Hero.png";
    const textured = (step: number): FakeAssetSpec => ({ ...raised(step), textures: ["Hero.png"] });
    const test = await startTestCore({
      ...heroFiles(textured(0)),
      [`${HERO_REVIEW}/composition.json`]: JSON.stringify({ version: 1, attach: [{ file: "Prop.fbx" }] }),
    });
    const assetId = await openAsset(test);
    const { version: first } = await test.core.client.query("scene.get", { assetId });
    await test.platform.writeFile(prop, fakeAsset({ meshes: [{ name: "Prop", grid: 2 }], clips: [] }));
    await test.platform.writeFile(image, "image");
    for (let step = 1; step <= HELD_VERSIONS + 1; step++) await exportVersion(test, assetId, textured(step / 10));
    const { changes: listed } = await changes(test, assetId);
    expect(listed[0]?.files.map((file) => file.file).sort()).toEqual(
      ["Hero.fbx", "Hero.png", "Prop.fbx", "composition.json"].sort(),
    );
    const read = await test.core.client.query("scene.get", { assetId, version: first });
    expect(read.version).toBe(first);
    expect(read.scene.textures).toHaveLength(0);
  });

  it("keeps a copy of an image the model only locates, and reads an earlier version back with it", async () => {
    const spare = "/work/game/Assets/Art/Spare.png";
    const locating = (step: number): FakeAssetSpec => ({ ...raised(step), locatedTextures: ["Spare.png"] });
    const test = await startTestCore({ ...heroFiles(locating(0)), [spare]: "spare" });
    const assetId = await openAsset(test);
    const { version: first } = await test.core.client.query("scene.get", { assetId });
    for (let step = 1; step <= HELD_VERSIONS + 1; step++) await exportVersion(test, assetId, locating(step / 10));
    await test.platform.remove(spare);
    await exportVersion(test, assetId, locating(1));
    const { changes: listed } = await changes(test, assetId);
    expect(listed.at(-1)?.files.map((file) => file.file)).toEqual(["Hero.fbx", "Spare.png"]);
    const read = await test.core.client.query("scene.get", { assetId, version: first });
    expect(read.version).toBe(first);
  });

  it("reads an earlier version back with an image it found in a folder that is gone since", async () => {
    const finding = (step: number): FakeAssetSpec => ({ ...raised(step), foundTextures: ["Body.png"] });
    const test = await startTestCore({
      ...heroFiles(finding(0)),
      "/work/game/Assets/Art/Textures/Body.png": "body",
    });
    const assetId = await openAsset(test);
    const { version: first } = await test.core.client.query("scene.get", { assetId });
    await test.platform.remove("/work/game/Assets/Art/Textures");
    for (let step = 1; step <= HELD_VERSIONS + 1; step++) await exportVersion(test, assetId, finding(step / 10));
    const read = await test.core.client.query("scene.get", { assetId, version: first });
    expect(read.version).toBe(first);
    expect(read.scene.textures.map((texture) => texture.foundPath)).toEqual(["Textures/Body.png"]);
  });

  it("copies a file again when its copy went missing since Arcue last saw it", async () => {
    const test = await startTestCore(heroFiles());
    const assetId = await openAsset(test);
    await exportVersion(test, assetId, raised(0.1));
    await test.platform.remove(OBJECTS);
    await exportVersion(test, assetId, heroSpec);
    const { changes: listed } = await changes(test, assetId);
    expect(listed[0]?.shows.to).toBe(true);
    expect(await objects(test)).toEqual([listed[0]?.files[0]?.sha256]);
  });

  it("refuses an earlier version once its copies are gone", async () => {
    const test = await startTestCore(heroFiles());
    const assetId = await openAsset(test);
    const { version: first } = await test.core.client.query("scene.get", { assetId });
    for (let step = 1; step <= HELD_VERSIONS + 1; step++) await exportVersion(test, assetId, raised(step / 10));
    await test.platform.remove(OBJECTS);
    await expect(test.core.client.query("scene.get", { assetId, version: first })).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(test.core.client.query("scene.get", { assetId, version: "0123456789abcdef" })).rejects.toMatchObject({
      code: "not-found",
    });
  });

  it("lets go of copies past the settings' limits, an hour later, but never of the original or what it holds", async () => {
    const test = await startTestCore({
      ...heroFiles(),
      "/app-data/settings.json": JSON.stringify({ versionHistory: { maxVersionsPerModel: 2 } }),
    });
    const assetId = await openAsset(test);
    const events = recorded(test, assetId);
    await test.core.idle();
    const versions = [(await changes(test, assetId)).changes[0]?.to];
    for (let step = 1; step <= 4; step++) versions.push(await exportVersion(test, assetId, raised(step / 10)));
    expect(await objects(test)).toHaveLength(5);
    test.clock.advance(Math.max(OBJECT_GRACE_MS, COLLECT_GAP_MS));
    versions.push(await exportVersion(test, assetId, raised(0.5)));
    expect(await objects(test)).toHaveLength(3);
    expect(events.at(-1)).toBeNull();
    const shown = (await changes(test, assetId)).changes.map((change) => [change.to, change.shows.to]);
    expect(shown).toEqual([
      [versions[5], true],
      [versions[4], true],
      [versions[3], true],
      [versions[2], true],
      [versions[1], false],
      [versions[0], true],
    ]);
    await test.core.client.execute("settings.set", { versionHistory: { maxVersionsPerModel: 1 } });
    await test.core.idle();
    expect(await objects(test)).toHaveLength(2);
  });
});

describe("the change history's copies", () => {
  it("reads the model once when Arcue opens it again at the version its log ends at", async () => {
    const test = await startTestCore(heroFiles());
    await openAsset(test);
    await test.core.shutdown();
    const second = await startSecondCore(test);
    let reads = 0;
    test.platform.beforeRead = (path) => {
      if (path === HERO) reads++;
    };
    const { assetId } = await second.window.client.execute("asset.open", { path: HERO });
    await second.core.idle();
    expect((await second.window.client.query("changes.list", { assetId })).changes).toHaveLength(1);
    expect(reads).toBe(1);
  });

  it("writes a copy again when the one on disk is not the size its change records", async () => {
    const test = await startTestCore(heroFiles());
    const assetId = await openAsset(test);
    const original = (await changes(test, assetId)).changes[0]?.files[0];
    const copy = `${OBJECTS}/${original?.sha256}`;
    await test.platform.writeFile(copy, "");
    await exportVersion(test, assetId, raised(0.1));
    await exportVersion(test, assetId, heroSpec);
    expect((await changes(test, assetId)).changes[0]?.files[0]?.sha256).toBe(original?.sha256);
    expect((await test.platform.stat(copy))?.size).toBe(original?.size);
  });

  it("keeps the copies out of git with their own .gitignore when the repository shares its reviews", async () => {
    const test = await startTestCore({ ...heroFiles(), "/work/game/.arcue/reviews/README.md": "shared" });
    await openAsset(test);
    expect(await objects(test)).toHaveLength(1);
    expect(await test.platform.exists("/work/game/.arcue/.gitignore")).toBe(false);
    await expect(test.platform.readText(`${OBJECTS}/.gitignore`)).resolves.toBe("*\n");
  });

  it("keeps no copies where files last only while the host runs, as in the web host, and still lists the changes", async () => {
    const test = await startTestCore({ [HERO]: fakeAsset(heroSpec) }, { transient: true });
    const assetId = await openAsset(test);
    const { version: first } = await test.core.client.query("scene.get", { assetId });
    const second = await exportVersion(test, assetId, raised(0.1));
    const listed = (await changes(test, assetId)).changes;
    expect(listed.map((change) => [change.to, change.shows])).toEqual([
      [second, { from: true, to: true }],
      [first, { from: false, to: true }],
    ]);
    expect(await test.platform.exists("/app-data/objects")).toBe(false);
  });

  it("keeps no copies in an objects folder reached through a link, which it could never let go of", async () => {
    const test = await startTestCore(
      { ...heroFiles(), "/work/game/.arcue/.gitignore": "*\n", "/disk2/objects/notes.txt": "mine" },
      { symlinks: { [OBJECTS]: "/disk2/objects" } },
    );
    const assetId = await openAsset(test);
    await exportVersion(test, assetId, raised(0.1));
    expect((await changes(test, assetId)).changes).toHaveLength(2);
    expect((await test.platform.list("/disk2/objects")).map((entry) => entry.name)).toEqual(["notes.txt"]);
  });

  it("never writes the change log through a link", async () => {
    const test = await startTestCore(
      { ...heroFiles(), "/elsewhere/changes/notes.txt": "mine" },
      { symlinks: { [`${HERO_REVIEW}/changes`]: "/elsewhere/changes" } },
    );
    await openAsset(test);
    await test.core.idle();
    expect((await test.platform.list("/elsewhere/changes")).map((entry) => entry.name)).toEqual(["notes.txt"]);
    expect(test.errors).toEqual([expect.objectContaining({ code: "conflict" })]);
  });

  it("reads an earlier version of a model with an animation file back after the model was renamed in its tab", async () => {
    const wave = fakeAsset({ meshes: [], clips: [{ name: "Wave", frames: 11 }] });
    const test = await startTestCore({ ...heroFiles(), "/work/game/Assets/Art/Hero@Wave.fbx": wave });
    const assetId = await openAsset(test);
    const first = (await changes(test, assetId)).changes[0]?.to ?? "";
    await exportVersion(test, assetId, raised(0.1));
    await test.window.client.execute("asset.rename", { assetId, name: "Striker.fbx" });
    await test.core.idle();
    await test.core.shutdown();
    const core = await ArcueCore.start({
      platform: test.platform.forCore("core-3"),
      onError: (error) => test.errors.push(error),
    });
    const window = new FakeWindow(core, "window-3");
    const { assetId: renamed } = await window.client.execute("asset.open", {
      path: "/work/game/Assets/Art/Striker.fbx",
    });
    await core.idle();
    const listed = (await window.client.query("changes.list", { assetId: renamed })).changes;
    expect(listed.map((change) => change.to)).toContain(first);
    await expect(core.client.query("scene.get", { assetId: renamed, version: first })).resolves.toMatchObject({
      version: first,
    });
    await core.shutdown();
  });
});

describe("the change history of a composition", () => {
  it("names a change of the composition in Arcue's own window as Arcue's, and its undo too", async () => {
    const test = await startTestCore({
      ...heroFiles(),
      "/work/game/Assets/Art/Prop.fbx": fakeAsset({ meshes: [{ name: "Prop", grid: 2 }], clips: [] }),
    });
    const assetId = await openAsset(test);
    await test.window.client.execute("composition.addFile", { assetId, file: "Prop.fbx", role: "set" });
    await test.core.idle();
    const added = (await changes(test, assetId)).changes;
    expect(added.map((change) => change.cause)).toEqual([{ kind: "arcue" }, { kind: "opened" }]);
    expect(added[0]?.files.map((file) => file.file)).toContain("composition.json");
    await test.window.client.execute("review.undo", { assetId });
    await test.core.idle();
    expect((await changes(test, assetId)).changes.map((change) => change.cause.kind)).toEqual([
      "arcue",
      "arcue",
      "opened",
    ]);
    await exportVersion(test, assetId, raised(0.1));
    expect((await changes(test, assetId)).changes[0]?.cause).toEqual({ kind: "outside" });
  });
});

describe("the change history with two cores", () => {
  async function both(): Promise<{ test: TestCore; second: SecondCore; a: string; b: string }> {
    const test = await startTestCore(heroFiles());
    const second = await startSecondCore(test);
    const a = await openAsset(test);
    const { assetId: b } = await second.window.client.execute("asset.open", { path: HERO });
    await second.core.idle();
    await test.core.idle();
    return { test, second, a, b };
  }

  it("keeps one log in order when two cores show the model as it changes", async () => {
    const { test, second, a, b } = await both();
    const versions: string[] = [];
    for (let step = 1; step <= 3; step++) {
      await test.platform.writeFile(HERO, fakeAsset(raised(step / 10)));
      const [one] = await Promise.all([
        test.core.client.execute("asset.reload", { assetId: a }),
        second.core.client.execute("asset.reload", { assetId: b }),
      ]);
      versions.push(one.version);
      await test.core.idle();
      await second.core.idle();
    }
    const listed = (await changes(test, a)).changes;
    expect(listed.map((change) => change.to).slice(0, 3)).toEqual([...versions].reverse());
    expect(listed).toHaveLength(4);
    const lines = (await test.platform.readText(`${HERO_REVIEW}/changes/000000.jsonl`)).trim().split("\n");
    expect(lines).toHaveLength(4);
  });

  it("tells both cores' windows of a change that both cores show", async () => {
    const { test, second, a, b } = await both();
    const first = recorded(test, a);
    const other: (ChangeEntry | null)[] = [];
    second.window.client.subscribe("changes.updated", (event) => other.push(event.change));
    await test.platform.writeFile(HERO, fakeAsset(raised(0.1)));
    await Promise.all([
      test.core.client.execute("asset.reload", { assetId: a }),
      second.core.client.execute("asset.reload", { assetId: b }),
    ]);
    await test.core.idle();
    await second.core.idle();
    expect((await changes(test, a)).changes).toHaveLength(2);
    expect(first.map((change) => change?.id)).toEqual(other.map((change) => change?.id));
    expect(first).toHaveLength(1);
  });

  it("records no version whose files changed before it got the reviews lock", async () => {
    const test = await startTestCore(heroFiles());
    const gate = Promise.withResolvers<void>();
    let holding = false;
    const second = await startSecondCore(test, {
      wrap: (platform) => ({
        ...platform,
        lock: async (folder, name) => {
          if (holding) await gate.promise;
          return platform.lock(folder, name);
        },
      }),
    });
    const a = await openAsset(test);
    const { assetId: b } = await second.window.client.execute("asset.open", { path: HERO });
    await second.core.idle();
    const original = (await changes(test, a)).changes[0]?.to;
    test.platform.beforeWrite = (path, _op, actor) => {
      if (actor === "core-2" && path === `${HERO_REVIEW}/review.json`) holding = true;
    };
    await test.platform.writeFile(HERO, fakeAsset(raised(0.1)));
    await second.core.client.execute("asset.reload", { assetId: b });
    expect(holding).toBe(true);
    await test.core.client.execute("asset.reload", { assetId: a });
    await test.core.idle();
    await test.platform.writeFile(HERO, fakeAsset(heroSpec));
    await test.core.client.execute("asset.reload", { assetId: a });
    await test.core.idle();
    gate.resolve();
    await second.core.idle();
    const listed = (await changes(test, a)).changes;
    expect(listed[0]?.to).toBe(original);
    expect(listed).toHaveLength(3);
  });
});

function chatSetup(
  onTurn: (turn: TurnScript) => void | Promise<void>,
  files: Record<string, string> = {},
): Promise<ChatTest> {
  return setupChat({
    files,
    prepare: (fake) => {
      fake.onTurn = onTurn;
      fake.onEphemeralTurn = () => undefined;
    },
  });
}

async function untilTurn(test: ChatTest): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt++) {
    await test.core.idle();
    for (let index = 0; index < 30; index++) await Promise.resolve();
    if (test.fake().keptCalls("turn/start").length > 0) return;
  }
  throw new Error("The turn did not start.");
}

describe("changes an agent makes", () => {
  it.each(["here", "another core"])(
    "leaves overlapping writes unattributed when the second chat runs in %s",
    async (where) => {
      const test = await chatSetup(() => undefined);
      const { assetId } = test;
      await test.send("Raise body", { itemId: "arcue:user:raise" });
      await untilTurn(test);
      test.clock.advance(500);
      const middle = await exportVersion(test, assetId, raised(0.01));
      const other = where === "here" ? test : await secondChatCore(test);
      test.clock.advance(500);
      await other.send("Read only, tell me the current height", { chatId: newChatId(), itemId: "arcue:user:read" });
      await test.settle();
      test.clock.advance(500);
      const last = await exportVersion(test, assetId, raised(0.02));
      const list = (await changes(test, assetId)).changes;
      expect(list[0]).toMatchObject({ from: middle, to: last, cause: { kind: "outside" } });
      expect(list[1]?.cause).toMatchObject({ kind: "chat", chat: test.chatId, message: "arcue:user:raise" });
    },
  );

  it("does not mistake the end of one chat for another with the same message id", async () => {
    const turns: TurnScript[] = [];
    const test = await chatSetup((turn) => {
      turns.push(turn);
    });
    const { assetId } = test;
    const itemId = "arcue:user:same";
    await test.send("Raise body", { itemId });
    await untilTurn(test);
    const other = newChatId();
    await test.send("What height?", { chatId: other, itemId });
    await test.settle();
    turns[1]?.complete();
    await test.untilIdle(other);
    await exportVersion(test, assetId, raised(0.01));
    expect((await changes(test, assetId)).changes[0]?.cause).toEqual({ kind: "outside" });
    test.clock.advance(TURN_GRACE_MS + 1);
    await exportVersion(test, assetId, raised(0.02));
    expect((await changes(test, assetId)).changes[0]?.cause).toMatchObject({ kind: "chat", chat: test.chatId });
  });

  it("makes one change of a turn's writes, named after the message that started it", async () => {
    let finish: () => void = () => undefined;
    const test = await chatSetup((turn) => {
      finish = () => turn.complete();
    });
    const { assetId } = test;
    await test.core.client.execute("comment.create", looseComment(assetId));
    await test.core.idle();
    const original = (await changes(test, assetId)).changes[0]?.to;
    await test.send("Make it taller", { itemId: "arcue:user:taller" });
    await untilTurn(test);
    await exportVersion(test, assetId, raised(0.1));
    const last = await exportVersion(test, assetId, raised(0.2));
    finish();
    await test.untilIdle();
    const list = (await changes(test, assetId)).changes;
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({
      from: original,
      to: last,
      cause: {
        kind: "chat",
        chat: test.chatId,
        message: "arcue:user:taller",
        text: "Make it taller",
        round: 1,
        provider: "codex",
      },
    });
    expect(list[0]?.cause.kind === "chat" ? list[0].cause.comments : null).toHaveLength(1);

    test.clock.advance(TURN_GRACE_MS + 1);
    await exportVersion(test, assetId, raised(0.3));
    expect((await changes(test, assetId)).changes[0]?.cause).toEqual({ kind: "outside" });
  });

  it("counts a write that lands just after the turn ended, and drops the change when the model went back", async () => {
    const test = await chatSetup((turn) => turn.complete());
    const { assetId } = test;
    await test.core.idle();
    await test.send("Try a pose", { itemId: "arcue:user:pose" });
    await test.untilIdle();
    await exportVersion(test, assetId, raised(0.1));
    const list = (await changes(test, assetId)).changes;
    expect(list.map((change) => change.cause.kind)).toEqual(["chat", "opened"]);
    const events = recorded(test, assetId);
    await exportVersion(test, assetId, heroSpec);
    expect(events).toEqual([null]);
    expect((await changes(test, assetId)).changes.map((change) => change.cause.kind)).toEqual(["opened"]);
  });

  it("names the change of a turn that went on while its model was closed after the message, once the model opens", async () => {
    let finish: () => void = () => undefined;
    const test = await chatSetup((turn) => {
      finish = () => turn.complete();
    });
    await test.core.idle();
    const original = (await changes(test, test.assetId)).changes[0]?.to;
    await test.send("Make it taller", { itemId: "arcue:user:taller" });
    await untilTurn(test);
    await test.window.client.execute("asset.close", { assetId: test.assetId });
    await test.core.idle();
    await test.platform.writeFile(HERO, fakeAsset(raised(0.1)));
    const reopened = await openAsset(test);
    await test.core.idle();
    const last = await exportVersion(test, reopened, raised(0.2));
    expect((await test.state()).status).toBe("working");
    finish();
    await test.untilIdle();
    const list = (await changes(test, reopened)).changes;
    expect(list.map((change) => change.cause.kind)).toEqual(["chat", "opened"]);
    expect(list[0]).toMatchObject({
      from: original,
      to: last,
      cause: { kind: "chat", chat: test.chatId, message: "arcue:user:taller", text: "Make it taller" },
    });
  });

  it("names the change of the turn a steer that raced the end of the previous turn started after it", async () => {
    const turns: { running: TurnScript | null } = { running: null };
    let steered = false;
    const test = await setupChat({
      prepare: (fake) => {
        fake.onEphemeralTurn = () => undefined;
        fake.onTurn = (turn) => {
          turns.running = turn;
        };
        fake.handle("turn/steer", (params) => {
          steered = true;
          turns.running?.complete();
          throw new FakeRpcError(-32600, `expected active turn id ${String(params.expectedTurnId)}`);
        });
      },
    });
    await test.send("Start");
    await test.settle();
    await test.core.client.execute("comment.create", looseComment(test.assetId));
    await test.send("Make it taller", { itemId: "arcue:user:taller" });
    for (let attempt = 0; attempt < 50 && test.fake().keptCalls("turn/start").length < 2; attempt++) {
      await test.settle();
    }
    expect(steered).toBe(true);
    expect(test.fake().keptCalls("turn/start")).toHaveLength(2);
    await exportVersion(test, test.assetId, raised(0.2));
    turns.running?.complete();
    await test.untilIdle();
    const list = (await changes(test, test.assetId)).changes;
    expect(list[0]?.cause).toMatchObject({
      kind: "chat",
      chat: test.chatId,
      message: "arcue:user:taller",
      text: "Make it taller",
      round: 1,
    });
  });

  it("ends a turn on its model after the review of an earlier path took the model's place and key", async () => {
    const finishes: (() => void)[] = [];
    const test = await chatSetup((turn) => {
      finishes.push(() => turn.complete());
    });
    await test.send("Name the parts");
    await untilTurn(test);
    finishes.shift()?.();
    await test.untilIdle();
    await test.window.client.execute("asset.close", { assetId: test.assetId });
    await test.core.idle();
    await test.platform.remove(HERO);
    const striker = "/work/game/Assets/Art/Striker.fbx";
    await test.platform.writeFile(striker, fakeAsset(raised(0.5)));
    const assetId = await openAsset(test, striker);
    const chatId = newChatId();
    await test.send("Make it taller", { chatId, assetId, itemId: "arcue:user:taller" });
    for (let attempt = 0; attempt < 50 && finishes.length === 0; attempt++) await test.settle();
    const before = (await test.core.client.query("review.get", { assetId })).asset.key;
    await test.window.client.execute("review.relink", { assetId, from: HERO });
    await test.core.idle();
    expect((await test.core.client.query("review.get", { assetId })).asset.key).not.toBe(before);
    finishes.shift()?.();
    await test.untilIdle(chatId);
    test.clock.advance(TURN_GRACE_MS + 1);
    await test.platform.writeFile(striker, fakeAsset(raised(0.6)));
    await test.core.client.execute("asset.reload", { assetId });
    await test.core.idle();
    expect((await changes(test, assetId)).changes[0]?.cause).toEqual({ kind: "outside" });
  });

  it("names a change of only a texture the model reads after the message whose turn wrote it", async () => {
    const texture = "/work/game/Assets/Art/Hero.png";
    let finish: () => void = () => undefined;
    const test = await chatSetup(
      (turn) => {
        finish = () => turn.complete();
      },
      { [HERO]: fakeAsset({ ...heroSpec, textures: ["Hero.png"] }), [texture]: "dull" },
    );
    const { assetId } = test;
    await test.core.idle();
    const original = (await changes(test, assetId)).changes[0]?.to;
    test.clock.advance(1000);
    await test.send("Brighten it", { itemId: "arcue:user:brighten" });
    await untilTurn(test);
    await test.platform.writeFile(texture, "bright");
    const { version } = await test.core.client.execute("asset.reload", { assetId });
    await test.core.idle();
    finish();
    await test.untilIdle();
    const list = (await changes(test, assetId)).changes;
    expect(version).not.toBe(original);
    expect(list.map((change) => change.to)).toEqual([version, original]);
    expect(list[0]?.cause).toMatchObject({ kind: "chat", message: "arcue:user:brighten" });
  });

  it("keeps a change Arcue makes to the composition during a turn apart from the turn's change", async () => {
    let finish: () => void = () => undefined;
    const test = await chatSetup(
      (turn) => {
        finish = () => turn.complete();
      },
      { "/work/game/Assets/Art/Prop.fbx": fakeAsset({ meshes: [{ name: "Prop", grid: 2 }], clips: [] }) },
    );
    const { assetId } = test;
    await test.core.idle();
    await test.send("Make it taller", { itemId: "arcue:user:taller" });
    await untilTurn(test);
    await exportVersion(test, assetId, raised(0.1));
    await test.window.client.execute("composition.addFile", { assetId, file: "Prop.fbx", role: "set" });
    await test.core.idle();
    finish();
    await test.untilIdle();
    expect((await changes(test, assetId)).changes.map((change) => change.cause.kind)).toEqual([
      "arcue",
      "chat",
      "opened",
    ]);
  });
});
