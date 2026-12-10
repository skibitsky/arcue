import type { CameraAnchor } from "@arcue/scene";
import { describe, expect, it } from "vitest";
import { flush, openStone, POINT, TestViewport } from "../test-helpers";

const LEFT_ABOVE: CameraAnchor = { position: [-4, 4, 4], target: [0, 1, 0], up: [0, 1, 0], fov: 30 };
const RIGHT_BELOW: CameraAnchor = { position: [4, -2, 4], target: [0, 1, 0], up: [0, 1, 0], fov: 30 };

function direction(camera: CameraAnchor): number[] {
  const offset = camera.position.map((value, axis) => value - (camera.target[axis] ?? 0));
  const length = Math.hypot(...offset);
  return offset.map((value) => Number((value / length).toFixed(6)));
}

const FRONT: CameraAnchor = {
  position: [0, 1, 6],
  target: [0, 1, 0],
  up: [0, 1, 0],
  fov: 30,
  projection: "orthographic",
};

describe("split view", () => {
  it("splits the view through its view command, reports the panes and restores them when the tab comes back", async () => {
    const { client, store, session, viewport, timers, assetId } = await openStone();
    await client.execute("view.setLayout", { assetId, layout: "quad" });
    expect(session.state.get()).toMatchObject({ layout: "quad", paneCount: 4 });
    viewport.focusPane(3);
    session.setCamera(FRONT, false);
    timers.advance(400);
    await flush();
    const reported = client.calls.filter((call) => call.name === "view.reportState").at(-1);
    expect(reported?.input).toMatchObject({
      state: { camera: FRONT, split: { panes: { split: "rows" }, focused: 3 } },
    });
    const layout = viewport.getLayout();

    const saved = store.releaseAsset(assetId);
    expect(saved?.split).toEqual({ panes: layout.panes, focused: layout.focused });
    await client.execute("asset.open", { path: session.state.get().summary.path });
    const again = store.session(assetId);
    if (!again) throw new Error("The tab came back.");
    const shown = new TestViewport();
    again.attachViewport(shown);
    await flush();
    expect(again.state.get().layout).toBe("quad");
    expect(shown.getLayout()).toEqual(layout);
    expect(shown.getCamera()).toEqual(FRONT);
  });

  it("takes a comment's camera and screenshot shape from the focused pane", async () => {
    const { client, session, viewport } = await openStone();
    session.setLayout("columns");
    viewport.focusPane(1);
    session.setCamera(FRONT, false);
    viewport.emit("pinPlaced", { anchor: POINT });
    session.setBoxText("Lean the head forward.");
    await session.submitBox();
    await flush();
    const create = client.calls.find((call) => call.name === "comment.create");
    expect(create?.input).toMatchObject({ camera: FRONT });
    const shot = viewport.screenshots.at(-1);
    expect(shot && shot.height / shot.width).toBeCloseTo(1.5, 2);
  });

  it("restores the saved camera in the focused pane, whatever the saved panes hold", async () => {
    const { client, store, session, assetId } = await openStone();
    session.setLayout("columns");
    const saved = store.releaseAsset(assetId);
    if (!saved?.split) throw new Error("The tab had a split view.");
    await client.execute("view.reportState", {
      assetId,
      state: { ...saved, camera: FRONT, split: { ...saved.split, focused: 1 } },
    });
    await client.execute("asset.open", { path: session.state.get().summary.path });
    const again = store.session(assetId);
    if (!again) throw new Error("The tab came back.");
    const shown = new TestViewport();
    again.attachViewport(shown);
    await flush();
    expect(shown.getLayout()).toMatchObject({ panes: { split: "columns" }, focused: 1 });
    expect(again.state.get().layout).toBe("columns");
    expect(shown.getCamera()).toEqual(FRONT);
  });

  it("reports moved lines and restores them", async () => {
    const { client, store, session, viewport, timers, assetId } = await openStone();
    session.setLayout("quad");
    const split = viewport.getLayout().panes;
    if (!("split" in split)) throw new Error("No split.");
    split.share = 0.6;
    viewport.setPanes(split, { focused: 1 });
    viewport.emit("dividersChange", {});
    timers.advance(400);
    await flush();
    const reported = client.calls.filter((call) => call.name === "view.reportState").at(-1);
    expect(reported?.input).toMatchObject({ state: { split: { panes: { split: "rows", share: 0.6 } } } });

    store.releaseAsset(assetId);
    await client.execute("asset.open", { path: session.state.get().summary.path });
    const again = store.session(assetId);
    if (!again) throw new Error("The tab came back.");
    const shown = new TestViewport();
    again.attachViewport(shown);
    await flush();
    expect(shown.getLayout().panes).toMatchObject({ split: "rows", share: 0.6 });
  });

  it("gives a new view of the tab the panes and cameras of the last one once it shows the model", async () => {
    const { session } = await openStone();
    const first = new TestViewport();
    const detach = session.attachViewport(first);
    await flush();
    session.split("right");
    session.setCamera(FRONT, false);
    const panes = first.getLayout();
    detach();
    const next = new TestViewport();
    session.attachViewport(next);
    await flush();
    expect(next.getLayout()).toEqual(panes);
    expect(session.state.get()).toMatchObject({ layout: "columns", paneCount: 2 });
  });

  it("splits and closes panes through the view commands, and refuses what it cannot do", async () => {
    const { client, session, viewport, assetId } = await openStone();
    await client.execute("view.split", { assetId, direction: "right" });
    await client.execute("view.split", { assetId, direction: "down", pane: 0 });
    expect(viewport.getLayout()).toMatchObject({
      panes: { split: "columns", first: { split: "rows" } },
      focused: 1,
    });
    expect(session.state.get()).toMatchObject({ layout: null, paneCount: 3 });
    await expect(client.execute("view.split", { assetId, direction: "down", pane: 3 })).rejects.toMatchObject({
      code: "invalid-input",
    });
    await expect(client.execute("view.split", { assetId, direction: "down", pane: 1 })).rejects.toMatchObject({
      code: "unavailable",
    });
    await client.execute("view.closePane", { assetId, pane: 2 });
    await client.execute("view.closePane", { assetId });
    expect(session.state.get()).toMatchObject({ layout: "single", paneCount: 1 });
    await expect(client.execute("view.closePane", { assetId })).rejects.toMatchObject({ code: "invalid-input" });
  });

  it("keeps each pane's free view in its place when panes come and go", async () => {
    const { session, viewport } = await openStone();
    session.setCamera(LEFT_ABOVE, false);
    session.viewFrom("front");
    session.split("right", 0);
    viewport.focusPane(1);
    session.setCamera(RIGHT_BELOW, false);
    session.viewFrom("top");
    session.split("down", 0);
    session.closePane(1);
    viewport.focusPane(1);
    session.viewFree();
    expect(direction(viewport.getCamera())).toEqual(direction(RIGHT_BELOW));
    viewport.focusPane(0);
    session.viewFree();
    expect(direction(viewport.getCamera())).toEqual(direction(LEFT_ABOVE));
  });

  it("keeps a later pane's free view when an earlier pane without one closes", async () => {
    const { session, viewport } = await openStone();
    session.setLayout("quad");
    viewport.focusPane(3);
    session.setCamera(RIGHT_BELOW, false);
    session.viewFrom("top");
    session.closePane(0);
    viewport.focusPane(2);
    session.viewFree();
    expect(direction(viewport.getCamera())).toEqual(direction(RIGHT_BELOW));
  });

  it("focuses the pane a command names, in a new layout or the one shown", async () => {
    const { client, session, viewport, assetId } = await openStone();
    await client.execute("view.setLayout", { assetId, layout: "quad", focused: 2 });
    expect(viewport.getLayout().focused).toBe(2);
    expect(session.state.get().layout).toBe("quad");
    await client.execute("view.setLayout", { assetId, layout: "quad", focused: 0 });
    expect(viewport.getLayout().focused).toBe(0);
    await expect(client.execute("view.setLayout", { assetId, layout: "columns", focused: 2 })).rejects.toMatchObject({
      code: "invalid-input",
    });
    expect(session.state.get().layout).toBe("quad");
  });

  it("goes back to the free view each pane last had", async () => {
    const { session, viewport } = await openStone();
    session.setLayout("columns");
    session.setCamera(LEFT_ABOVE, false);
    session.viewFrom("front");
    viewport.focusPane(1);
    session.setCamera(RIGHT_BELOW, false);
    session.viewFrom("top");
    session.viewFree();
    expect(direction(viewport.getCamera())).toEqual(direction(RIGHT_BELOW));
    viewport.focusPane(0);
    session.viewFree();
    expect(direction(viewport.getCamera())).toEqual(direction(LEFT_ABOVE));
  });

  it("refuses a layout before the view shows the model", async () => {
    const { client, session, assetId } = await openStone();
    session.state.patch({ viewportReady: false });
    await expect(client.execute("view.setLayout", { assetId, layout: "columns" })).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(session.state.get().layout).toBe("single");
  });
});
