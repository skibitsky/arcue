import type { AssetSummary, EventName, ReviewFile } from "@arcue/protocol";
import { createMemoryChannel, createPeer, createRemoteClient } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import { versionIdOf } from "./hash";
import type { TestCore } from "./test-support";
import {
  FakeWindow,
  fakeAsset,
  flush,
  HERO,
  HERO_REVIEW,
  heroFiles,
  heroSpec,
  looseComment,
  openAsset,
  pinComment,
  readJson,
  startTestCore,
} from "./test-support";

function record(test: TestCore, ...names: EventName[]): { name: EventName; payload: unknown }[] {
  const events: { name: EventName; payload: unknown }[] = [];
  for (const name of names) test.core.client.subscribe(name, (payload) => events.push({ name, payload }));
  return events;
}

function statuses(events: { name: EventName; payload: unknown }[]): string[] {
  return events
    .filter((event) => event.name === "asset.updated")
    .map((event) => (event.payload as { asset: AssetSummary }).asset.status);
}

function bridge(test: TestCore) {
  const [coreSide, bridgeSide] = createMemoryChannel();
  test.core.connect(coreSide, { connection: "cli-1", caller: "bridge" });
  return createRemoteClient(createPeer(bridgeSide));
}

describe("asset.open", () => {
  it("shows the asset in the caller's window, announces it, then loads it in the background", async () => {
    const test = await startTestCore(heroFiles());
    const events = record(test, "asset.opened", "asset.updated", "review.changed");
    const { assetId } = await test.window.client.execute("asset.open", {
      path: HERO,
      clip: "Armature|Charge",
      frame: 34,
    });
    expect(test.window.requests).toEqual([
      { kind: "command", name: "view.showAsset", input: { assetId, path: HERO, clip: "Armature|Charge", frame: 34 } },
    ]);
    expect(events[0]).toMatchObject({ name: "asset.opened", payload: { asset: { assetId, status: "loading" } } });
    await test.core.idle();

    const version = versionIdOf(new TextEncoder().encode(fakeAsset(heroSpec)));
    expect(version).toMatch(/^[0-9a-f]{16}$/);
    expect(statuses(events)).toEqual(["loading", "ready"]);
    await expect(test.core.client.query("asset.list", {})).resolves.toEqual({
      assets: [{ assetId, path: HERO, name: "Hero.fbx", status: "ready", version, error: null }],
    });
    const scene = await test.core.client.query("scene.get", { assetId });
    expect(scene.version).toBe(version);
    expect(scene.scene.meshes).toHaveLength(1);

    const review = (await readJson(test.platform, `${HERO_REVIEW}/review.json`)) as ReviewFile;
    expect(review).toMatchObject({
      schemaVersion: 1,
      asset: { path: "Assets/Art/Hero.fbx" },
      versions: [
        {
          id: version,
          fileModifiedAt: "2026-10-08T14:02:00.000Z",
          loadedAt: "2026-10-08T14:02:00.000Z",
          exporter: "Blender 5.2",
          meshes: [{ mesh: "Hero/Body", topology: scene.scene.meshes[0]?.topology }],
        },
      ],
    });
    await expect(test.core.client.query("review.get", { assetId })).resolves.toEqual(review);
  });

  it("returns the open asset's id and focuses its tab in the window that shows it", async () => {
    const test = await startTestCore(heroFiles());
    const second = new FakeWindow(test.core, "window-2");
    const assetId = await openAsset(test);
    await expect(
      second.client.execute("asset.open", { path: "/work/game/Assets/Art/../Art/Hero.fbx" }),
    ).resolves.toEqual({ assetId });
    expect(test.window.requestNames).toEqual(["view.showAsset", "view.showAsset"]);
    expect(second.requests).toEqual([]);
  });

  it("opens assets from the command line in the window focused last", async () => {
    const test = await startTestCore(heroFiles());
    const second = new FakeWindow(test.core, "window-2");
    const cli = bridge(test);
    await second.client.execute("view.reportFocus", {});
    await cli.execute("asset.open", { path: HERO });
    expect(second.requestNames).toEqual(["view.showAsset"]);
    expect(test.window.requests).toEqual([]);
  });

  it("rejects when no window is open, the file is missing, or the path is not absolute", async () => {
    const test = await startTestCore(heroFiles());
    await expect(test.core.client.execute("asset.open", { path: "/work/game/Missing.fbx" })).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(test.core.client.execute("asset.open", { path: "Assets/Art/Hero.fbx" })).rejects.toMatchObject({
      code: "invalid-input",
    });
    await expect(test.core.client.execute("asset.open", { path: "/work/game/Assets" })).rejects.toMatchObject({
      code: "invalid-input",
    });
    test.window.close();
    await flush();
    await expect(test.core.client.execute("asset.open", { path: HERO })).rejects.toMatchObject({
      code: "unavailable",
    });
    await expect(test.core.client.query("asset.list", {})).resolves.toEqual({ assets: [] });
  });

  it("refuses a review.json that does not match the schema instead of overwriting it", async () => {
    const files = { ...heroFiles(), [`${HERO_REVIEW}/review.json`]: JSON.stringify({ schemaVersion: 1 }) };
    const test = await startTestCore(files);
    await expect(test.window.client.execute("asset.open", { path: HERO })).rejects.toMatchObject({ code: "conflict" });
    await expect(test.platform.readText(`${HERO_REVIEW}/review.json`)).resolves.toBe('{"schemaVersion":1}');
  });

  it("keeps reviews of assets outside a repository in the app data folder", async () => {
    const test = await startTestCore({ "/loose/Rock.fbx": fakeAsset(heroSpec) });
    const assetId = await openAsset(test, "/loose/Rock.fbx");
    const { commentId } = await test.core.client.execute("comment.create", pinComment(assetId));
    await expect(readJson(test.platform, "/app-data/reviews/loose/Rock.fbx/review.json")).resolves.toMatchObject({
      asset: { path: "/loose/Rock.fbx" },
      queue: [commentId],
    });
  });

  it("lets the importer read images anywhere in the repository and nothing else", async () => {
    const spec = {
      ...heroSpec,
      textures: ["../Textures/Hero.png", "../Textures/Hero.mat", "../../../../../etc/x.png"],
    };
    const test = await startTestCore({
      ...heroFiles(spec),
      "/work/game/Assets/Textures/Hero.png": "albedo",
      "/work/game/Assets/Textures/Hero.mat": "material",
      "/etc/x.png": "outside",
    });
    const assetId = await openAsset(test);
    const { scene } = await test.core.client.query("scene.get", { assetId });
    expect(scene.textures.map((texture) => texture.name)).toEqual(["../Textures/Hero.png"]);
  });
});

describe("loading versions", () => {
  it("keeps the last scene and reports a dependency read failure during reload", async () => {
    const texture = "/work/game/Assets/Art/base.png";
    const test = await startTestCore({
      ...heroFiles({ ...heroSpec, textures: ["base.png"] }),
      [texture]: Uint8Array.of(1),
    });
    const assetId = await openAsset(test);
    const before = await test.core.client.query("scene.get", { assetId });
    test.platform.beforeRead = (path) => {
      if (path === texture) throw new Error("Image read denied.");
    };
    await expect(test.core.client.execute("asset.reload", { assetId })).rejects.toThrow("Image read denied.");
    await expect(test.core.client.query("asset.list", {})).resolves.toMatchObject({
      assets: [{ status: "failed", version: before.version, error: "Image read denied." }],
    });
    expect((await test.core.client.query("scene.get", { assetId })).scene.textures[0]?.bytes).toEqual(Uint8Array.of(1));
    test.platform.beforeRead = null;
    await test.core.client.execute("asset.reload", { assetId });
    expect((await test.core.client.query("asset.list", {})).assets[0]?.status).toBe("ready");
  });

  it("watches images discovered by stored filename, including initially missing search paths", async () => {
    const texture = "/work/game/Assets/Textures/base.png";
    const test = await startTestCore(heroFiles({ ...heroSpec, foundTextures: ["/artist/export/base.png"] }));
    const assetId = await openAsset(test);
    for (const value of [1, 2, null]) {
      if (value === null) await test.platform.remove(texture);
      else await test.platform.writeFile(texture, Uint8Array.of(value));
      await flush();
      await test.core.idle();
      test.clock.advance(300);
      await test.core.idle();
      const current = await test.core.client.query("scene.get", { assetId });
      expect(current.scene.textures.map((image) => image.bytes)).toEqual(value === null ? [] : [Uint8Array.of(value)]);
    }
  });

  it("watches missing external images and reflects creation, replacement and removal", async () => {
    const texture = "/work/game/Assets/Art/base.png";
    const test = await startTestCore(heroFiles({ ...heroSpec, textures: ["base.png"] }));
    const assetId = await openAsset(test);
    let previous = (await test.core.client.query("scene.get", { assetId })).version;
    for (const value of [1, 2, null]) {
      if (value === null) await test.platform.remove(texture);
      else await test.platform.writeFile(texture, Uint8Array.of(value));
      await flush();
      await test.core.idle();
      test.clock.advance(300);
      await test.core.idle();
      const current = await test.core.client.query("scene.get", { assetId });
      expect(current.scene.textures.map((image) => image.bytes)).toEqual(value === null ? [] : [Uint8Array.of(value)]);
      expect(current.version).not.toBe(previous);
      previous = current.version;
    }
  });

  it("reloads an external image without changing its model and publishes a new scene version", async () => {
    const texture = "/work/game/Assets/Art/base.png";
    const test = await startTestCore({
      ...heroFiles({ ...heroSpec, textures: ["base.png"] }),
      [texture]: Uint8Array.of(1),
    });
    const assetId = await openAsset(test);
    const before = await test.core.client.query("scene.get", { assetId });
    await test.platform.writeFile(texture, Uint8Array.of(2));
    await test.core.client.execute("asset.reload", { assetId });
    const after = await test.core.client.query("scene.get", { assetId });
    expect(after.scene.textures[0]?.bytes).toEqual(Uint8Array.of(2));
    expect(after.version).not.toBe(before.version);
    expect((await test.core.client.query("asset.list", {})).assets[0]?.version).toBe(after.version);
    expect((await test.core.client.query("review.get", { assetId })).versions).toHaveLength(2);
    await expect(test.core.client.execute("asset.reload", { assetId })).resolves.toEqual({ version: after.version });
  });

  it("reloads distinct exports whose content hashes share their first seven digits", async () => {
    const first = { ...heroSpec, meshes: [{ name: "Body", grid: 3, size: 3.287 }] };
    const second = { ...heroSpec, meshes: [{ name: "Body", grid: 3, size: 6.4265 }] };
    const test = await startTestCore(heroFiles(first));
    const assetId = await openAsset(test);
    const before = await test.core.client.query("scene.get", { assetId });
    await test.core.client.execute("comment.create", pinComment(assetId, "Keep this point.", before.version));
    await test.platform.writeFile(HERO, fakeAsset(second));
    await test.core.client.execute("asset.reload", { assetId });
    const after = await test.core.client.query("scene.get", { assetId });
    expect(after.scene.meshes[0]?.restPositions[6]).toBeCloseTo(6.4265);
    expect(after.version).not.toBe(before.version);
    const review = await test.core.client.query("review.get", { assetId });
    expect(review.versions).toHaveLength(2);
    expect(review.comments[0]).toMatchObject({ anchorState: "exact", anchorVersion: after.version });
  });

  it("reports a failed first parse and has no scene", async () => {
    const test = await startTestCore(heroFiles({ ...heroSpec, fail: "Not an FBX file." }));
    const assetId = await openAsset(test);
    await expect(test.core.client.query("asset.list", {})).resolves.toMatchObject({
      assets: [{ status: "failed", version: null, error: "Not an FBX file." }],
    });
    await expect(test.core.client.query("scene.get", { assetId })).rejects.toMatchObject({ code: "unavailable" });
    await expect(test.platform.exists(`${HERO_REVIEW}/review.json`)).resolves.toBe(false);
  });

  it("keeps the previous version when a reload fails to parse, and recovers on the next good file", async () => {
    const test = await startTestCore(heroFiles());
    const assetId = await openAsset(test);
    const { version } = await test.core.client.query("scene.get", { assetId });
    await test.platform.writeFile(HERO, fakeAsset({ ...heroSpec, fail: "Unexpected end of file." }));
    await expect(test.core.client.execute("asset.reload", { assetId })).rejects.toMatchObject({
      message: "Unexpected end of file.",
    });
    await expect(test.core.client.query("asset.list", {})).resolves.toMatchObject({
      assets: [{ status: "failed", version, error: "Unexpected end of file." }],
    });
    await expect(test.core.client.query("scene.get", { assetId })).resolves.toMatchObject({ version });

    const fixed = { ...heroSpec, meshes: [{ name: "Body", grid: 4 }] };
    await test.platform.writeFile(HERO, fakeAsset(fixed));
    const reloaded = await test.core.client.execute("asset.reload", { assetId });
    expect(reloaded.version).not.toBe(version);
    await expect(test.core.client.query("asset.list", {})).resolves.toMatchObject({
      assets: [{ status: "ready", version: reloaded.version, error: null }],
    });
    const review = await test.core.client.query("review.get", { assetId });
    expect(review.versions.map((entry) => entry.id)).toEqual([version, reloaded.version]);
  });

  it("does not parse the file again when its bytes have not changed", async () => {
    const test = await startTestCore(heroFiles());
    const assetId = await openAsset(test);
    const events = record(test, "asset.updated");
    const { version } = await test.core.client.query("scene.get", { assetId });
    await expect(test.core.client.execute("asset.reload", { assetId })).resolves.toEqual({ version });
    expect(events).toEqual([]);
  });

  it("reloads a watched file once its size and modification time hold across two checks", async () => {
    const test = await startTestCore(heroFiles());
    const assetId = await openAsset(test);
    const events = record(test, "asset.updated");
    const { version } = await test.core.client.query("scene.get", { assetId });

    await test.platform.writeFile(HERO, fakeAsset({ ...heroSpec, meshes: [{ name: "Body", grid: 5 }] }).slice(0, 20));
    await flush();
    await test.core.idle();
    test.clock.advance(200);
    await test.platform.writeFile(HERO, fakeAsset({ ...heroSpec, meshes: [{ name: "Body", grid: 5 }] }));
    await flush();
    await test.core.idle();
    test.clock.advance(299);
    await test.core.idle();
    expect(events).toEqual([]);

    test.clock.advance(1);
    await flush();
    await test.core.idle();
    expect(statuses(events)).toEqual(["loading", "ready"]);
    const reloaded = await test.core.client.query("scene.get", { assetId });
    expect(reloaded.version).not.toBe(version);
    expect(reloaded.scene.meshes[0]?.sourceVertexCount).toBe(25);
  });

  it("reloads a file an export replaced by removing it first, and never takes the removal for a rename", async () => {
    const test = await startTestCore(heroFiles({ ...heroSpec, fps: 30 }));
    await test.platform.writeFile("/work/game/Assets/Art/Copy.fbx", fakeAsset({ ...heroSpec, fps: 30 }));
    const assetId = await openAsset(test);
    const events = record(test, "asset.updated", "review.relinked");
    await test.platform.remove(HERO);
    await flush();
    await test.core.idle();
    test.clock.advance(200);
    await test.platform.writeFile(HERO, fakeAsset({ ...heroSpec, meshes: [{ name: "Body", grid: 4 }] }));
    for (let check = 0; check < 3; check++) {
      await flush();
      await test.core.idle();
      test.clock.advance(300);
    }
    await flush();
    await test.core.idle();
    expect(test.clock.pendingTimers).toBe(0);
    expect(events.map((event) => event.name)).toEqual(["asset.updated", "asset.updated"]);
    expect(statuses(events)).toEqual(["loading", "ready"]);
    await expect(test.core.client.query("scene.get", { assetId })).resolves.toMatchObject({
      scene: { meshes: [{ sourceVertexCount: 16 }] },
    });
  });

  it("waits for a removed file to come back after a long gap, as a slow export does", async () => {
    const test = await startTestCore(heroFiles());
    const assetId = await openAsset(test);
    await test.platform.writeFile("/work/game/Assets/Art/Striker.fbx", fakeAsset(heroSpec));
    const events = record(test, "asset.updated", "review.relinked");
    await test.platform.remove(HERO);
    for (let check = 0; check < 5; check++) {
      await flush();
      await test.core.idle();
      test.clock.advance(300);
    }
    expect(events).toEqual([]);

    await test.platform.writeFile(HERO, fakeAsset({ ...heroSpec, meshes: [{ name: "Body", grid: 4 }] }));
    for (let check = 0; check < 3; check++) {
      await flush();
      await test.core.idle();
      test.clock.advance(300);
    }
    await flush();
    await test.core.idle();
    expect(test.clock.pendingTimers).toBe(0);
    expect(statuses(events)).toEqual(["loading", "ready"]);
    expect(events.map((event) => event.name)).not.toContain("review.relinked");
    await expect(test.core.client.query("scene.get", { assetId })).resolves.toMatchObject({
      scene: { meshes: [{ sourceVertexCount: 16 }] },
    });
  });
});

describe("asset.close", () => {
  it("forgets the asset, stops watching it and keeps its review on disk", async () => {
    const test = await startTestCore(heroFiles());
    const assetId = await openAsset(test);
    const { commentId } = await test.core.client.execute("comment.create", pinComment(assetId));
    const events = record(test, "asset.closed", "asset.updated");
    await test.core.client.execute("asset.close", { assetId });
    expect(events).toEqual([{ name: "asset.closed", payload: { assetId } }]);
    await expect(test.core.client.query("asset.list", {})).resolves.toEqual({ assets: [] });
    await expect(test.core.client.query("review.get", { assetId })).rejects.toMatchObject({ code: "not-found" });

    await test.platform.writeFile(HERO, fakeAsset({ ...heroSpec, meshes: [{ name: "Body", grid: 4 }] }));
    await flush();
    test.clock.advance(1000);
    await test.core.idle();
    expect(events).toHaveLength(1);
    expect(test.clock.pendingTimers).toBe(0);

    const reopened = await openAsset(test);
    expect(reopened).not.toBe(assetId);
    await expect(test.core.client.query("review.get", { assetId: reopened })).resolves.toMatchObject({
      queue: [commentId],
    });
  });

  /** Opens the hero while its window answers "view.showAsset" only once `answer` settles. */
  async function placing(test: TestCore, answer: Promise<unknown>) {
    test.window.respond = (request) => (request.name === "view.showAsset" ? answer : undefined);
    const opening = test.window.client.execute("asset.open", { path: HERO }).catch((error: unknown) => error);
    while (test.window.requests.length === 0) await flush();
    const { assetId } = (test.window.requests[0]?.input ?? {}) as { assetId?: string };
    if (assetId === undefined) throw new Error("The window was not asked to show the asset.");
    return { opening, assetId };
  }

  it("closes an asset its open is still placing only after announcing it, and that open fails", async () => {
    const test = await startTestCore(heroFiles());
    const events = record(test, "asset.opened", "asset.closed");
    const shown = Promise.withResolvers<undefined>();
    const { opening, assetId } = await placing(test, shown.promise);
    const closing = test.window.client.execute("asset.close", { assetId });
    await flush();
    expect(events).toEqual([]);

    shown.resolve(undefined);
    await closing;
    await expect(opening).resolves.toMatchObject({ code: "conflict", message: "Hero.fbx was closed as it opened." });
    expect(events.map((event) => event.name)).toEqual(["asset.opened", "asset.closed"]);
    await test.core.idle();
    await expect(test.core.client.query("asset.list", {})).resolves.toEqual({ assets: [] });
    expect(test.clock.pendingTimers).toBe(0);
    await expect(test.platform.exists(`${HERO_REVIEW}/review.json`)).resolves.toBe(false);
  });

  it("closes an asset whose open then fails to place it without announcing either", async () => {
    const test = await startTestCore(heroFiles());
    const events = record(test, "asset.opened", "asset.closed");
    const { opening, assetId } = await placing(test, new Promise(() => undefined));
    const closing = test.window.client.execute("asset.close", { assetId });
    await flush();
    test.clock.advance(10_000);

    await expect(opening).resolves.toMatchObject({ code: "unavailable" });
    await closing;
    expect(events).toEqual([]);
    await expect(test.core.client.query("asset.list", {})).resolves.toEqual({ assets: [] });
  });

  it("starts no work for an asset while it closes, and refuses to reload it", async () => {
    const test = await startTestCore(heroFiles());
    const assetId = await openAsset(test);
    const saving = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    test.platform.beforeWrite = async (path, _op, actor) => {
      if (actor === null || path !== `${HERO_REVIEW}/review.json`) return;
      saving.resolve();
      await released.promise;
    };
    const created = test.core.client.execute("comment.create", looseComment(assetId));
    await saving.promise;
    const closing = test.core.client.execute("asset.close", { assetId });
    await flush();

    await expect(test.core.client.execute("asset.reload", { assetId })).rejects.toMatchObject({
      code: "conflict",
      message: "Hero.fbx is closing.",
    });
    const parsed = test.platform.parsed.length;
    await test.platform.writeFile(HERO, fakeAsset({ ...heroSpec, meshes: [{ name: "Body", grid: 4 }] }));
    await flush();
    expect(test.clock.pendingTimers).toBe(0);

    released.resolve();
    await created;
    await closing;
    await test.core.idle();
    expect(test.platform.parsed).toHaveLength(parsed);
    await expect(test.core.client.query("asset.list", {})).resolves.toEqual({ assets: [] });
  });
});
