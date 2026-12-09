import type { CameraAnchor, Vec3 } from "@arcue/scene";
import { describe, expect, it } from "vitest";
import type { SideAxis, ViewSide } from "./view-side";
import {
  angledCamera,
  cameraSide,
  oppositeCamera,
  orbitCamera,
  sideAxes,
  sideCamera,
  toggleProjection,
} from "./view-side";

const free: CameraAnchor = { position: [3, 2, 4], target: [0, 1, 0], up: [0, 1, 0], fov: 30 };

function direction(camera: CameraAnchor): Vec3 {
  const offset = camera.position.map((value, axis) => value - (camera.target[axis] ?? 0));
  const length = Math.hypot(...offset);
  return offset.map((value) => Math.round((value / length) * 1e4) / 1e4 + 0) as Vec3;
}

function distance(camera: CameraAnchor): number {
  return Math.hypot(...camera.position.map((value, axis) => value - (camera.target[axis] ?? 0)));
}

describe("side views", () => {
  it("looks at the target from each side at the same distance, orthographic", () => {
    const expected: Record<ViewSide, Vec3> = {
      front: [0, 0, 1],
      back: [0, 0, -1],
      right: [1, 0, 0],
      left: [-1, 0, 0],
      top: [0, 1, 0],
      bottom: [0, -1, 0],
    };
    for (const [side, axis] of Object.entries(expected) as [ViewSide, Vec3][]) {
      const camera = sideCamera(free, side);
      expect(direction(camera)).toEqual(axis);
      expect(camera.target).toEqual(free.target);
      expect(distance(camera)).toBeCloseTo(distance(free), 9);
      expect(camera).toMatchObject({ up: [0, 1, 0], fov: 30, projection: "orthographic" });
      expect(cameraSide(camera)).toBe(side);
    }
  });

  it("puts the model's back up on screen from the top and its front up from the bottom", () => {
    expect(sideCamera(free, "top").position[2]).toBeGreaterThan(free.target[2]);
    expect(sideCamera(free, "bottom").position[2]).toBeGreaterThan(free.target[2]);
  });

  it("knows no side for a camera between sides, or one on its target", () => {
    expect(cameraSide(free)).toBeNull();
    expect(cameraSide({ ...free, position: [...free.target] })).toBeNull();
    expect(cameraSide({ ...free, position: [0.001, 1, 5] })).toBeNull();
  });

  it("finds the side of a camera a hair off it, as the orbit controls leave a top view", () => {
    expect(cameraSide({ ...free, position: [0, 6, 5e-6] })).toBe("top");
    expect(cameraSide({ ...free, position: [5e-6, 1, -5] })).toBe("back");
  });
});

describe("the opposite view", () => {
  it("looks from the opposite side, keeping the projection", () => {
    const front = sideCamera(free, "front");
    expect(cameraSide(oppositeCamera(front))).toBe("back");
    expect(oppositeCamera(front).projection).toBe("orthographic");
    const perspectiveTop = toggleProjection(sideCamera(free, "top"));
    expect(cameraSide(oppositeCamera(perspectiveTop))).toBe("bottom");
    expect(oppositeCamera(perspectiveTop).projection).toBeUndefined();
  });

  it("turns a camera between sides half a turn around the vertical axis", () => {
    const opposite = oppositeCamera(free);
    expect(opposite.position[0]).toBeCloseTo(-3, 9);
    expect(opposite.position[1]).toBeCloseTo(2, 9);
    expect(opposite.position[2]).toBeCloseTo(-4, 9);
    expect(opposite.projection).toBeUndefined();
  });
});

describe("orbiting", () => {
  it("turns around the target by yaw and pitch, keeping the distance", () => {
    const front = { ...free, position: [0, 1, 5] as Vec3 };
    const turned = orbitCamera(front, 90, 0);
    expect(direction(turned)).toEqual([1, 0, 0]);
    const raised = orbitCamera(front, 0, 90);
    expect(direction(raised)).toEqual([0, 1, 0]);
    expect(distance(raised)).toBeCloseTo(5, 9);
  });

  it("returns an orthographic side view that turns away from its side to perspective", () => {
    const front = sideCamera(free, "front");
    expect(orbitCamera(front, 15, 0).projection).toBeUndefined();
    const top = sideCamera(free, "top");
    expect(orbitCamera(top, 30, 0).projection).toBe("orthographic");
    const manual = toggleProjection(free);
    expect(orbitCamera(manual, 15, 0).projection).toBe("orthographic");
  });
});

describe("toggleProjection", () => {
  it("switches between perspective and orthographic and leaves perspective out", () => {
    const orthographic = toggleProjection(free);
    expect(orthographic).toEqual({ ...free, projection: "orthographic" });
    expect(toggleProjection(orthographic)).toEqual(free);
    expect("projection" in toggleProjection(orthographic)).toBe(false);
  });
});

describe("the angled view", () => {
  it("looks from in front, to the side and above, in perspective, at the same target and distance", () => {
    const camera = angledCamera(sideCamera(free, "top"));
    expect(direction(camera)).toEqual(direction({ ...free, position: [-0.42, 1.3, 0.86] }));
    expect(camera.target).toEqual(free.target);
    expect(distance(camera)).toBeCloseTo(distance(free), 9);
    expect(camera.projection).toBeUndefined();
    expect(cameraSide(camera)).toBeNull();
  });

  it("looks from the direction of another camera, at its own target and distance", () => {
    const top = sideCamera({ ...free, target: [1, 1, 1] }, "top");
    const camera = angledCamera(top, free);
    expect(direction(camera)).toEqual(direction(free));
    expect(camera.target).toEqual([1, 1, 1]);
    expect(distance(camera)).toBeCloseTo(distance(top), 9);
    expect(camera.projection).toBeUndefined();
  });
});

describe("the axis gizmo", () => {
  function axes(camera: CameraAnchor): Record<ViewSide, Omit<SideAxis, "side">> {
    const round = (value: number) => Math.round(value * 1e4) / 1e4 + 0;
    return Object.fromEntries(
      sideAxes(camera).map(({ side, x, y, depth }) => [side, { x: round(x), y: round(y), depth: round(depth) }]),
    ) as Record<ViewSide, Omit<SideAxis, "side">>;
  }

  it("shows the right side to the right and the top up from the front, with the front toward the camera", () => {
    const shown = axes(sideCamera(free, "front"));
    expect(shown.right).toEqual({ x: 1, y: 0, depth: 0 });
    expect(shown.left).toEqual({ x: -1, y: 0, depth: 0 });
    expect(shown.top).toEqual({ x: 0, y: -1, depth: 0 });
    expect(shown.front).toEqual({ x: 0, y: 0, depth: 1 });
    expect(shown.back).toEqual({ x: 0, y: 0, depth: -1 });
  });

  it("shows the back up on screen from the top", () => {
    const shown = axes(sideCamera(free, "top"));
    expect(shown.back).toEqual({ x: 0, y: -1, depth: 0 });
    expect(shown.right).toEqual({ x: 1, y: 0, depth: 0 });
    expect(shown.top.depth).toBe(1);
  });

  it("turns with the camera, and survives a camera whose up is its view direction", () => {
    const shown = axes(sideCamera(free, "right"));
    expect(shown.back).toEqual({ x: 1, y: 0, depth: 0 });
    const straightDown = axes({ position: [0, 5, 0], target: [0, 0, 0], up: [0, 1, 0], fov: 30 });
    expect(straightDown.right).toEqual({ x: 1, y: 0, depth: 0 });
    expect(straightDown.back).toMatchObject({ x: 0, y: -1 });
    expect(straightDown.top.depth).toBe(1);
  });
});
