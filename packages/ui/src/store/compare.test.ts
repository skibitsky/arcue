import type { ChangeCause, ChangeEntry, ReviewFile } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import { fakeScene, STONE_RESONATOR } from "../../dev/sample-data";
import { flush, ManualTimers, openStone, TestViewport } from "../test-helpers";
import { ChangeList } from "./changes";
import { changeTitle, previousVersion, versionChoices, versionExportedAt, versionNames, versionTitle } from "./compare";

async function twoVersions() {
  const context = await openStone();
  const { client, session, assetId } = context;
  const first = session.state.get().version;
  await client.simulateExport(assetId, { scene: fakeScene(STONE_RESONATOR) });
  await flush();
  const shown = session.state.get().version;
  if (!first || !shown || first === shown) throw new Error("A second version loaded.");
  return { ...context, first, shown };
}

function review(versions: { id: string; at: string }[], rounds: { number: number; version: string }[] = []) {
  return {
    versions: versions.map(({ id, at }) => ({ id, fileModifiedAt: at })),
    rounds,
  } as unknown as ReviewFile;
}

describe("comparing versions", () => {
  it("uses the last rendered version and its frame rate when Send races a reload", async () => {
    const { client, viewport, session, assetId } = await openStone();
    session.setFrame(12);
    const original = session.comparisonStart();
    expect(original?.frame).toBe(12);
    const loading = Promise.withResolvers<void>();
    const setScene = viewport.setScene.bind(viewport);
    viewport.setScene = async (scene) => {
      await loading.promise;
      await setScene(scene);
    };
    const next = fakeScene(STONE_RESONATOR);
    for (const clip of next.clips) clip.fps *= 2;
    await client.simulateExport(assetId, { scene: next });
    await flush();
    expect(session.state.get().version).not.toBe(original?.version);
    expect(session.comparisonStart()).toEqual(original);
    loading.resolve();
    await flush();
    expect(session.comparisonStart()?.version).toBe(session.state.get().version);
  });

  it("renders two different scenes with the saved camera and pose, independent of the current playhead", async () => {
    const { client, session, viewport, assetId, first, shown } = await twoVersions();
    const camera = { ...viewport.getCamera(), fov: 47 };
    const at = { clip: "Armature|Charge", frame: 12, camera };
    session.setClip(null);
    const result = await client.execute("view.compareFrames", { assetId, from: first, to: shown, ...at });
    expect(result).toMatchObject({
      from: first,
      to: shown,
      ...at,
      before: expect.any(Uint8Array),
      after: expect.any(Uint8Array),
    });
    expect(session.currentFrame()).toBe(12);
    expect(viewport.getCamera()).toEqual(camera);
    expect(viewport.screenshots).toHaveLength(2);
    const shot = { time: { kind: "frame", clip: at.clip, frame: 12 }, camera, neutral: true, ghosts: null };
    expect(viewport.screenshots).toMatchObject([{ ...shot, earlier: viewport.compared }, shot]);
    expect(viewport.screenshots[1]).not.toHaveProperty("earlier");
  });

  it.each(["comparison", "export", "frame", "camera"])(
    "rejects images superseded during encoding by another %s",
    async (change) => {
      const { client, session, viewport, assetId, first, shown } = await twoVersions();
      const started = Promise.withResolvers<void>();
      const done = Promise.withResolvers<void>();
      viewport.screenshot = async () => {
        started.resolve();
        await done.promise;
        return Uint8Array.of(1);
      };
      const pending = client.execute("view.compareFrames", {
        assetId,
        from: first,
        to: shown,
        clip: "Armature|Charge",
        frame: 12,
        camera: viewport.getCamera(),
      });
      await started.promise;
      if (change === "comparison") await session.compare(null);
      if (change === "export") await client.simulateExport(assetId);
      if (change === "frame") session.setFrame(13);
      if (change === "camera") session.setCamera({ ...viewport.getCamera(), fov: 47 }, false);
      await flush();
      done.resolve();
      await expect(pending).rejects.toMatchObject({ code: "conflict" });
    },
  );

  it("does not render a different version or silently clamp a missing frame", async () => {
    const { client, viewport, assetId, first, shown } = await twoVersions();
    const pair = { assetId, from: first, to: shown, clip: "Armature|Charge", frame: 12, camera: viewport.getCamera() };
    await expect(client.execute("view.compareFrames", { ...pair, to: "stale" })).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(client.execute("view.compareFrames", { ...pair, frame: 9999 })).rejects.toMatchObject({
      code: "invalid-input",
    });
    expect(viewport.screenshots).toEqual([]);
  });

  it("shows an earlier version beside the one on screen through its view command, with the heatmap on", async () => {
    const { client, session, viewport, assetId, first, shown } = await twoVersions();
    expect(session.state.get().summary.earlierVersions).toEqual([first]);
    await client.execute("view.compare", { assetId, version: first });
    await flush();
    expect(viewport.compared).not.toBeNull();
    expect(viewport.heatmap).toMatchObject({ diff: { from: first, to: shown }, newer: session.state.get().scene });
    expect(viewport.heatmap?.older).toBe(viewport.compared);
    expect(viewport.getLayout()).toMatchObject({ compared: 0, focused: 1, panes: { split: "columns" } });
    expect(session.state.get()).toMatchObject({
      compare: { version: first, heatmap: true },
      layout: null,
      paneCount: 2,
      diff: { from: first, to: shown },
    });

    await client.execute("view.compare", { assetId, version: first, heatmap: false });
    expect(viewport.heatmap).toBeNull();
    await client.execute("view.compare", { assetId, version: null });
    expect(viewport.compared).toBeNull();
    expect(session.state.get()).toMatchObject({ compare: null, diff: null, layout: "single", paneCount: 1 });
  });

  it("waits for the version the core just loaded before comparing the one before it", async () => {
    const { client, session, assetId } = await openStone();
    const first = session.state.get().version;
    await client.simulateExport(assetId, { scene: fakeScene(STONE_RESONATOR) });
    await client.execute("view.compare", { assetId, version: first });
    expect(session.state.get().compare?.version).toBe(first);
    expect(session.state.get().version).not.toBe(first);
  });

  it("refuses the version on screen and one the core no longer holds", async () => {
    const { client, assetId, shown, viewport } = await twoVersions();
    await expect(client.execute("view.compare", { assetId, version: shown })).rejects.toThrow(/on screen/);
    await expect(client.execute("view.compare", { assetId, version: "0123abc" })).rejects.toThrow();
    expect(viewport.compared).toBeNull();
  });

  it("ends with any other layout, a split or a closed view", async () => {
    const { session, viewport, first } = await twoVersions();
    await session.compare(first);
    session.setLayout("quad");
    expect(viewport.compared).toBeNull();
    expect(session.state.get()).toMatchObject({ compare: null, layout: "quad", paneCount: 4 });

    session.setLayout("single");
    await session.compare(first);
    expect(session.split("right")).toBe(true);
    expect(viewport.compared).toBeNull();
    expect(session.state.get()).toMatchObject({ compare: null, paneCount: 2 });

    session.setLayout("single");
    await session.compare(first);
    expect(session.closePane()).toBe(true);
    expect(session.state.get()).toMatchObject({ compare: null, layout: "single", paneCount: 1 });
  });

  it("keeps the compared version as new versions load, and reads it back once the core no longer holds it", async () => {
    const { client, session, viewport, assetId, first } = await twoVersions();
    await session.compare(first);
    await client.simulateExport(assetId);
    await flush();
    expect(session.state.get().compare?.version).toBe(first);
    expect(session.state.get().diff).toMatchObject({ from: first, to: session.state.get().version });
    await client.simulateExport(assetId);
    await client.simulateExport(assetId);
    await flush();
    expect(session.state.get().summary.earlierVersions).not.toContain(first);
    expect(session.state.get().compare?.version).toBe(first);
    expect(viewport.compared).not.toBeNull();
    await session.compare(null);
    await session.compare(first);
    expect(session.state.get().diff).toMatchObject({ from: first, to: session.state.get().version });
  });

  it("compares with the version before the latest change from the toolbar's button, and stops", async () => {
    const { client, session, assetId, first, shown } = await twoVersions();
    await client.simulateExport(assetId, { cause: chatCause("Make the horns longer") });
    await flush();
    session.changes.apply(null);
    session.toggleCompare();
    expect(session.state.get().comparing).toBe("");
    await flush();
    expect(session.state.get().compare?.version).toBe(shown);
    expect(session.state.get().comparing).toBeNull();
    session.toggleCompare();
    await flush();
    expect(session.state.get().compare).toBeNull();
    await session.compare(first);
    expect(session.state.get().compare?.version).toBe(first);
  });

  it("lists every version the changes name to compare with, newest first, and older ones as they load", async () => {
    const { client, session, assetId, first, shown } = await twoVersions();
    for (let index = 0; index < 20; index++) await client.simulateExport(assetId);
    await flush();
    expect(session.changes.state.get().entries).toHaveLength(22);
    const changes = new ChangeList(assetId, () => client, new ManualTimers().setTimer);
    await changes.load();
    expect(changes.state.get().entries).toHaveLength(16);
    expect(changes.state.get().earlier).not.toBeNull();
    const now = session.state.get().version;
    const listed = () =>
      versionChoices(changes.state.get().entries, now, [], null, undefined, null).map((choice) => choice.version);
    expect(listed()).toHaveLength(15);
    expect(listed()).not.toContain(now);
    await changes.more();
    expect(changes.state.get().earlier).toBeNull();
    expect(listed().slice(-2)).toEqual([shown, first]);
  });
  it("saves the comparison with the tab instead of the split, and shows it again while the core holds the version", async () => {
    const { client, store, session, viewport, timers, assetId, first } = await twoVersions();
    await session.compare(first);
    session.setHeatmap(false);
    timers.advance(400);
    await flush();
    const reported = client.calls.filter((call) => call.name === "view.reportState").at(-1);
    expect(reported?.input).toMatchObject({ state: { compare: { version: first, heatmap: false } } });
    expect(reported?.input).not.toHaveProperty("state.split");
    expect(viewport.compared).not.toBeNull();

    const saved = store.releaseAsset(assetId);
    expect(saved?.compare).toEqual({ version: first, heatmap: false });
    await client.execute("asset.open", { path: session.state.get().summary.path });
    const again = store.session(assetId);
    if (!again) throw new Error("The tab came back.");
    const shown = new TestViewport();
    again.attachViewport(shown);
    await flush();
    expect(again.state.get().compare).toEqual({ version: first, heatmap: false });
    expect(shown.compared).not.toBeNull();
    expect(shown.heatmap).toBeNull();
    again.setHeatmap(true);
    expect(shown.heatmap?.older).toBe(shown.compared);
  });
});

describe("version names", () => {
  it("names versions by export time, with seconds or the id only where they would read the same", () => {
    const file = review([
      { id: "aaaaaaa1", at: "2026-12-10T14:02:05" },
      { id: "bbbbbbb1", at: "2026-12-10T14:02:40" },
      { id: "ccccccc1", at: "2026-12-10T14:20:00" },
      { id: "ddddddd1", at: "2026-12-10T15:00:00" },
      { id: "eeeeeee1", at: "2026-12-10T15:00:00" },
    ]);
    const ids = ["aaaaaaa1", "bbbbbbb1", "ccccccc1", "ddddddd1", "eeeeeee1", "fffffff123"];
    const names = versionNames(ids, undefined, file);
    expect([...names.values()]).toEqual([
      "14:02:05",
      "14:02:40",
      "14:20",
      "15:00:00 ddddddd",
      "15:00:00 eeeeeee",
      "fffffff",
    ]);
  });

  it("names a version by the time the core read as it last loaded, over the review's first record", () => {
    const file = review([
      { id: "aaaaaaa1", at: "2026-12-10T14:02:05" },
      { id: "bbbbbbb1", at: "2026-12-10T14:20:00" },
    ]);
    const names = versionNames(["aaaaaaa1", "bbbbbbb1"], { aaaaaaa1: "2026-12-10T14:30:00" }, file);
    expect([...names.values()]).toEqual(["14:30", "14:20"]);
    expect(versionExportedAt("bbbbbbb1", { aaaaaaa1: "2026-12-10T14:30:00" }, file)).toBe("2026-12-10T14:20:00");
    expect(versionExportedAt("ccccccc1", undefined, file)).toBeNull();
  });

  it("names a change by the first line of its message, its comments, or where it came from", () => {
    expect(changeTitle({ kind: "opened" })).toBe("Original");
    expect(changeTitle({ kind: "outside" })).toBe("Edited outside Arcue");
    expect(changeTitle({ kind: "arcue" })).toBe("Changed in Arcue");
    expect(changeTitle(chatCause("\n  Make the horns longer \nand sharper"))).toBe("Make the horns longer");
    expect(changeTitle({ ...chatCause(""), comments: ["c1", "c2"] })).toBe("2 comments");
  });
});

function chatCause(text: string): Extract<ChangeCause, { kind: "chat" }> {
  return {
    kind: "chat",
    chat: "chat_01jfz2hq7m8vxk3r5t9wbcdefg",
    message: "m1",
    text,
    comments: [],
    provider: "codex",
  };
}

function change(id: number, from: string | null, to: string, cause: ChangeCause, shows = { from: true, to: true }) {
  return {
    id: `change_${String(id).padStart(26, "0")}`,
    at: `2026-12-15T10:0${id}:00.000Z`,
    from,
    to,
    files: [{ file: "Hero.fbx", sha256: "0".repeat(64), size: 1 }],
    cause,
    shows,
  } satisfies ChangeEntry;
}

describe("versions from changes", () => {
  const original = change(1, null, "v1", { kind: "opened" }, { from: false, to: true });
  const outside = change(2, "v1", "v2", { kind: "outside" });
  const chat = change(3, "v2", "v3", chatCause("Longer horns"));
  const back = change(4, "v3", "v1", chatCause("Undo that"));

  it("compares first with the version before the latest change, else the newest one Arcue can show", () => {
    expect(previousVersion([chat, outside, original], "v3", [])).toBe("v2");
    expect(previousVersion([{ ...chat, shows: { from: false, to: true } }, outside, original], "v3", [])).toBe("v2");
    expect(previousVersion([chat, outside, original], "v9", [])).toBe("v3");
    expect(previousVersion([], "v3", ["v2", "v3"])).toBe("v2");
    expect(previousVersion([original], "v1", [])).toBeNull();
    expect(previousVersion([chat, outside, original], null, ["v2"])).toBeNull();
    const copyGone = [
      { ...chat, shows: { from: false, to: true } },
      { ...outside, shows: { from: true, to: false } },
    ];
    expect(previousVersion([...copyGone, original], "v3", ["v2"])).toBe("v2");
    expect(previousVersion([...copyGone, original], "v3", [])).toBe("v1");
  });

  it("offers each version once, named after its newest change, then held versions by export time", () => {
    const file = review([{ id: "v0", at: "2026-12-15T09:00:00" }]);
    const choices = versionChoices([back, chat, outside, original], "v1", ["v0"], null, undefined, file);
    expect(choices.map((choice) => [choice.version, choice.title])).toEqual([
      ["v3", "Longer horns"],
      ["v2", "Edited outside Arcue"],
      ["v0", "Exported 09:00"],
    ]);
    const gone = versionChoices([{ ...chat, shows: { from: true, to: false } }], "v4", [], null, undefined, null);
    expect(gone[0]?.available).toBe(false);
    expect(versionTitle("v2", [chat, outside], undefined, null)).toBe("Edited outside Arcue");
  });
});
