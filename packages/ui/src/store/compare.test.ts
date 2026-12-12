import type { ReviewFile } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import { fakeScene, STONE_RESONATOR } from "../../dev/sample-data";
import { flush, openStone, TestViewport } from "../test-helpers";
import { roundAt, versionExportedAt, versionNames } from "./compare";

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

  it("keeps the compared version as new versions load and ends when the core lets it go", async () => {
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
    expect(session.state.get().compare).toBeNull();
    expect(viewport.compared).toBeNull();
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

  it("finds the latest round sent at a version", () => {
    const file = review(
      [],
      [
        { number: 1, version: "a" },
        { number: 3, version: "a" },
        { number: 2, version: "b" },
      ],
    );
    expect(roundAt("a", file)).toBe(3);
    expect(roundAt("c", file)).toBeNull();
  });
});
