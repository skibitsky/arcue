// @vitest-environment jsdom
import type { CameraAnchor } from "@arcue/scene";
import { OrthographicCamera, PerspectiveCamera, Vector3 } from "three";
import { afterEach, describe, expect, it } from "vitest";
import { CameraRig } from "./camera-rig";

const WIDTH = 400;
const HEIGHT = 300;

const front: CameraAnchor = {
  position: [0, 1, 5],
  target: [0, 1, 0],
  up: [0, 1, 0],
  fov: 30,
  projection: "orthographic",
};

const rigs: CameraRig[] = [];

function makeRig(): CameraRig {
  const element = document.createElement("div");
  element.getBoundingClientRect = () => new DOMRect(0, 0, WIDTH, HEIGHT);
  document.body.append(element);
  const rig = new CameraRig(element, () => {});
  rig.setAspect(WIDTH / HEIGHT);
  rig.setModelSize(2);
  rigs.push(rig);
  return rig;
}

afterEach(() => {
  for (const rig of rigs.splice(0)) rig.dispose();
  document.body.replaceChildren();
});

/** Where a point shows in the view, in normalized device coordinates. */
function onScreen(rig: CameraRig, point: Vector3): [number, number] {
  const view = rig.view;
  view.updateMatrixWorld();
  const projected = point.clone().project(view);
  return [projected.x, projected.y];
}

function orbitTo(rig: CameraRig, position: [number, number, number]): void {
  rig.controls.dispatchEvent({ type: "start" });
  rig.camera.position.set(...position);
  rig.controls.update();
  rig.controls.dispatchEvent({ type: "end" });
}

describe("CameraRig projections", () => {
  it("renders an orthographic view that shows what the perspective camera shows at its target", () => {
    const rig = makeRig();
    rig.setAnchor(front, false);
    const view = rig.view;
    expect(view).toBeInstanceOf(OrthographicCamera);
    if (!(view instanceof OrthographicCamera)) return;
    expect(view.top).toBeCloseTo(5 * Math.tan((15 * Math.PI) / 180), 9);
    expect(view.right).toBeCloseTo(view.top * (WIDTH / HEIGHT), 9);
    expect(view.position.toArray()).toEqual(rig.camera.position.toArray());
    expect(rig.getAnchor()).toMatchObject({ projection: "orthographic", fov: 30 });

    rig.setAnchor({ ...front, projection: "perspective" }, false);
    expect(rig.view).toBe(rig.camera);
    expect("projection" in rig.getAnchor()).toBe(false);
  });

  it("keeps the projection when framing", () => {
    const rig = makeRig();
    rig.setAnchor(front, false);
    rig.frameSphere([0, 1, 0], 0.5, false);
    expect(rig.getAnchor().projection).toBe("orthographic");
  });

  it("turns orthographic as an animation arrives, and perspective as one leaves", () => {
    const rig = makeRig();
    rig.setAnchor({ ...front, position: [3, 2, 4], projection: "perspective" }, false);
    rig.setAnchor(front, true);
    expect(rig.view).toBeInstanceOf(PerspectiveCamera);
    rig.step(performance.now() + 1000);
    expect(rig.view).toBeInstanceOf(OrthographicCamera);

    rig.setAnchor({ ...front, position: [3, 2, 4], projection: "perspective" }, true);
    expect(rig.view).toBeInstanceOf(PerspectiveCamera);
  });

  it("reports where an animation is heading, and switches projection there for a call made on the way", () => {
    const rig = makeRig();
    const between: CameraAnchor = { ...front, position: [3, 2, 4], projection: "perspective" };
    rig.setAnchor(between, false);
    rig.setAnchor(front, true);
    rig.step(performance.now() + 100);
    expect(rig.destination()).toEqual(front);
    expect(rig.getAnchor().position).not.toEqual(front.position);

    const perspectiveFront = { ...front, projection: "perspective" as const };
    rig.setAnchor(perspectiveFront, true);
    expect(rig.destination()).toEqual({ ...front, projection: undefined, up: [0, 1, 0] });
    rig.step(performance.now() + 1000);
    expect(rig.view).toBe(rig.camera);
    expect(rig.getAnchor().position.map((value) => Math.round(value * 1e6) / 1e6 + 0)).toEqual(front.position);
  });

  it("switches projection at once when an animation would not move the camera", () => {
    const rig = makeRig();
    rig.setAnchor({ ...front, projection: "perspective" }, false);
    rig.setAnchor(front, true);
    expect(rig.view).toBeInstanceOf(OrthographicCamera);
    expect(rig.animating).toBe(false);
  });

  it("follows camera moves too small for the controls to announce", () => {
    const rig = makeRig();
    rig.setAnchor(front, false);
    rig.camera.position.x += 0.0009;
    expect(rig.view.position.x).toBe(rig.camera.position.x);
  });

  it("returns a side view seen orthographically to perspective when an orbit turns it, but not when it pans", () => {
    const rig = makeRig();
    rig.setAnchor(front, false);
    rig.controls.dispatchEvent({ type: "start" });
    rig.camera.position.add(new Vector3(0.5, 0, 0));
    rig.controls.target.add(new Vector3(0.5, 0, 0));
    rig.controls.update();
    rig.controls.dispatchEvent({ type: "end" });
    expect(rig.getAnchor().projection).toBe("orthographic");

    orbitTo(rig, [2, 1, 4.5]);
    expect(rig.getAnchor().projection).toBeUndefined();
  });

  it("keeps orthographic while orbiting a view between sides", () => {
    const rig = makeRig();
    rig.setAnchor({ ...front, position: [3, 2, 4] }, false);
    orbitTo(rig, [4, 2, 3]);
    expect(rig.getAnchor().projection).toBe("orthographic");
  });

  it("zooms an orthographic view toward the cursor, keeping the point under it in place", () => {
    const rig = makeRig();
    rig.setAnchor(front, false);
    const under = new Vector3(0.5, 0.5, 0).unproject(rig.view);
    const before = onScreen(rig, under);
    const halfBefore = (rig.view as OrthographicCamera).top;

    const wheel = new WheelEvent("wheel", {
      deltaY: -100,
      clientX: WIDTH * 0.75,
      clientY: HEIGHT * 0.25,
      cancelable: true,
    });
    rig.controls.domElement?.dispatchEvent(wheel);

    expect(wheel.defaultPrevented).toBe(true);
    expect((rig.view as OrthographicCamera).top).toBeLessThan(halfBefore);
    const after = onScreen(rig, under);
    expect(after[0]).toBeCloseTo(before[0], 9);
    expect(after[1]).toBeCloseTo(before[1], 9);
    expect(rig.getAnchor().projection).toBe("orthographic");
  });
});
