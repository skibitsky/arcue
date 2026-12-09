import { describe, expect, it } from "vitest";
import { STONE_RESONATOR_PATH } from "../../dev/sample-data";
import { setup } from "../test-helpers";

const OTHER_PATH = "/work/iza/Props/Crate.fbx";

describe("opening tabs", () => {
  it("shows a tab named after the file at once, which the asset's tab replaces when the core shows the file", async () => {
    const { client, store } = setup();
    const opening = store.beginOpening(STONE_RESONATOR_PATH);
    if (!opening) throw new Error("No opening tab.");
    expect(store.state.get()).toMatchObject({ tabs: [{ kind: "opening", id: opening.id }], active: opening.id });
    expect(opening.name).toBe("StoneResonator.fbx");
    opening.setProgress(0.4);
    expect(opening.state.get().progress).toBe(0.4);

    const { assetId } = await client.execute("asset.open", { path: STONE_RESONATOR_PATH });

    expect(store.state.get()).toMatchObject({ tabs: [{ kind: "asset", id: assetId }], active: assetId });
    expect(store.session(assetId)?.state.get().summary.path).toBe(STONE_RESONATOR_PATH);
    expect(store.openingTab(opening.id)).toBeNull();
    expect(store.openedSince(assetId)).toBe(opening.startedAt);
    expect(store.tabKey(assetId)).toBe(opening.id);
    opening.end();
    expect(store.state.get().tabs).toEqual([{ kind: "asset", id: assetId }]);
  });

  it("takes the place of the active empty tab, and keeps the tab the person moved to when the file opens", async () => {
    const { client, store } = setup();
    const { assetId: first } = await client.execute("asset.open", { path: OTHER_PATH });
    const empty = store.openNewTab();
    const opening = store.beginOpening(STONE_RESONATOR_PATH);
    if (!opening) throw new Error("No opening tab.");
    expect(store.state.get().tabs).toEqual([
      { kind: "asset", id: first },
      { kind: "opening", id: opening.id },
    ]);
    expect(opening.replaced).toBe(empty);

    store.activate(first);
    const { assetId } = await client.execute("asset.open", { path: STONE_RESONATOR_PATH });

    expect(store.state.get()).toMatchObject({
      tabs: [
        { kind: "asset", id: first },
        { kind: "asset", id: assetId },
      ],
      active: first,
    });
  });

  it("puts back the empty tab it replaced when the file does not open", async () => {
    const { store } = setup();
    const empty = store.openNewTab();
    const opening = store.beginOpening(STONE_RESONATOR_PATH);
    opening?.end();
    expect(store.state.get()).toMatchObject({ tabs: [{ kind: "empty", id: empty }], active: empty });

    await store.closeTab(empty);
    store.beginOpening(STONE_RESONATOR_PATH)?.end();
    expect(store.state.get()).toMatchObject({ tabs: [], active: null });
  });

  it("closes like any tab, and tells the host not to open the file", async () => {
    const { store } = setup();
    store.openNewTab();
    const opening = store.beginOpening(STONE_RESONATOR_PATH);
    if (!opening) throw new Error("No opening tab.");

    await store.closeTab(opening.id);

    expect(opening.cancelled).toBe(true);
    expect(store.state.get()).toMatchObject({ tabs: [], active: null });
    opening.end();
    expect(store.state.get().tabs).toEqual([]);
  });

  it("gives no tab to an asset whose opening tab was closed while the core opened it, and keeps focus", async () => {
    const { client, store } = setup();
    const { assetId: first } = await client.execute("asset.open", { path: OTHER_PATH });
    const opening = store.beginOpening(STONE_RESONATOR_PATH);
    await store.closeTab(opening?.id ?? "");

    const { assetId } = await client.execute("asset.open", { path: STONE_RESONATOR_PATH });

    expect(store.state.get()).toMatchObject({ tabs: [{ kind: "asset", id: first }], active: first });
    expect(store.session(assetId)).not.toBeNull();
    opening?.end();
    expect(store.beginOpening(STONE_RESONATOR_PATH)).toBeNull();
  });

  it("opens the file in a new opening tab when the person clicks it again after closing one", async () => {
    const { client, store } = setup();
    const closed = store.beginOpening(STONE_RESONATOR_PATH);
    await store.closeTab(closed?.id ?? "");
    const again = store.beginOpening(STONE_RESONATOR_PATH);
    expect(again).not.toBe(closed);

    const { assetId } = await client.execute("asset.open", { path: STONE_RESONATOR_PATH });

    expect(store.state.get()).toMatchObject({ tabs: [{ kind: "asset", id: assetId }], active: assetId });
    expect(store.tabKey(assetId)).toBe(again?.id);
  });

  it("focuses the tab already opening the file, and makes none for a file a tab shows", async () => {
    const { client, store } = setup();
    const opening = store.beginOpening(STONE_RESONATOR_PATH);
    store.openNewTab();
    expect(store.beginOpening(STONE_RESONATOR_PATH)).toBe(opening);
    expect(store.state.get().active).toBe(opening?.id);

    await client.execute("asset.open", { path: STONE_RESONATOR_PATH });
    expect(store.beginOpening(STONE_RESONATOR_PATH)).toBeNull();
  });

  it("names a new asset's tab from the path the core sends with it", () => {
    const { store } = setup();
    store.showAsset({ assetId: "a9", path: OTHER_PATH });
    expect(store.session("a9")?.state.get().summary).toMatchObject({ path: OTHER_PATH, name: "Crate.fbx" });
    expect(store.openedSince("a9")).toBeNull();
  });
});
