import { CodexProvider } from "@arcue/agents";
import { FakeCodex, type TurnScript } from "@arcue/agents/testing";
import type { ChangeEntry, EventPayload } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import { ArcueCore } from "./core";
import { OBJECT_GRACE_MS, sha256Of } from "./objects";
import { HELD_VERSIONS } from "./open-asset";
import type { AgentHost } from "./platform";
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
  return (await test.platform.list(OBJECTS)).map((entry) => entry.name).sort();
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

interface ChatTest extends TestCore {
  assetId: string;
  fake(): FakeCodex;
}

async function chatSetup(onTurn: (turn: TurnScript) => void | Promise<void>): Promise<ChatTest> {
  const fakes: FakeCodex[] = [];
  const agents: AgentHost = {
    createProviders: ({ clock, log }) => [
      new CodexProvider({
        clock,
        log,
        clientVersion: "0.2.0",
        start: async () => {
          const fake = new FakeCodex();
          fake.signedIn = true;
          fake.onTurn = onTurn;
          fake.onEphemeralTurn = () => undefined;
          fakes.push(fake);
          return { channel: fake.channel };
        },
      }),
    ],
  };
  const test = await startTestCore(
    { ...heroFiles(), "/app-data/settings.json": JSON.stringify({ agents: { codex: { connected: true } } }) },
    { agents },
  );
  const assetId = await openAsset(test);
  return {
    ...test,
    assetId,
    fake: () => {
      const fake = fakes.at(-1);
      if (!fake) throw new Error("Codex has not started.");
      return fake;
    },
  };
}

async function idle(test: ChatTest): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt++) {
    for (let index = 0; index < 30; index++) await Promise.resolve();
    await test.core.idle();
    test.clock.advance(100);
    const state = await test.window.client.query("chat.get", { assetId: test.assetId });
    if (state.status === "idle" && !state.loading) return;
  }
  throw new Error("The chat did not go idle.");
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
  it("makes one change of a turn's writes, named after the message that started it", async () => {
    let finish: () => void = () => undefined;
    const test = await chatSetup((turn) => {
      finish = () => turn.complete();
    });
    const { assetId } = test;
    await test.core.client.execute("comment.create", looseComment(assetId));
    await test.core.idle();
    const original = (await changes(test, assetId)).changes[0]?.to;
    await test.window.client.execute("chat.send", { assetId, text: "Make it taller", itemId: "arcue:user:taller" });
    await untilTurn(test);
    await exportVersion(test, assetId, raised(0.1));
    const last = await exportVersion(test, assetId, raised(0.2));
    finish();
    await idle(test);
    const chat = JSON.parse(await test.platform.readText(`${HERO_REVIEW}/chat.json`)) as { id: string };
    const list = (await changes(test, assetId)).changes;
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({
      from: original,
      to: last,
      cause: {
        kind: "chat",
        chat: chat.id,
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
    await test.window.client.execute("chat.send", { assetId, text: "Try a pose", itemId: "arcue:user:pose" });
    await idle(test);
    await exportVersion(test, assetId, raised(0.1));
    const list = (await changes(test, assetId)).changes;
    expect(list.map((change) => change.cause.kind)).toEqual(["chat", "opened"]);
    const events = recorded(test, assetId);
    await exportVersion(test, assetId, heroSpec);
    expect(events).toEqual([null]);
    expect((await changes(test, assetId)).changes.map((change) => change.cause.kind)).toEqual(["opened"]);
  });
});
