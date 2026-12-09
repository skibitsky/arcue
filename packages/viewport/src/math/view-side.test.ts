import type { CameraAnchor, Vec3 } from "@arcue/scene";
import { describe, expect, it } from "vitest";
import type { ViewSide } from "./view-side";
import { cameraSide, oppositeCamera, orbitCamera, sideCamera, toggleProjection } from "./view-side";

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
