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
    expect(session.state.get().layout).toBe("quad");
    expect(viewport.panes.layout).toBe("quad");
    viewport.focusPane(3);
    session.setCamera(FRONT, false);
    timers.advance(400);
    await flush();
    const reported = client.calls.filter((call) => call.name === "view.reportState").at(-1);
    expect(reported?.input).toMatchObject({ state: { camera: FRONT, split: { layout: "quad", focused: 3 } } });
    const layout = viewport.getLayout();

    const saved = store.releaseAsset(assetId);
    expect(saved?.split).toEqual({ layout: layout.layout, cameras: layout.cameras, focused: layout.focused });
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
      state: { ...saved, camera: FRONT, split: { ...saved.split, cameras: [saved.camera], focused: 1 } },
    });
    await client.execute("asset.open", { path: session.state.get().summary.path });
    const again = store.session(assetId);
    if (!again) throw new Error("The tab came back.");
    const shown = new TestViewport();
    again.attachViewport(shown);
    await flush();
    expect(shown.getLayout()).toMatchObject({ layout: "columns", focused: 1 });
    expect(shown.getCamera()).toEqual(FRONT);
  });

  it("reports moved dividers and restores them, and leaves even ones out", async () => {
    const { client, store, session, viewport, timers, assetId } = await openStone();
    session.setLayout("quad");
    expect(session.viewState()?.split?.dividers).toBeUndefined();
    viewport.panes.dividers = { x: 0.4, y: 0.6 };
    viewport.emit("dividersChange", { dividers: { x: 0.4, y: 0.6 } });
    timers.advance(400);
    await flush();
    const reported = client.calls.filter((call) => call.name === "view.reportState").at(-1);
    expect(reported?.input).toMatchObject({ state: { split: { dividers: { x: 0.4, y: 0.6 } } } });

    store.releaseAsset(assetId);
    await client.execute("asset.open", { path: session.state.get().summary.path });
    const again = store.session(assetId);
    if (!again) throw new Error("The tab came back.");
    const shown = new TestViewport();
    again.attachViewport(shown);
    await flush();
    expect(shown.getLayout().dividers).toEqual({ x: 0.4, y: 0.6 });
  });

  it("focuses the pane a command names, in a new layout or the one shown", async () => {
    const { client, session, viewport, assetId } = await openStone();
    await client.execute("view.setLayout", { assetId, layout: "quad", focused: 2 });
    expect(viewport.getLayout()).toMatchObject({ layout: "quad", focused: 2 });
    await client.execute("view.setLayout", { assetId, layout: "quad", focused: 0 });
    expect(viewport.getLayout()).toMatchObject({ layout: "quad", focused: 0 });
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
