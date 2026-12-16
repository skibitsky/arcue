import type { AgentStatus, ChatChange, QueryInput, QueryName, QueryOutput } from "@arcue/protocol";
import { ArcueError, commands, DEFAULT_GHOSTS, MAX_CHAT_DRAFTS, windowTabsSchema } from "@arcue/protocol";
import { describe, expect, it, vi } from "vitest";
import type { FakeChatSeed } from "../../dev/fake-core";
import { FakeCoreClient } from "../../dev/fake-core";
import { STONE_RESONATOR_PATH } from "../../dev/sample-data";
import {
  flush,
  holdCommand,
  ManualTimers,
  NOW,
  openStone,
  POINT,
  setup,
  TestViewport,
  withPoseClips,
} from "../test-helpers";
import { NEW_COMMENT_OVERLAY, RoundNotPosted } from "./asset-session";
import { type OpenModel, pendingModelLine } from "./chat";
import { UNDO_MS } from "./chat-list";
import { currentMessage } from "./history";
import { createWorkspaceStore, VIEW_COMMANDS, type WorkspaceStore } from "./workspace-store";

const IDLE: Omit<Extract<ChatChange, { type: "state" }>, "type"> = {
  status: "idle",
  startedAt: null,
  queue: [],
  paused: false,
  loading: false,
  retrying: null,
};

describe("opening assets", () => {
  it("adds a tab, loads the review and scene, and shows the requested clip and frame", async () => {
    const { store, session, viewport } = await openStone();
    expect(store.state.get().tabs).toEqual([{ kind: "asset", id: session.assetId }]);
    expect(session.state.get().summary.name).toBe("StoneResonator.fbx");
    expect(session.state.get().review?.queue).toEqual(["c7", "c8", "c9"]);
    expect(viewport.scene?.clips).toHaveLength(14);
    expect(viewport.clip).toBe("Armature|Charge");
    expect(viewport.seconds).toBeCloseTo(34 / 60);
    expect(session.currentFrame()).toBe(34);
    expect(session.state.get().viewportReady).toBe(true);
  });

  it("focuses the existing tab when an open asset is opened again, and replaces an empty tab", async () => {
    const { client, store } = setup();
    store.openNewTab();
    const { assetId } = await client.execute("asset.open", { path: STONE_RESONATOR_PATH });
    await client.execute("asset.open", { path: STONE_RESONATOR_PATH });
    expect(store.state.get().tabs).toEqual([{ kind: "asset", id: assetId }]);
    expect(store.state.get().active).toBe(assetId);
  });

  it("closes a tab through the core", async () => {
    const { store, session, client } = await openStone();
    await store.closeTab(session.assetId);
    await flush();
    expect(store.state.get().tabs).toEqual([]);
    expect(client.calls.some((call) => call.name === "asset.close")).toBe(true);
  });
});

describe("view commands", () => {
  it("handles every command that runs in the view", () => {
    const viewCommands = Object.entries(commands)
      .filter(([, definition]) => definition.runsIn === "view")
      .map(([name]) => name);
    expect([...VIEW_COMMANDS].sort()).toEqual(viewCommands.sort());
  });

  it("routes view commands from the core to the session", async () => {
    const { client, session, viewport } = await openStone();
    await client.execute("view.setFrame", { assetId: session.assetId, frame: 12 });
    expect(session.currentFrame()).toBe(12);
    await client.execute("view.setRange", { assetId: session.assetId, range: { start: 5, end: 20 } });
    expect(viewport.range).toEqual({ start: 5 / 60, end: 20 / 60 });
    await client.execute("view.setClip", { assetId: session.assetId, clip: null });
    expect(session.state.get().clip).toBeNull();
    const shot = await client.execute("view.screenshot", { assetId: session.assetId, drawComments: true });
    expect(shot.png).toBeInstanceOf(Uint8Array);
    expect(viewport.screenshots.at(-1)?.overlays?.every((overlay) => overlay.number === null)).toBe(true);
  });

  it("shows ghosts and draws them in screenshots, naming their frames", async () => {
    const { client, session, viewport } = await openStone();
    const { assetId } = session;
    await client.execute("view.setGhosts", { assetId, shown: true, before: 3 });
    expect(viewport.ghosts).toEqual({ ...DEFAULT_GHOSTS, shown: true, before: 3 });
    expect(session.viewState()?.ghosts).toEqual(viewport.ghosts);
    await client.execute("view.setGhosts", { assetId, mode: "across" });
    expect(viewport.ghosts).toMatchObject({ shown: true, mode: "across", before: 3 });

    viewport.stillGhosts = { before: [28, 31], after: [] };
    const shot = await client.execute("view.screenshot", { assetId, ghosts: { mode: "around" } });
    expect(shot.ghosts).toEqual({ before: [28, 31], after: [] });
    expect(viewport.screenshots.at(-1)?.ghosts).toEqual({ mode: "around" });
    viewport.stillGhosts = { before: [], after: [] };
    const plain = await client.execute("view.screenshot", { assetId, ghosts: null });
    expect(plain.ghosts).toBeUndefined();
    expect(viewport.screenshots.at(-1)?.ghosts).toBeNull();
  });

  it("refuses a screenshot until the 3D view shows the asset's scene", async () => {
    const { client, store } = setup();
    const { assetId } = await client.execute("asset.open", { path: STONE_RESONATOR_PATH });
    const session = store.session(assetId);
    if (!session) throw new Error("The asset has no session.");
    const shown = Promise.withResolvers<void>();
    const viewport = new TestViewport();
    const setScene = viewport.setScene.bind(viewport);
    viewport.setScene = async (scene) => {
      await shown.promise;
      await setScene(scene);
    };
    session.attachViewport(viewport);
    await flush();

    await expect(client.execute("view.screenshot", { assetId })).rejects.toMatchObject({
      code: "unavailable",
      message: `The 3D view of asset ${assetId} is not ready.`,
    });
    shown.resolve();
    await flush();
    await expect(client.execute("view.screenshot", { assetId })).resolves.toMatchObject({
      png: expect.any(Uint8Array),
    });
  });

  it("releases a tab without closing the asset or reporting, and returns its view", async () => {
    const { client, store, session } = await openStone();
    session.setFrame(12);
    const before = client.calls.length;
    const released = await store.handleRequest({
      kind: "command",
      name: "view.releaseAsset",
      input: { assetId: session.assetId },
    });
    expect(released).toMatchObject({ clip: "Armature|Charge", frame: 12 });
    expect(store.state.get().tabs).toEqual([]);
    expect(store.session(session.assetId)).toBeNull();
    expect(client.calls.slice(before)).toEqual([]);
  });

  it("answers a view command that finishes at once with its result, not a promise, so it leaves before the render", async () => {
    const { store, session } = await openStone();
    session.setFrame(12);

    const released = store.handleRequest({
      kind: "command",
      name: "view.releaseAsset",
      input: { assetId: session.assetId },
    });

    expect(released).toMatchObject({ clip: "Armature|Charge", frame: 12 });
    expect(store.handleRequest({ kind: "command", name: "view.showAsset", input: { assetId: session.assetId } })).toBe(
      undefined,
    );
  });

  it("refuses to release a tab whose comment box has unsaved text, and shakes the box", async () => {
    const { store, session, viewport } = await openStone();
    viewport.emit("pinPlaced", { anchor: POINT });
    session.setBoxText("Half written");

    await expect(
      store.handleRequest({ kind: "command", name: "view.releaseAsset", input: { assetId: session.assetId } }),
    ).rejects.toMatchObject({
      code: "conflict",
      message: "StoneResonator.fbx has unsaved comment text where it is open, so it stays there.",
    });

    expect(store.session(session.assetId)).toBe(session);
    expect(session.state.get().box).toMatchObject({ text: "Half written", nudge: 1 });
    expect(store.state.get().tabs).toEqual([{ kind: "asset", id: session.assetId }]);
  });

  it("does not play a clip of one or two frames", async () => {
    const { client, session, viewport } = await openStone({ scene: withPoseClips });
    session.setClip("Armature|Pose", 1);
    session.togglePlaying();
    await client.execute("view.setPlaying", { assetId: session.assetId, playing: true });
    expect(session.time.get().playing).toBe(false);
    expect(viewport.playing).toBe(false);
    expect(session.currentFrame()).toBe(1);
    session.step(1);
    expect(session.currentFrame()).toBe(0);
    session.setClip("Armature|Still");
    session.setPlaying(true);
    expect(viewport.playing).toBe(false);
    session.setClip("Armature|Charge");
    session.setPlaying(true);
    expect(viewport.playing).toBe(true);
  });

  it("does not play a range of one or two frames, and pauses when the range shrinks to one", async () => {
    const { client, session, viewport } = await openStone();
    session.setRange({ start: 10, end: 11 });
    session.setPlaying(true);
    expect(viewport.playing).toBe(false);
    session.setRange({ start: 10, end: 12 });
    session.setPlaying(true);
    expect(viewport.playing).toBe(true);
    await client.execute("view.setRange", { assetId: session.assetId, range: { start: 20, end: 21 } });
    expect(session.time.get().playing).toBe(false);
    expect(viewport.playing).toBe(false);
  });

  it("pauses when a new export turns the playing clip into a pose", async () => {
    const { client, session, viewport } = await openStone();
    session.setPlaying(true);
    expect(viewport.playing).toBe(true);
    const scene = session.state.get().scene;
    if (!scene) throw new Error("No scene.");
    const clips = scene.clips.map((clip) =>
      clip.name === "Armature|Charge" ? { ...clip, duration: 1 / clip.fps, frameCount: 2 } : clip,
    );
    await client.simulateExport(session.assetId, { scene: { ...scene, clips } });
    await flush();
    expect(session.clipInfo()?.frameCount).toBe(2);
    expect(session.time.get().playing).toBe(false);
    expect(viewport.playing).toBe(false);
  });

  it("does not play a selected comment's range of one or two frames", async () => {
    const { session, viewport } = await openStone();
    session.setRange({ start: 10, end: 11 });
    viewport.emit("pinPlaced", { anchor: POINT });
    session.setBoxText("The foot snaps here.");
    expect(await session.submitBox()).toBe(true);
    const made = session.state
      .get()
      .review?.comments.find((comment) => currentMessage(comment) === "The foot snaps here.");
    expect(session.selectComment(made?.id ?? null)).toBe("selected");
    expect(session.state.get().range).toBeNull();
    expect(session.canPlay()).toBe(false);
    session.setPlaying(true);
    expect(viewport.playing).toBe(false);
    session.deselect();
    expect(session.canPlay()).toBe(true);
  });

  it("refuses commands that do not run in a window, and unknown clips", async () => {
    const { store, session } = await openStone();
    await expect(store.handleRequest({ kind: "command", name: "comment.delete", input: {} })).rejects.toMatchObject({
      code: "unknown-command",
    });
    await expect(
      store.handleRequest({ kind: "command", name: "view.setClip", input: { assetId: session.assetId, clip: "Nope" } }),
    ).rejects.toBeInstanceOf(ArcueError);
  });
});

describe("comments", () => {
  it("never labels an old pin or stroke with the new model version while its scene is loading", async () => {
    const { client, session, viewport } = await openStone();
    const shown = Promise.withResolvers<void>();
    const original = viewport.setScene.bind(viewport);
    viewport.setScene = async (scene) => {
      await shown.promise;
      await original(scene);
    };
    const version = session.state.get().version;
    await client.simulateExport(session.assetId);
    await flush();
    expect(session.state.get().version).not.toBe(version);
    expect(session.showsCurrentScene()).toBe(false);
    viewport.emit("pinPlaced", { anchor: POINT });
    expect(session.state.get().box).toBeNull();
    viewport.emit("regionPainted", {
      overlayId: null,
      anchor: { kind: "region", mesh: POINT.mesh, vertices: [[1, 3]], triangles: [[0, 0]] },
    });
    expect(session.state.get().box).toBeNull();
    shown.resolve();
    await flush();
    viewport.emit("pinPlaced", { anchor: POINT });
    expect(session.state.get().box).toMatchObject({ anchorVersion: session.state.get().version, target: POINT });
  });

  it("opens a box on a pin, then creates the comment with context, screenshot and version", async () => {
    const { client, session, viewport } = await openStone();
    viewport.emit("pinPlaced", { anchor: POINT });
    const box = session.state.get().box;
    expect(box).toMatchObject({ mode: "new", time: { kind: "frame", frame: 34 }, targetBone: "Head" });
    expect(viewport.overlays.find((overlay) => overlay.id === NEW_COMMENT_OVERLAY)).toMatchObject({
      number: 4,
      selected: true,
      pending: true,
    });
    session.setBoxText("This spike is too short.");
    expect(await session.submitBox()).toBe(true);
    await flush();
    const create = client.calls.find((call) => call.name === "comment.create");
    expect(create?.input).toMatchObject({ text: "This spike is too short.", target: POINT, version: "3f9a2c1" });
    const added = session.state.get().review?.queue.at(-1);
    expect(session.state.get().review?.queue).toEqual(["c7", "c8", "c9", added]);
    expect(added).not.toMatch(/^c[789]$/);
    expect(session.state.get().box).toBeNull();
    expect(session.state.get().added).toBe(added);
    expect(viewport.screenshots.at(-1)?.overlays?.[0]?.number).toBeNull();
  });

  it("sends the frames of the ghosts in a comment's screenshot, and none when it shows none", async () => {
    const { client, session, viewport } = await openStone();
    const comment = async (text: string) => {
      viewport.emit("pinPlaced", { anchor: POINT });
      session.setBoxText(text);
      await session.submitBox();
      await flush();
      return client.calls.filter((call) => call.name === "comment.create").at(-1)?.input;
    };
    viewport.stillGhosts = { before: [28, 31], after: [37] };
    expect(await comment("Arm swings too far.")).toMatchObject({ ghosts: { before: [28, 31], after: [37] } });
    expect(viewport.screenshots.at(-1)).not.toHaveProperty("ghosts");
    viewport.stillGhosts = { before: [], after: [] };
    expect(await comment("Spike too short.")).not.toHaveProperty("ghosts");
  });

  it("refuses to drop unsaved text: a new click shakes the box instead", async () => {
    const { session, viewport } = await openStone();
    viewport.emit("pinPlaced", { anchor: POINT });
    session.setBoxText("Half written");
    viewport.emit("pinPlaced", { anchor: { ...POINT, vertices: [1, 2, 3] } });
    expect(session.state.get().box).toMatchObject({ text: "Half written", nudge: 1, target: POINT });
    viewport.emit("emptyClicked", {});
    expect(session.state.get().box?.nudge).toBe(2);
  });

  it("keeps the box open and asks for a new pick when the model reloaded under it", async () => {
    const { client, session, store, viewport } = await openStone();
    viewport.emit("pinPlaced", { anchor: POINT });
    session.setBoxText("Fix this edge.");
    await client.simulateExport(session.assetId);
    await flush();
    expect(await session.submitBox()).toBe(false);
    expect(session.state.get().box).toMatchObject({ text: "Fix this edge.", needsRepick: true });
    expect(store.state.get().toast).toMatchObject({ kind: "alert" });
    const repicked = { ...POINT, vertices: [20, 21, 22] as [number, number, number] };
    viewport.emit("pinPlaced", { anchor: repicked });
    expect(session.state.get().box).toMatchObject({ target: repicked, needsRepick: false, nudge: 0 });
    expect(await session.submitBox()).toBe(true);
  });

  it("adds a comment without a surface target from the panel field", async () => {
    const { client, session } = await openStone();
    session.setRange({ start: 10, end: 20 });
    expect(await session.addTextComment("  The whole move is too slow. ")).toBe(true);
    await flush();
    const input = client.calls.find((call) => call.name === "comment.create")?.input;
    expect(input).toMatchObject({
      text: "The whole move is too slow.",
      target: null,
      screenshot: null,
      time: { kind: "range", clip: "Armature|Charge", start: 10, end: 20 },
    });
    expect(session.state.get().range).toBeNull();
  });

  it("clears the timeline's range once a comment is made on it", async () => {
    const { session, viewport } = await openStone();
    session.setRange({ start: 10, end: 20 });
    viewport.emit("pinPlaced", { anchor: POINT });
    expect(session.state.get().box?.time).toEqual({ kind: "range", clip: "Armature|Charge", start: 10, end: 20 });
    session.setBoxText("The arm swings too wide here.");
    expect(await session.submitBox()).toBe(true);
    expect(session.state.get().range).toBeNull();
    expect(viewport.range).toBeNull();
  });

  it("keeps a range picked after the box opened", async () => {
    const { session, viewport } = await openStone();
    session.setRange({ start: 10, end: 20 });
    viewport.emit("pinPlaced", { anchor: POINT });
    session.setRange({ start: 2, end: 6 });
    session.setBoxText("The arm swings too wide here.");
    expect(await session.submitBox()).toBe(true);
    expect(session.state.get().range).toEqual({ start: 2, end: 6 });
  });

  it("loops playback in a selected comment's range until it is deselected", async () => {
    const { session, viewport } = await openStone();
    session.selectComment("c8");
    expect(viewport.range).toEqual({ start: 12 / 60, end: 24 / 60 });
    session.setFrame(24);
    session.setPlaying(true);
    expect(session.currentFrame()).toBe(12);
    session.setPlaying(false);
    session.setRange({ start: 2, end: 6 });
    expect(viewport.range).toEqual({ start: 2 / 60, end: 6 / 60 });
    session.setRange(null);
    expect(viewport.range).toEqual({ start: 12 / 60, end: 24 / 60 });
    session.deselect();
    expect(session.state.get().range).toBeNull();
    expect(viewport.range).toBeNull();
  });

  it("selects a draft: jumps to its time and camera and opens it for editing", async () => {
    const { session, viewport } = await openStone();
    session.selectComment("c8");
    expect(session.state.get()).toMatchObject({ clip: "Armature|Run", range: null, selection: "c8" });
    expect(session.currentFrame()).toBe(12);
    expect(viewport.range).toEqual({ start: 12 / 60, end: 24 / 60 });
    expect(session.state.get().box).toMatchObject({ mode: "edit", commentId: "c8" });
    expect(viewport.camera.position).toEqual([4.3, 1.4, 0.95]);
    session.selectComment("c4");
    expect(session.state.get().box).toBeNull();
    expect(session.state.get().clip).toBe("Armature|Walk");
    session.selectComment("c9");
    expect(session.state.get().clip).toBeNull();
    expect(viewport.clip).toBeNull();
  });

  it("saves an edit with only the changed text", async () => {
    const { client, session } = await openStone();
    session.selectComment("c7");
    session.setBoxText("Fold the thumb further.");
    await session.submitBox();
    await flush();
    const update = client.calls.find((call) => call.name === "comment.update")?.input;
    expect(update).toEqual({ assetId: session.assetId, commentId: "c7", text: "Fold the thumb further." });
  });

  it("sends a new context, screenshot and version when the time chip is removed", async () => {
    const { client, session } = await openStone();
    session.selectComment("c7");
    session.removeBoxChip("time");
    await session.submitBox();
    const update = client.calls.find((call) => call.name === "comment.update")?.input;
    expect(update).toMatchObject({ time: { kind: "none" }, version: "3f9a2c1" });
    expect(update).toHaveProperty("context");
    expect(update).toHaveProperty("screenshot");
  });

  it("keeps the screenshot's version when the model reloads while a time edit encodes", async () => {
    const { client, session, viewport } = await openStone();
    session.selectComment("c7");
    session.removeBoxChip("time");
    const encoding = Promise.withResolvers<Uint8Array<ArrayBuffer>>();
    viewport.screenshot = () => encoding.promise;
    const version = session.state.get().version;
    const saved = session.submitBox();
    await client.simulateExport(session.assetId);
    await flush();
    expect(session.state.get().version).not.toBe(version);
    encoding.resolve(new Uint8Array([137, 80, 78, 71]));
    await saved;
    expect(client.calls.find((call) => call.name === "comment.update")?.input).toMatchObject({ version });
  });

  it("reopens a resolved comment with a follow-up", async () => {
    const { session } = await openStone();
    session.reopen("c5");
    expect(session.state.get().box).toMatchObject({ mode: "reopen", followUpRound: 3 });
    session.setBoxText("The shoulder still dips.");
    await session.submitBox();
    await flush();
    expect(session.state.get().review?.queue.at(-1)).toBe("c5");
  });

  it("picks a reopened comment's range for the follow-up, and clears it once sent", async () => {
    const { session } = await openStone();
    session.reopen("c4");
    expect(session.state.get()).toMatchObject({ clip: "Armature|Walk", range: { start: 20, end: 28 } });
    session.setBoxText("The foot still slides.");
    expect(await session.submitBox()).toBe(true);
    expect(session.state.get().range).toBeNull();
  });

  it("numbers draft pins by queue order and shows a selected resolved comment without a number", async () => {
    const { session, viewport } = await openStone();
    expect(viewport.overlays.map((overlay) => [overlay.id, overlay.number])).toEqual([
      ["c7", 1],
      ["c9", 3],
    ]);
    await session.deleteDraft("c7");
    await flush();
    expect(viewport.overlays.map((overlay) => [overlay.id, overlay.number])).toEqual([["c9", 2]]);
  });
});

describe("copy prompt", () => {
  it("copies the round, writes the clipboard when the core could not, and confirms", async () => {
    const { session, store, copied } = await openStone();
    await session.copyPrompt();
    await flush();
    expect(copied[0]).toContain("3D review · round 4 · 3 comments");
    expect(store.state.get().toast).toMatchObject({ kind: "copied", message: "Copied 3 comments as round 4" });
    expect(session.state.get().review?.queue).toEqual([]);
  });

  it("shows the copy sheet when the clipboard is blocked", async () => {
    const { session, store } = await openStone({ clipboard: "blocked" });
    await session.copyPrompt();
    expect(store.state.get().copySheet?.round).toBe(4);
    expect(store.state.get().toast?.kind).toBe("info");
  });

  it("sends the queue where the window sends it, and says when it could not", async () => {
    const sent: string[] = [];
    let failure: Error | null = null;
    const { session, store, copied } = await openStone({
      sendRound: {
        label: "Send to chat",
        send: async (asset) => {
          if (failure) throw failure;
          sent.push(asset.path);
        },
      },
    });
    expect(session.sendLabel).toBe("Send to chat");

    failure = new Error("Arcue could not send the comments.");
    await session.copyPrompt();
    expect(store.state.get().toast).toMatchObject({ kind: "alert", message: "Arcue could not send the comments." });

    failure = new RoundNotPosted(4, "3D review · round 4");
    await session.copyPrompt();
    expect(store.state.get().copySheet).toEqual({ round: 4, prompt: "3D review · round 4" });
    expect(store.state.get().toast).toMatchObject({ kind: "info", message: "Saved round 4. Copy the selected text." });

    failure = null;
    await session.copyPrompt();
    expect(sent).toEqual([session.state.get().summary.path]);
    expect(store.state.get().toast).toMatchObject({ kind: "copied", message: "Sent 3 comments" });
    expect(copied).toEqual([]);
  });

  it("says there is nothing to send while the queue is empty", async () => {
    let send = async () => undefined;
    const { session, store, client } = await openStone({ sendRound: { label: "Send to chat", send: () => send() } });
    send = async () => {
      await client.execute("round.copy", { assetId: session.assetId });
    };
    await session.copyPrompt();
    await flush();
    expect(session.state.get().review?.queue).toEqual([]);
    await session.copyPrompt();
    expect(store.state.get().toast).toMatchObject({
      kind: "info",
      message: "Nothing to send yet. Add a comment first.",
    });
  });
});

describe("view state and settings", () => {
  it("reports the view to the core after changes settle", async () => {
    const { client, session, timers } = await openStone();
    const reports = () => client.calls.filter((call) => call.name === "view.reportState");
    const before = reports().length;
    session.setFrame(10);
    session.setFrame(11);
    session.setDisplayMode("clay");
    expect(reports()).toHaveLength(before);
    timers.advance(400);
    await flush();
    expect(reports()).toHaveLength(before + 1);
    expect(reports().at(-1)?.input).toMatchObject({
      state: { clip: "Armature|Charge", frame: 11, display: { mode: "clay", skeleton: false } },
    });
  });

  it("keeps an open comment box and its text with the tab's view, and opens it again", async () => {
    const { client, store, session, timers, viewport } = await openStone();
    viewport.emit("pinPlaced", { anchor: POINT });
    session.setBoxText("Raise the left arm");
    timers.advance(400);
    await flush();
    const report = client.calls.filter((call) => call.name === "view.reportState").at(-1);
    expect(report?.input).toMatchObject({ state: { box: { mode: "new", text: "Raise the left arm", target: POINT } } });

    const released = store.releaseAsset(session.assetId);
    await client.execute("view.reportState", { assetId: session.assetId, state: released ?? fail() });
    store.showAsset({ assetId: session.assetId });
    const reopened = store.session(session.assetId) ?? fail();
    reopened.attachViewport(new TestViewport());
    await flush();
    expect(reopened.state.get().box).toMatchObject({ mode: "new", text: "Raise the left arm", target: POINT });
    expect(reopened.hasUnsavedBox()).toBe(true);
  });

  it("keeps text typed for a comment without a pin with the tab's view", async () => {
    const { client, store, session, timers } = await openStone();
    session.setNoteText("The whole walk feels slow");
    timers.advance(400);
    await flush();
    const report = client.calls.filter((call) => call.name === "view.reportState").at(-1);
    expect(report?.input).toMatchObject({ state: { note: "The whole walk feels slow" } });

    const released = store.releaseAsset(session.assetId);
    await client.execute("view.reportState", { assetId: session.assetId, state: released ?? fail() });
    store.showAsset({ assetId: session.assetId });
    const reopened = store.session(session.assetId) ?? fail();
    reopened.attachViewport(new TestViewport());
    await flush();
    expect(reopened.state.get().note).toBe("The whole walk feels slow");
    expect(reopened.viewState()).not.toHaveProperty("box");
  });

  it("keeps text typed for the model's new file name with the tab's view", async () => {
    const { client, store, session, timers } = await openStone();
    session.setRenameText("Resonator v2");
    timers.advance(400);
    await flush();
    const report = client.calls.filter((call) => call.name === "view.reportState").at(-1);
    expect(report?.input).toMatchObject({ state: { rename: "Resonator v2" } });

    const released = store.releaseAsset(session.assetId);
    await client.execute("view.reportState", { assetId: session.assetId, state: released ?? fail() });
    store.showAsset({ assetId: session.assetId });
    const reopened = store.session(session.assetId) ?? fail();
    reopened.attachViewport(new TestViewport());
    await flush();
    expect(reopened.state.get().rename).toBe("Resonator v2");
    reopened.setRenameText(null);
    expect(reopened.viewState()).not.toHaveProperty("rename");
  });

  it("keeps a note typed about a model that failed to load with the tab's view, and puts it back", async () => {
    const { client, store, timers } = setup();
    const { assetId } = await client.execute("asset.open", { path: "/project/Broken.fbx" });
    const session = store.session(assetId) ?? fail();
    session.attachViewport(new TestViewport());
    await flush(10);
    expect(session.state.get().summary.status).toBe("failed");
    session.setNoteText("Why does it fail");
    timers.advance(400);
    await flush();
    const report = client.calls.filter((call) => call.name === "view.reportState").at(-1);
    expect(report?.input).toMatchObject({ state: { note: "Why does it fail", unseen: true } });

    const released = store.releaseAsset(assetId);
    await client.execute("view.reportState", { assetId, state: released ?? fail() });
    store.showAsset({ assetId });
    const reopened = store.session(assetId) ?? fail();
    await flush();
    expect(reopened.state.get().note).toBe("Why does it fail");
    expect(reopened.viewState()).toMatchObject({ note: "Why does it fail", unseen: true });
  });

  it("starts a model from its own view when the tab never showed it, keeping what was typed", async () => {
    const { client, store, session } = await openStone();
    const { assetId } = session;
    const released = store.releaseAsset(assetId) ?? fail();
    const camera = { ...released.camera, position: [40, 40, 40] satisfies [number, number, number] };
    await client.execute("view.reportState", {
      assetId,
      state: { ...released, camera, unseen: true, note: "Too slow" },
    });
    store.showAsset({ assetId });
    const reopened = store.session(assetId) ?? fail();
    const viewport = new TestViewport();
    reopened.attachViewport(viewport);
    await flush();
    expect(reopened.state.get().note).toBe("Too slow");
    expect(viewport.camera.position).not.toEqual([40, 40, 40]);
    expect(reopened.viewState()).not.toHaveProperty("unseen");
  });

  it("puts back what was typed once, so text sent while the model loads stays sent once it shows", async () => {
    const { client, store, session } = await openStone();
    session.setNoteText("The walk feels slow");
    session.setRenameText("Resonator v2");
    const released = store.releaseAsset(session.assetId);
    await client.execute("view.reportState", { assetId: session.assetId, state: released ?? fail() });
    store.showAsset({ assetId: session.assetId });
    const reopened = store.session(session.assetId) ?? fail();
    await flush();
    expect(reopened.state.get()).toMatchObject({ note: "The walk feels slow", rename: "Resonator v2" });

    reopened.setNoteText("");
    reopened.setRenameText(null);
    reopened.attachViewport(new TestViewport());
    await flush();
    expect(reopened.state.get()).toMatchObject({ note: "", rename: null });
  });

  it("keeps the ghosts' settings with the tab's view, and leaves them out while they are the defaults", async () => {
    const { client, store, session } = await openStone();
    expect(session.viewState()).not.toHaveProperty("ghosts");
    session.setGhosts({ shown: true, mode: "across", poses: 7 });
    const released = store.releaseAsset(session.assetId);
    await client.execute("view.reportState", { assetId: session.assetId, state: released ?? fail() });
    store.showAsset({ assetId: session.assetId });
    const reopened = store.session(session.assetId) ?? fail();
    const viewport = new TestViewport();
    reopened.attachViewport(viewport);
    await flush();
    expect(reopened.state.get().ghosts).toEqual({ ...DEFAULT_GHOSTS, shown: true, mode: "across", poses: 7 });
    expect(viewport.ghosts).toEqual(reopened.state.get().ghosts);
  });

  it("drops a saved edit box whose draft is gone when the tab opens again", async () => {
    const { client, store, session, viewport } = await openStone();
    viewport.emit("pinPlaced", { anchor: POINT });
    session.setBoxText("Raise the left arm");
    await session.submitBox();
    await flush();
    const [draftId] = session.state.get().review?.queue ?? [];
    if (!draftId) throw new Error("No draft was added.");
    session.selectComment(draftId);
    session.setBoxText("Raise both arms");
    const released = store.releaseAsset(session.assetId);
    expect(released?.box).toMatchObject({ mode: "edit", commentId: draftId, text: "Raise both arms" });

    await client.execute("view.reportState", { assetId: session.assetId, state: released ?? fail() });
    await client.execute("comment.delete", { assetId: session.assetId, commentId: draftId });
    store.showAsset({ assetId: session.assetId });
    const reopened = store.session(session.assetId) ?? fail();
    reopened.attachViewport(new TestViewport());
    await flush();
    expect(reopened.state.get().box).toBeNull();
  });

  it("checks a saved reopen box against the review when the review loads after the scene", async () => {
    const { client, store, session } = await openStone();
    session.reopen("c4");
    session.setBoxText("The foot still slides.");
    const released = store.releaseAsset(session.assetId);
    expect(released?.box).toMatchObject({ mode: "reopen", commentId: "c4" });
    await client.execute("view.reportState", { assetId: session.assetId, state: released ?? fail() });
    const reopen = async (change: () => Promise<unknown>) => {
      await change();
      const query = client.query.bind(client);
      let answered = false;
      client.query = async <Name extends QueryName>(
        name: Name,
        input: QueryInput<Name>,
      ): Promise<QueryOutput<Name>> => {
        if (name === "review.get" && !answered) {
          answered = true;
          throw new ArcueError("unavailable", "The core is busy.");
        }
        return query(name, input);
      };
      store.showAsset({ assetId: session.assetId });
      const tab = store.session(session.assetId) ?? fail();
      tab.attachViewport(new TestViewport());
      await flush();
      expect(tab.state.get()).toMatchObject({ review: null, box: { mode: "reopen", commentId: "c4" } });
      await tab.refresh();
      return tab;
    };

    const kept = await reopen(async () => {});
    expect(kept.state.get().box).toMatchObject({ mode: "reopen", commentId: "c4", text: "The foot still slides." });
    const saved = store.releaseAsset(session.assetId);
    await client.execute("view.reportState", { assetId: session.assetId, state: saved ?? fail() });
    const dropped = await reopen(() =>
      client.execute("comment.reopen", { assetId: session.assetId, commentId: "c4", text: "Elsewhere" }),
    );
    expect(dropped.state.get().box).toBeNull();
  });

  it("loads and changes the prompt coordinate convention", async () => {
    const { client, store } = await openStone();
    expect(store.state.get().settings).toEqual({ coordinates: "y-up" });
    await store.setCoordinates("z-up-blender");
    expect(store.state.get().settings).toEqual({ coordinates: "z-up-blender" });
    expect(client.calls.at(-1)).toEqual({ name: "settings.set", input: { coordinates: "z-up-blender" } });
  });

  it("takes the settings another Arcue changed", async () => {
    const client = new FakeCoreClient({ catalog: () => null });
    const subscribe = vi.spyOn(client, "subscribe");
    const store = createWorkspaceStore({ client, setTimer: new ManualTimers().setTimer });
    store.start();
    await flush();
    expect(store.state.get().settings).toEqual({ coordinates: "y-up" });
    const changed = subscribe.mock.calls.find(([name]) => name === "settings.changed")?.[1];
    if (!changed) throw new Error("The store does not listen for settings.changed.");
    changed({ settings: { coordinates: "z-up-blender", authorName: "Ada" } });
    expect(store.state.get().settings).toEqual({ coordinates: "z-up-blender", authorName: "Ada" });
  });

  it("keeps the settings another Arcue changed while a change of its own fails", async () => {
    const client = new FakeCoreClient({ catalog: () => null });
    const subscribe = vi.spyOn(client, "subscribe");
    const execute = vi.spyOn(client, "execute");
    const store = createWorkspaceStore({ client, setTimer: new ManualTimers().setTimer });
    store.start();
    await flush();
    const changed = subscribe.mock.calls.find(([name]) => name === "settings.changed")?.[1];
    if (!changed) throw new Error("The store does not listen for settings.changed.");
    const busy = new ArcueError("timeout", "The settings are busy.");

    execute.mockRejectedValueOnce(busy);
    await store.setCoordinates("z-up-blender");
    expect(store.state.get().settings).toEqual({ coordinates: "y-up" });
    expect(store.state.get().toast).toMatchObject({ message: "The settings are busy.", kind: "alert" });

    execute.mockImplementationOnce(async () => {
      changed({ settings: { coordinates: "y-up", authorName: "Ada" } });
      throw busy;
    });
    await store.setCoordinates("z-up-blender");
    expect(store.state.get().settings).toEqual({ coordinates: "y-up", authorName: "Ada" });
  });
});

describe("reconnecting", () => {
  it("forgets the asset summaries, so an id that a new core gives another asset never shows the old name", async () => {
    const { store, session } = await openStone();
    const { assetId } = session;
    store.releaseAsset(assetId);
    store.showAsset({ assetId });
    expect(store.session(assetId)?.state.get().summary.name).toBe("StoneResonator.fbx");

    store.releaseAsset(assetId);
    store.forgetSummaries();
    store.showAsset({ assetId });
    expect(store.session(assetId)?.state.get().summary).toMatchObject({ path: "", name: "", status: "loading" });
    await flush();
    expect(store.session(assetId)?.state.get().summary.name).toBe("StoneResonator.fbx");
  });
});

const CODEX: AgentStatus = {
  provider: "codex",
  name: "ChatGPT",
  state: "ready",
  version: "0.177.4",
  account: { label: null, plan: "plus" },
  usage: null,
  problem: null,
  installable: true,
  progress: null,
  bundled: true,
  ownSignIn: false,
  windowsSandbox: null,
  models: [],
};

const BEETLE_PATH = "/work/samples/Beetle.fbx";
const STONE_KEY = "asset_01m4gp93004tff59tdwh9edd1r";
const BEETLE_KEY = "asset_01m4gp93004tff59tdwh9edd2r";
const STONE_MODEL = { asset: STONE_KEY, name: "StoneResonator.fbx", path: STONE_RESONATOR_PATH };
const BEETLE_MODEL = { asset: BEETLE_KEY, name: "Beetle.fbx", path: BEETLE_PATH };

/** The model a tab shows, as a message from it names it. */
function modelOf(store: WorkspaceStore, assetId: string): OpenModel {
  const model = store.models.get()[assetId];
  if (!model) throw new Error(`No tab shows ${assetId}.`);
  return model;
}

function chatSeed(n: number, overrides: Partial<FakeChatSeed> = {}): FakeChatSeed {
  return {
    id: `chat_${String(n).padStart(26, "0")}`,
    title: `Chat ${n}`,
    preview: `Message ${n}`,
    models: [STONE_MODEL],
    updatedAt: NOW.getTime() - n * 60_000,
    ...overrides,
  };
}

/** A window whose visibility the test sets. */
function visibility() {
  const listeners = new Set<() => void>();
  let shown = true;
  return {
    visible: () => shown,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(next: boolean) {
      shown = next;
      for (const listener of listeners) listener();
    },
  };
}

function calls(client: FakeCoreClient, name: string): unknown[] {
  return client.calls.filter((call) => call.name === name).map((call) => call.input);
}

describe("the window's chat", () => {
  it("starts with a new chat it names itself, shown without asking the core, and reads the list once", async () => {
    const { store, client } = setup({ agents: [CODEX], chats: [chatSeed(1)] });
    await flush();
    const { id } = store.state.get().chat;
    expect(id).toMatch(/^chat_[0-9a-hjkmnp-tv-z]{26}$/);
    await store.currentChat().load();
    expect(store.currentChat().state.get().chat).toMatchObject({ items: [], provider: "codex" });
    expect(calls(client, "chat.get")).toEqual([]);
    expect(calls(client, "chat.list")).toEqual([{}]);
    expect(store.chats.state.get().all.chats.map((chat) => chat.id)).toEqual([chatSeed(1).id]);
  });

  it("stays on a new chat with nothing in it however often New chat is pressed, and starts another after a message", async () => {
    const { store, session } = await openStone({ agents: [CODEX] });
    await flush();
    const first = store.state.get().chat.id;
    store.newChat();
    store.newChat();
    expect(store.state.get().chat.id).toBe(first);
    store.showChatList();
    store.newChat();
    expect(store.state.get().chat).toEqual({ id: first, list: false });

    expect(await store.currentChat().send(modelOf(store, session.assetId), "Make the arms longer")).toBe(true);
    await flush();
    store.newChat();
    const second = store.state.get().chat.id;
    expect(second).not.toBe(first);
    store.newChat();
    expect(store.state.get().chat.id).toBe(second);
    expect(store.chats.summary(first)).toMatchObject({ preview: "Make the arms longer", status: "working" });
  });

  it("shows a chat it keeps at once and as it is now when it opens it again, without reading it again", async () => {
    const { store, client, session } = await openStone({ agents: [CODEX], chats: [chatSeed(1)] });
    await flush();
    store.openChat(chatSeed(1).id);
    await flush();
    const shown = store.currentChat().state.get().chat;
    expect(shown?.version).toBe(1);
    expect(await store.currentChat().send(modelOf(store, session.assetId), "Again")).toBe(true);
    store.newChat();
    const reads = calls(client, "chat.get").length;
    store.openChat(chatSeed(1).id);
    expect(
      store
        .currentChat()
        .state.get()
        .chat?.items.map((item) => (item.kind === "user" ? item.text : item.kind)),
    ).toContain("Again");
    await flush();
    expect(calls(client, "chat.get")).toHaveLength(reads);
  });

  it("brings an earlier chat's latest model forward: its tab, or a new tab that opens it, once however fast", async () => {
    const { store, client, session } = await openStone({
      agents: [CODEX],
      chats: [
        chatSeed(1),
        chatSeed(2, {
          models: [BEETLE_MODEL, STONE_MODEL],
        }),
      ],
    });
    await flush();
    store.openNewTab();
    store.openChat(chatSeed(1).id);
    expect(store.state.get().active).toBe(session.assetId);

    store.openChat(chatSeed(2).id);
    store.showChatList();
    store.openChat(chatSeed(1).id);
    store.openChat(chatSeed(2).id);
    await flush();
    expect(calls(client, "asset.open").slice(1)).toEqual([{ path: BEETLE_PATH }]);
    const beetle = store.activeSession();
    expect(beetle?.state.get().summary.path).toBe(BEETLE_PATH);
    expect(store.state.get().tabs.map((tab) => tab.kind)).toEqual(["asset", "empty", "asset"]);
  });

  it("opens a chat quietly when its model's file is gone", async () => {
    const { store, client } = await openStone({
      agents: [CODEX],
      chats: [chatSeed(1, { models: [{ asset: "asset_gone", name: "Gone.fbx", path: "/gone/Gone.fbx" }] })],
      missing: (path) => path === "/gone/Gone.fbx",
    });
    await flush();
    const tabs = store.state.get().tabs;
    store.openChat(chatSeed(1).id);
    await flush();
    expect(calls(client, "asset.open")).toContainEqual({ path: "/gone/Gone.fbx" });
    expect(store.state.get().chat.id).toBe(chatSeed(1).id);
    expect(store.state.get().toast).toBeNull();
    expect(store.state.get().tabs).toEqual(tabs);
  });

  it("tells the core a chat is seen once it shows in a window the person can see", async () => {
    const window = visibility();
    const { store, client } = await openStone({
      agents: [CODEX],
      chats: [chatSeed(1, { unread: true }), chatSeed(2, { unread: true })],
      visibility: window,
    });
    await flush();
    expect(calls(client, "chat.seen")).toEqual([]);
    window.set(false);
    store.openChat(chatSeed(1).id);
    await flush();
    expect(calls(client, "chat.seen")).toEqual([]);
    window.set(true);
    await flush();
    expect(calls(client, "chat.seen")).toEqual([{ chatId: chatSeed(1).id }]);
    expect(store.chats.summary(chatSeed(1).id)?.unread).toBe(false);

    client.simulateChat(chatSeed(1).id, [{ type: "state", ...IDLE, status: "working", startedAt: 1 }]);
    client.simulateChat(chatSeed(1).id, [{ type: "state", ...IDLE }]);
    await flush();
    expect(calls(client, "chat.seen")).toHaveLength(2);
    store.showChatList();
    client.simulateChat(chatSeed(1).id, [{ type: "state", ...IDLE, status: "waiting" }]);
    await flush();
    expect(calls(client, "chat.seen")).toHaveLength(2);
    expect(store.chats.summary(chatSeed(1).id)?.unread).toBe(true);
    store.toggleChat();
    store.openChat(chatSeed(1).id);
    await flush();
    expect(calls(client, "chat.seen")).toHaveLength(2);
  });

  it("marks a chat seen when its reply finishes with no model open, as its conversation shows without one", async () => {
    const { store, client } = await openStone({ agents: [CODEX], chats: [chatSeed(1)] });
    await flush();
    store.openChat(chatSeed(1).id);
    await flush();
    await store.closeTab(store.state.get().active ?? "");
    client.simulateChat(chatSeed(1).id, [{ type: "state", ...IDLE, status: "working", startedAt: 1 }]);
    client.simulateChat(chatSeed(1).id, [{ type: "state", ...IDLE }]);
    await flush();
    expect(store.chats.summary(chatSeed(1).id)?.unread).toBe(false);
    expect(calls(client, "chat.seen")).toEqual([{ chatId: chatSeed(1).id }]);
  });

  it("leaves a chat unread while History shows in place of its conversation, and goes back to it for another chat", async () => {
    const { store, client } = await openStone({ agents: [CODEX], chats: [chatSeed(1), chatSeed(2)] });
    await flush();
    store.openChat(chatSeed(1).id);
    await flush();
    store.showChatHistory(true);
    client.simulateChat(chatSeed(1).id, [{ type: "state", ...IDLE, status: "working", startedAt: 1 }]);
    client.simulateChat(chatSeed(1).id, [{ type: "state", ...IDLE }]);
    await flush();
    expect(store.chats.summary(chatSeed(1).id)?.unread).toBe(true);
    expect(calls(client, "chat.seen")).toEqual([]);
    store.showChatHistory(false);
    await flush();
    expect(calls(client, "chat.seen")).toEqual([{ chatId: chatSeed(1).id }]);

    store.showChatHistory(true);
    store.openChat(chatSeed(2).id);
    expect(store.state.get().chatHistory).toBe(false);
    store.showChatHistory(true);
    store.showChatList();
    expect(store.state.get().chatHistory).toBe(false);
    store.openChat(chatSeed(2).id);
    store.showChatHistory(true);
    store.toggleChat();
    expect(store.state.get().chatHistory).toBe(false);
  });

  it("keeps each chat's unsent text, and moves the text of the chat it shows to a new chat once that chat is deleted", async () => {
    const { store, timers } = await openStone({ agents: [CODEX], chats: [chatSeed(1), chatSeed(2)] });
    await flush();
    store.openChat(chatSeed(1).id);
    store.setDraft(chatSeed(1).id, "Wider shoulders");
    store.openChat(chatSeed(2).id);
    store.setDraft(chatSeed(2).id, "Darker stone");
    store.openChat(chatSeed(1).id);
    expect(store.draft(chatSeed(1).id)).toBe("Wider shoulders");
    expect(store.savedChat()).toEqual({
      chat: chatSeed(1).id,
      drafts: { [chatSeed(1).id]: "Wider shoulders", [chatSeed(2).id]: "Darker stone" },
    });

    store.showChatList();
    store.chats.delete(chatSeed(1).id);
    await flush();
    void store.chats.undo(chatSeed(1).id);
    await flush();
    timers.advance(UNDO_MS);
    expect(store.state.get().chat.id).toBe(chatSeed(1).id);

    store.chats.delete(chatSeed(1).id);
    await flush();
    timers.advance(UNDO_MS);
    const next = store.state.get().chat;
    expect(next.id).not.toBe(chatSeed(1).id);
    expect(next.list).toBe(true);
    expect(store.draft(next.id)).toBe("Wider shoulders");
    expect(store.draft(chatSeed(1).id)).toBe("");
  });

  it("keeps the answers started for the agent's questions by chat, and saves all but the secret ones", async () => {
    const { store, timers } = await openStone({ agents: [CODEX], chats: [chatSeed(1), chatSeed(2)] });
    await flush();
    store.openChat(chatSeed(1).id);
    store.setAnswer(chatSeed(1).id, "r1", "side", "Left");
    store.setAnswer(chatSeed(1).id, "r1", "token", "hunter2", true);
    store.setAnswer(chatSeed(1).id, "r1", "empty", "");
    store.openChat(chatSeed(2).id);
    store.setAnswer(chatSeed(2).id, "r1", "side", "Right");
    expect(store.answersOf(chatSeed(1).id, "r1")).toEqual({ side: "Left", token: "hunter2", empty: "" });
    expect(store.savedChat().answers).toEqual({
      [chatSeed(1).id]: { r1: { side: "Left" } },
      [chatSeed(2).id]: { r1: { side: "Right" } },
    });
    store.setAnswer(chatSeed(1).id, "r1", "token", "typed in the open", false);
    expect(store.savedChat().answers?.[chatSeed(1).id]).toEqual({ r1: { side: "Left", token: "typed in the open" } });

    const restored = setup({ agents: [CODEX], chats: [chatSeed(1), chatSeed(2)] });
    restored.store.restoreChat(store.savedChat());
    expect(restored.store.answersOf(chatSeed(1).id, "r1")).toEqual({ side: "Left", token: "typed in the open" });

    store.forgetAnswers(chatSeed(2).id, "r1");
    expect(store.savedChat().answers).toEqual({
      [chatSeed(1).id]: { r1: { side: "Left", token: "typed in the open" } },
    });
    store.showChatList();
    store.chats.delete(chatSeed(1).id);
    await flush();
    timers.advance(UNDO_MS);
    expect(store.answers.get()).toEqual({});
    expect(store.savedChat()).not.toHaveProperty("answers");
  });

  it("keeps the answers of the shown chat in the saved session when more chats have answers than it keeps", async () => {
    const { store } = setup({ agents: [CODEX] });
    const shown = store.state.get().chat.id;
    store.setAnswer(shown, "r1", "side", "Left");
    for (let index = 1; index <= MAX_CHAT_DRAFTS; index++) store.setAnswer(chatSeed(index).id, "r1", "side", "Right");
    const saved = store.savedChat().answers ?? {};
    expect(Object.keys(saved)).toHaveLength(MAX_CHAT_DRAFTS);
    expect(saved[shown]).toEqual({ r1: { side: "Left" } });
    expect(windowTabsSchema.parse({ tabs: [], active: null, ...store.savedChat() }).answers).toEqual(saved);
  });

  it("goes back to the new chat with its unsent text on New chat, also after a restart, until it has a message", async () => {
    const { store, client, session } = await openStone({ agents: [CODEX], chats: [chatSeed(1)] });
    await flush();
    const fresh = store.state.get().chat.id;
    store.setDraft(fresh, "Half a thought");
    store.openChat(chatSeed(1).id);
    expect(store.savedChat()).toMatchObject({ chat: chatSeed(1).id, newChat: fresh });
    store.newChat();
    expect(store.state.get().chat).toEqual({ id: fresh, list: false });
    expect(store.draft(fresh)).toBe("Half a thought");
    expect(store.savedChat()).not.toHaveProperty("newChat");
    store.openChat(chatSeed(1).id);
    const saved = store.savedChat();

    const restored = setup({ agents: [CODEX], chats: [chatSeed(1)] });
    restored.store.restoreChat(saved);
    await flush();
    restored.store.newChat();
    expect(restored.store.state.get().chat.id).toBe(fresh);
    expect(restored.store.draft(fresh)).toBe("Half a thought");
    await restored.store.currentChat().load();
    expect(calls(restored.client, "chat.get")).toEqual([]);

    store.newChat();
    expect(await store.currentChat().send(modelOf(store, session.assetId), "Half a thought")).toBe(true);
    await flush();
    store.openChat(chatSeed(1).id);
    expect(store.savedChat()).not.toHaveProperty("newChat");
    store.newChat();
    expect(store.state.get().chat.id).not.toBe(fresh);
    expect(calls(client, "chat.send")).toHaveLength(1);
  });

  it("goes back on New chat to the new chat with text that showed as the window closed", async () => {
    const first = await openStone({ agents: [CODEX], chats: [chatSeed(1)] });
    await flush();
    const fresh = first.store.state.get().chat.id;
    first.store.setDraft(fresh, "Half a thought");
    const saved = first.store.savedChat();

    const { store } = setup({ agents: [CODEX], chats: [chatSeed(1)] });
    store.restoreChat(saved);
    await flush();
    await store.currentChat().load();
    store.openChat(chatSeed(1).id);
    store.newChat();
    expect(store.state.get().chat.id).toBe(fresh);
    expect(store.draft(fresh)).toBe("Half a thought");
  });

  it("moves the text of a chat another window deleted before the text of the new chat it goes back to", async () => {
    const { store, client } = await openStone({ agents: [CODEX], chats: [chatSeed(1)] });
    await flush();
    const fresh = store.state.get().chat.id;
    store.setDraft(fresh, "Typed first");
    store.openChat(chatSeed(1).id);
    store.setDraft(chatSeed(1).id, "Keep this");
    await client.execute("chat.delete", { chatId: chatSeed(1).id });
    await flush();
    expect(store.state.get().chat.id).toBe(fresh);
    expect(store.draft(fresh)).toBe("Keep this\n\nTyped first");
  });

  it("keeps the text and answers of a chat another window deleted while its Undo lasts, and gives them back with it", async () => {
    const { store, client, timers } = await openStone({ agents: [CODEX], chats: [chatSeed(1), chatSeed(2)] });
    await flush();
    for (const n of [1, 2]) {
      store.openChat(chatSeed(n).id);
      store.setDraft(chatSeed(n).id, `Long paragraph ${n}`);
      store.setAnswer(chatSeed(n).id, "r1", "side", "Left");
    }
    store.newChat();
    for (const n of [1, 2]) await client.execute("chat.delete", { chatId: chatSeed(n).id });
    await flush();
    expect(store.chats.state.get().all.chats).toEqual([]);
    timers.advance(UNDO_MS);
    await client.execute("chat.restore", { chatId: chatSeed(1).id });
    await flush();
    timers.advance(UNDO_MS);
    expect(store.chats.summary(chatSeed(1).id)).not.toBeNull();
    expect(store.draft(chatSeed(1).id)).toBe("Long paragraph 1");
    expect(store.answersOf(chatSeed(1).id, "r1")).toEqual({ side: "Left" });
    expect(store.draft(chatSeed(2).id)).toBe("");
    expect(store.answers.get()).not.toHaveProperty(chatSeed(2).id);
  });

  it("shows a new chat when another window deletes the chat it shows", async () => {
    const { store, client } = await openStone({ agents: [CODEX], chats: [chatSeed(1)] });
    await flush();
    store.openChat(chatSeed(1).id);
    store.setDraft(chatSeed(1).id, "Keep this");
    await client.execute("chat.delete", { chatId: chatSeed(1).id });
    await flush();
    const { chat } = store.state.get();
    expect(chat.id).not.toBe(chatSeed(1).id);
    expect(store.draft(chat.id)).toBe("Keep this");
    expect(store.chats.state.get().all.chats).toEqual([]);
  });

  it("restores the chat and the unsent text a window saved, once and only before the person chose", async () => {
    const { store, client } = setup({ agents: [CODEX], chats: [chatSeed(1)] });
    store.restoreChat({ chat: chatSeed(1).id, drafts: { [chatSeed(1).id]: "Half a thought" } });
    store.restoreChat({ chat: chatSeed(2).id, drafts: {} });
    expect(store.state.get().chat.id).toBe(chatSeed(1).id);
    expect(store.draft(chatSeed(1).id)).toBe("Half a thought");
    await store.currentChat().load();
    expect(calls(client, "chat.get")).toEqual([{ chatId: chatSeed(1).id }]);

    const other = setup({ agents: [CODEX] });
    other.store.setDraft(other.store.state.get().chat.id, "Typed first");
    other.store.restoreChat({ chat: chatSeed(1).id, drafts: { [chatSeed(1).id]: "Saved" } });
    expect(other.store.state.get().chat.id).not.toBe(chatSeed(1).id);
  });

  it("keeps a chat's name as it is typed, and brings it back with the window, in the list for another chat", async () => {
    const { store, client } = setup({ agents: [CODEX], chats: [chatSeed(1), chatSeed(2)] });
    await flush();
    store.openChat(chatSeed(1).id);
    store.startRename(chatSeed(1).id, "Chat 1");
    store.typeRename("Longer arms");
    expect(store.savedChat()).toMatchObject({ renaming: { chatId: chatSeed(1).id, name: "Longer arms" } });
    store.showChatList();
    expect(store.renaming.get().chatId).toBeNull();
    store.startRename(chatSeed(2).id, "Chat 2");
    store.typeRename("Tail pass");
    const saved = store.savedChat();

    const restored = setup({ agents: [CODEX], chats: [chatSeed(1), chatSeed(2)] });
    restored.store.restoreChat(saved);
    expect(restored.store.state.get().chat).toEqual({ id: chatSeed(1).id, list: true });
    expect(restored.store.renaming.get()).toEqual({ chatId: chatSeed(2).id, name: "Tail pass" });
    restored.store.endRename("Tail pass");
    await flush();
    expect(calls(restored.client, "chat.rename")).toEqual([{ chatId: chatSeed(2).id, title: "Tail pass" }]);
    expect(calls(client, "chat.rename")).toEqual([]);
  });

  it("closes a rename field in the title when another chat shows, and one for a chat that goes", async () => {
    const { store, client, timers } = setup({ agents: [CODEX], chats: [chatSeed(1), chatSeed(2)] });
    await flush();
    store.openChat(chatSeed(1).id);
    store.startRename(chatSeed(1).id, "Chat 1");
    store.openChat(chatSeed(2).id);
    expect(store.renaming.get().chatId).toBeNull();
    store.showChatList();
    store.startRename(chatSeed(1).id, "Chat 1");
    await client.execute("chat.delete", { chatId: chatSeed(1).id });
    timers.advance(UNDO_MS);
    await flush();
    expect(store.renaming.get().chatId).toBeNull();
    expect(store.state.get().chat).toEqual({ id: chatSeed(2).id, list: true });
  });

  it("reads a chat the core has no item of as a new chat", async () => {
    const { store } = setup({ agents: [CODEX] });
    store.restoreChat({ chat: "chat_01m4gp93004tff59tdwh9edd1r" });
    await store.currentChat().load();
    expect(store.currentChat().state.get().chat?.items).toEqual([]);
    expect(store.currentChat().isEmpty()).toBe(true);
  });

  it("reads the chat it shows and the list again after the connection comes back, and other chats as they show", async () => {
    const { store, client } = await openStone({ agents: [CODEX], chats: [chatSeed(1), chatSeed(2)] });
    await flush();
    store.openChat(chatSeed(1).id);
    store.openChat(chatSeed(2).id);
    await flush();
    const reads = (n: number) =>
      calls(client, "chat.get").filter((input) => JSON.stringify(input) === JSON.stringify({ chatId: chatSeed(n).id }))
        .length;
    const before = [reads(1), reads(2)];
    const lists = calls(client, "chat.list").length;
    client.setConnectionState("reconnecting");
    client.setConnectionState("connected");
    await flush();
    expect([reads(1), reads(2)]).toEqual([before[0], (before[1] ?? 0) + 1]);
    expect(calls(client, "chat.list").length).toBe(lists + 1);
    store.openChat(chatSeed(1).id);
    expect(reads(1)).toBe((before[0] ?? 0) + 1);
  });

  it("reads no chat again while the chats it keeps change at once", async () => {
    const working = (n: number) =>
      chatSeed(n, {
        status: "working",
        items: [{ kind: "user", id: "u1", text: "Hi", comments: [], delivery: "turn" }],
      });
    const { store, client } = setup({ agents: [CODEX], chats: [working(1), working(2)] });
    await flush();
    store.openChat(chatSeed(2).id);
    await flush();
    store.openChat(chatSeed(1).id);
    await flush();
    const reads = calls(client, "chat.get").length;
    for (let index = 0; index < 5; index++) {
      for (const n of [1, 2]) {
        client.simulateChat(chatSeed(n).id, [
          { type: "item", item: { kind: "agent", id: "a1", text: `Word ${index}` } },
        ]);
      }
    }
    await flush();
    expect(calls(client, "chat.get")).toHaveLength(reads);
    for (const n of [1, 2]) {
      expect(store.chat(chatSeed(n).id).state.get().chat?.items.at(-1)).toMatchObject({ text: "Word 4" });
    }
  });

  it("starts a new chat at once from a chat it is still reading", async () => {
    const { store } = setup({ agents: [CODEX], chats: Array.from({ length: 35 }, (_, index) => chatSeed(index + 1)) });
    await flush();
    store.openChat(chatSeed(35).id);
    expect(store.chats.summary(chatSeed(35).id)).toBeNull();
    store.newChat();
    expect(store.state.get().chat.id).not.toBe(chatSeed(35).id);
  });
});

describe("a chat across models", () => {
  const RENAMED = STONE_RESONATOR_PATH.replace("StoneResonator.fbx", "Resonator.fbx");

  it("follows each tab's model: its key once the core gives it one, its new name, and none once the tab goes", async () => {
    const { store, client, session } = await openStone({ agents: [CODEX] });
    expect(store.models.get()).toEqual({
      [session.assetId]: {
        assetId: session.assetId,
        key: null,
        path: STONE_RESONATOR_PATH,
        name: "StoneResonator.fbx",
      },
    });
    expect(await store.currentChat().send(modelOf(store, session.assetId), "Wider shoulders")).toBe(true);
    await flush();
    const key = modelOf(store, session.assetId).key;
    expect(key).toMatch(/^asset_/);
    expect(
      store
        .currentChat()
        .state.get()
        .chat?.items.map((item) => item.kind),
    ).toEqual(["model", "user"]);
    expect(store.currentChat().state.get().chat?.items[1]).toMatchObject({ kind: "user", asset: key });
    client.simulateRename(session.assetId, RENAMED);
    await flush();
    expect(modelOf(store, session.assetId)).toEqual({
      assetId: session.assetId,
      key,
      path: RENAMED,
      name: "Resonator.fbx",
    });
    await store.closeTab(session.assetId);
    expect(store.models.get()).toEqual({});
  });

  it("keeps the tab on screen for a chat the window restores, and marks its model as the one the chat moves on to", async () => {
    const { store, client, session } = await openStone({
      agents: [CODEX],
      chats: [chatSeed(1, { models: [BEETLE_MODEL] })],
    });
    store.restoreChat({ chat: chatSeed(1).id, drafts: { [chatSeed(1).id]: "Same here" } });
    const chat = store.currentChat();
    await chat.load();
    await flush();
    expect(store.state.get().active).toBe(session.assetId);
    expect(calls(client, "asset.open")).toHaveLength(1);
    expect(store.draft(chatSeed(1).id)).toBe("Same here");
    expect(pendingModelLine(chat.state.get(), modelOf(store, session.assetId))).toBe("StoneResonator.fbx");
  });

  it("names a renamed model anew in the list and in the chats the window keeps, by its key", async () => {
    const { store, client, session } = await openStone({ agents: [CODEX], chats: [chatSeed(1), chatSeed(2)] });
    await flush();
    store.openChat(chatSeed(1).id);
    await store.currentChat().load();
    const kept = store.chat(chatSeed(2).id);
    await kept.load();
    client.simulateRename(session.assetId, RENAMED);
    await flush();
    const moved = { asset: STONE_KEY, name: "Resonator.fbx", path: RENAMED };
    expect(store.currentChat().state.get().chat?.model).toEqual(moved);
    expect(kept.state.get().chat?.model).toEqual(moved);
    expect(store.chats.summary(chatSeed(1).id)?.models).toEqual([moved]);
    expect(store.chats.summary(chatSeed(2).id)?.models).toEqual([moved]);
  });

  it("brings a chat's model forward by its key, also after the file was renamed, and else by the row's first model", async () => {
    const { store, client, session } = await openStone({
      agents: [CODEX],
      chats: [chatSeed(1), chatSeed(2, { models: [BEETLE_MODEL, STONE_MODEL] })],
    });
    await flush();
    client.simulateRename(session.assetId, RENAMED);
    await flush();
    const listed = store.chats.summary(chatSeed(1).id);
    if (!listed) throw new Error("The chat is not listed.");
    store.chats.listed({ ...listed, models: [STONE_MODEL] });
    store.openNewTab();
    store.openChat(chatSeed(1).id);
    expect(store.state.get().active).toBe(session.assetId);
    expect(calls(client, "asset.open")).toHaveLength(1);

    store.openNewTab();
    const chat = store.chat(chatSeed(2).id);
    await chat.load();
    chat.apply(2, [
      { type: "item", item: { kind: "model", id: "m9", asset: STONE_KEY, name: "StoneResonator.fbx" } },
      { type: "state", ...IDLE, model: STONE_MODEL },
    ]);
    store.openChat(chatSeed(2).id);
    expect(store.state.get().active).toBe(session.assetId);
    expect(calls(client, "asset.open")).toHaveLength(1);
  });

  it("says which chat's model is on its way while its file opens, and stops once it opened or failed", async () => {
    const { store, client } = await openStone({
      agents: [CODEX],
      chats: [
        chatSeed(1, { models: [BEETLE_MODEL] }),
        chatSeed(2, { models: [{ asset: "asset_gone", name: "Gone.fbx", path: "/gone/Gone.fbx" }] }),
        chatSeed(3, { models: [BEETLE_MODEL] }),
      ],
      missing: (path) => path === "/gone/Gone.fbx",
    });
    await flush();
    const opens = holdCommand(client, "asset.open");
    store.openChat(chatSeed(1).id);
    expect(store.bringing.get()).toEqual({ chatId: chatSeed(1).id, path: BEETLE_PATH });
    store.openChat(chatSeed(3).id);
    expect(store.bringing.get()).toEqual({ chatId: chatSeed(3).id, path: BEETLE_PATH });
    expect(opens).toHaveLength(1);
    opens[0]?.release();
    await flush();
    expect(store.bringing.get()).toEqual({ chatId: null, path: null });
    expect(store.activeSession()?.state.get().summary.path).toBe(BEETLE_PATH);

    store.openChat(chatSeed(2).id);
    expect(store.bringing.get()).toEqual({ chatId: chatSeed(2).id, path: "/gone/Gone.fbx" });
    opens[1]?.release();
    await flush();
    expect(store.bringing.get()).toEqual({ chatId: null, path: null });
    expect(store.activeSession()?.state.get().summary.path).toBe(BEETLE_PATH);
  });

  it("opens a chat's model behind the tab of the chat the person went on to, and holds only the chat that asks", async () => {
    const { store, client, session } = await openStone({
      agents: [CODEX],
      chats: [chatSeed(1, { models: [BEETLE_MODEL] }), chatSeed(2)],
    });
    await flush();
    const opens = holdCommand(client, "asset.open");
    store.openChat(chatSeed(1).id);
    expect(store.bringing.get()).toEqual({ chatId: chatSeed(1).id, path: BEETLE_PATH });
    store.openChat(chatSeed(2).id);
    expect(store.bringing.get()).toEqual({ chatId: null, path: null });
    expect(store.state.get().active).toBe(session.assetId);
    opens[0]?.release();
    await flush();
    expect(store.state.get().active).toBe(session.assetId);
    expect(store.state.get().chat.id).toBe(chatSeed(2).id);
    expect(store.state.get().tabs.map((tab) => tab.kind)).toEqual(["asset", "asset"]);

    store.openChat(chatSeed(1).id);
    expect(store.activeSession()?.state.get().summary.path).toBe(BEETLE_PATH);
    expect(calls(client, "asset.open")).toHaveLength(2);
  });

  it("opens a chat's model behind the tab the person went to while it opened, also when they came back", async () => {
    const { store, client, session } = await openStone({
      agents: [CODEX],
      chats: [chatSeed(1, { models: [BEETLE_MODEL] })],
    });
    await flush();
    const empty = store.openNewTab();
    const opens = holdCommand(client, "asset.open");
    store.openChat(chatSeed(1).id);
    store.activate(session.assetId);
    expect(store.bringing.get()).toEqual({ chatId: null, path: null });
    store.activate(empty);
    opens[0]?.release();
    await flush();
    expect(store.state.get().active).toBe(empty);
    expect(store.state.get().tabs.map((tab) => tab.kind)).toEqual(["asset", "empty", "asset"]);
    expect(store.state.get().chat.id).toBe(chatSeed(1).id);
  });

  it("shows a tab the person opens again while a chat's model they moved on from is on its way", async () => {
    const { store, client, session } = await openStone({
      agents: [CODEX],
      chats: [chatSeed(1, { models: [BEETLE_MODEL] })],
    });
    await flush();
    const open = client.execute.bind(client);
    holdCommand(client, "asset.open");
    store.openChat(chatSeed(1).id);
    store.openNewTab();
    const { assetId } = await open("asset.open", { path: BEETLE_PATH });
    expect(store.state.get().active).not.toBe(assetId);
    store.activate(session.assetId);
    await open("asset.open", { path: BEETLE_PATH });
    expect(store.state.get().active).toBe(assetId);
  });

  it("brings a chat's model forward once it opens after the person went to the list and back, or asked again", async () => {
    const { store, client, session } = await openStone({
      agents: [CODEX],
      chats: [chatSeed(1, { models: [BEETLE_MODEL] }), chatSeed(2)],
    });
    await flush();
    const opens = holdCommand(client, "asset.open");
    store.openChat(chatSeed(1).id);
    store.showChatList();
    store.openChat(chatSeed(1).id);
    opens[0]?.release();
    await flush();
    expect(store.activeSession()?.state.get().summary.path).toBe(BEETLE_PATH);

    await store.closeTab(store.activeSession()?.assetId ?? "");
    store.openChat(chatSeed(2).id);
    expect(store.state.get().active).toBe(session.assetId);
    store.openChat(chatSeed(1).id);
    store.openChat(chatSeed(2).id);
    store.openChat(chatSeed(1).id);
    expect(store.bringing.get()).toEqual({ chatId: chatSeed(1).id, path: BEETLE_PATH });
    expect(opens).toHaveLength(2);
    opens[1]?.release();
    await flush();
    expect(store.activeSession()?.state.get().summary.path).toBe(BEETLE_PATH);
    expect(store.bringing.get()).toEqual({ chatId: null, path: null });
  });

  it("opens a chat's model in place of a tab without one", async () => {
    const { store, client } = await openStone({ agents: [CODEX], chats: [chatSeed(1, { models: [BEETLE_MODEL] })] });
    await flush();
    const empty = store.openNewTab();
    store.openChat(chatSeed(1).id);
    await flush();
    expect(calls(client, "asset.open").at(-1)).toEqual({ path: BEETLE_PATH });
    expect(store.state.get().tabs.map((tab) => tab.kind)).toEqual(["asset", "asset"]);
    expect(store.state.get().tabs.some((tab) => tab.id === empty)).toBe(false);
    expect(store.activeSession()?.state.get().summary.path).toBe(BEETLE_PATH);
  });

  it("sends from a tab without a model with no model and no comments, and adds no model line", async () => {
    const { store, client, session } = await openStone({ agents: [CODEX] });
    expect(await store.currentChat().send(modelOf(store, session.assetId), "Wider shoulders")).toBe(true);
    await flush();
    store.openNewTab();
    expect(await store.currentChat().send(null, "Which models did we change?", "now", ["c7"])).toBe(true);
    await flush();
    expect(calls(client, "chat.send").at(-1)).toMatchObject({ assetId: null, text: "Which models did we change?" });
    const items = store.currentChat().state.get().chat?.items ?? [];
    expect(items.map((item) => item.kind)).toEqual(["model", "user", "user"]);
    expect(items[2]).toMatchObject({ comments: [] });
    expect(items[2]).not.toHaveProperty("asset");
    expect(session.state.get().review?.queue).toEqual([]);
  });
});

describe("the agent chat", () => {
  it("starts hidden in a window too narrow to show it beside the model", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(max-width: 760px)", media: query }));
    try {
      expect(setup().store.state.get().chatOpen).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(setup().store.state.get().chatOpen).toBe(true);
  });
});

describe("continuing an earlier review", () => {
  const earlier = STONE_RESONATOR_PATH.replace("StoneResonator.fbx", "StoneStriker.fbx");
  const candidate = {
    path: earlier,
    comments: 3,
    lastLoadedAt: "2026-10-08T14:00:00.000Z",
    match: "structure" as const,
  };

  it("shows one short toast naming the earlier file when the core continues a review by itself", async () => {
    const { client, store, session, timers } = await openStone();
    const renamed = STONE_RESONATOR_PATH.replace("StoneResonator.fbx", "Resonator.fbx");
    client.simulateRename(session.assetId, renamed);
    await flush();
    expect(session.state.get().summary).toMatchObject({ path: renamed, name: "Resonator.fbx" });
    expect(store.state.get().toast).toMatchObject({
      message: "Continued the review of StoneResonator.fbx",
      kind: "info",
    });
    timers.advance(3200);
    expect(store.state.get().toast).toBeNull();
  });

  it("keeps an offer until it is taken, which moves the review without a toast", async () => {
    const { client, store, session, timers } = await openStone();
    client.simulateOffer(session.assetId, candidate);
    await flush();
    expect(session.state.get().offer).toEqual(candidate);
    timers.advance(60_000);
    expect(session.state.get().offer).toEqual(candidate);

    await session.continueReview();
    await flush();
    expect(client.calls.find((call) => call.name === "review.relink")?.input).toEqual({
      assetId: session.assetId,
      from: earlier,
    });
    expect(session.state.get().offer).toBeNull();
    expect(store.state.get().toast).toBeNull();
  });

  it("moves the review once when Continue is pressed twice", async () => {
    const { client, store, session } = await openStone();
    client.simulateOffer(session.assetId, candidate);
    await flush();
    await Promise.all([session.continueReview(), session.continueReview()]);
    expect(client.calls.filter((call) => call.name === "review.relink")).toHaveLength(1);
    expect(session.state.get().offer).toBeNull();
    expect(store.state.get().toast).toBeNull();
  });

  it("shows the offer a tab's asset already has when the tab opens", async () => {
    const { client, store, session } = await openStone();
    client.simulateOffer(session.assetId, candidate);
    await flush();
    store.releaseAsset(session.assetId);
    store.showAsset({ assetId: session.assetId });
    await flush();
    expect(store.session(session.assetId)?.state.get().offer).toEqual(candidate);
  });

  it("remembers a dismissal in the tab's view state, so the tab asks only once", async () => {
    const { client, store, session } = await openStone();
    client.simulateOffer(session.assetId, candidate);
    await flush();
    session.dismissOffer();
    await flush();
    expect(session.state.get().offer).toBeNull();
    const report = client.calls.filter((call) => call.name === "view.reportState").at(-1);
    expect(report?.input).toMatchObject({ state: { relinkOfferDismissed: true } });

    client.simulateOffer(session.assetId, candidate);
    await session.refresh();
    await flush();
    expect(session.state.get().offer).toBeNull();

    const released = store.releaseAsset(session.assetId);
    await client.execute("view.reportState", { assetId: session.assetId, state: released ?? fail() });
    store.showAsset({ assetId: session.assetId });
    await flush();
    expect(store.session(session.assetId)?.state.get().offer).toBeNull();
  });
});

function fail(): never {
  throw new Error("The tab had no view to release.");
}
