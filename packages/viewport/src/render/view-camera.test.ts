import type { CameraAnchor } from "@arcue/scene";
import { OrthographicCamera, PerspectiveCamera, Vector3 } from "three";
import { describe, expect, it } from "vitest";
import { Projector } from "./projector";
import { anchorCamera, cameraEye } from "./view-camera";

const anchor: CameraAnchor = { position: [4, 1, 0], target: [0, 1, 0], up: [0, 1, 0], fov: 40 };

describe("anchorCamera", () => {
  it("makes a perspective camera, or an orthographic one as tall at the target as the perspective view there", () => {
    const perspective = anchorCamera(anchor, 2, 1);
    expect(perspective).toBeInstanceOf(PerspectiveCamera);
    const orthographic = anchorCamera({ ...anchor, projection: "orthographic" }, 2, 1);
    expect(orthographic).toBeInstanceOf(OrthographicCamera);
    if (!(orthographic instanceof OrthographicCamera)) return;
    const half = 4 * Math.tan((20 * Math.PI) / 180);
    expect(orthographic.top).toBeCloseTo(half, 9);
    expect(orthographic.left).toBeCloseTo(-2 * half, 9);
    expect(orthographic.near).toBeLessThan(0);

    const edge = new Vector3(0, 1 + half * 0.5, 0);
    expect(edge.clone().project(orthographic).y).toBeCloseTo(0.5, 9);
    expect(edge.clone().project(perspective).y).toBeCloseTo(0.5, 9);
  });

  it("gives an orthographic camera an eye infinitely far back, as a direction", () => {
    const eye = cameraEye(anchorCamera({ ...anchor, projection: "orthographic" }, 1, 1));
    expect(eye.w).toBe(0);
    expect([eye.x, eye.y, eye.z].map((value) => Math.round(value * 1e9) / 1e9 + 0)).toEqual([1, 0, 0]);
    const point = cameraEye(anchorCamera(anchor, 1, 1));
    expect(point.toArray().map((value) => Math.round(value * 1e9) / 1e9)).toEqual([4, 1, 0, 1]);
  });
});

describe("Projector rays", () => {
  it("casts parallel rays from an orthographic camera and converging ones from a perspective camera", () => {
    const orthographic = new Projector(anchorCamera({ ...anchor, projection: "orthographic" }, 1, 1), 100, 100);
    const a = orthographic.ray(10, 50);
    const b = orthographic.ray(90, 50);
    expect(a.direction.toArray().map((value) => Math.round(value * 1e9) / 1e9 + 0)).toEqual([-1, 0, 0]);
    expect(b.direction.angleTo(a.direction)).toBeCloseTo(0, 9);
    expect(a.origin.distanceTo(b.origin)).toBeGreaterThan(0);

    const perspective = new Projector(anchorCamera(anchor, 1, 1), 100, 100);
    const c = perspective.ray(10, 50);
    const d = perspective.ray(90, 50);
    expect(c.origin.toArray()).toEqual(d.origin.toArray());
    expect(c.direction.angleTo(d.direction)).toBeGreaterThan(0.1);
  });
});
