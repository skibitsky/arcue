import type { CameraAnchor, CameraProjection, Vec3 } from "@arcue/scene";

export type ViewSide = "front" | "back" | "right" | "left" | "top" | "bottom";

/**
 * Where each side's camera sits, seen from its target, in scene space: the model faces +Z with +Y up. Right is +X, on
 * the right of a camera that looks at the front, as in Blender and Maya. Top and bottom lean a hair toward +Z, so the
 * model's back is up on screen from the top and its front is up from the bottom.
 */
const SIDES: Record<ViewSide, Vec3> = {
  front: [0, 0, 1],
  back: [0, 0, -1],
  right: [1, 0, 0],
  left: [-1, 0, 0],
  top: [0, 1, 1e-6],
  bottom: [0, -1, 1e-6],
};

const OPPOSITE: Record<ViewSide, ViewSide> = {
  front: "back",
  back: "front",
  right: "left",
  left: "right",
  top: "bottom",
  bottom: "top",
};

/** A camera within this angle of a side, in radians, looks from that side. */
const SIDE_TOLERANCE = 1e-4;
const POLE_MARGIN = 1e-6;

/** The side a camera looks from, or null for a camera between sides. */
export function cameraSide(camera: CameraAnchor): ViewSide | null {
  const direction = unit(offset(camera));
  if (!direction) return null;
  for (const [side, axis] of Object.entries(SIDES) as [ViewSide, Vec3][]) {
    const cosine = dot(direction, unit(axis) ?? axis);
    if (cosine >= Math.cos(SIDE_TOLERANCE)) return side;
  }
  return null;
}

/**
 * Looks at the camera's target from a side, at the same distance, orthographic as Blender's numpad views are.
 */
export function sideCamera(camera: CameraAnchor, side: ViewSide): CameraAnchor {
  return {
    ...placed(camera, unit(SIDES[side]) ?? SIDES[side]),
    up: [0, 1, 0],
    fov: camera.fov,
    projection: "orthographic",
  };
}

/**
 * Looks from the other side: the opposite side for a side view, or half a turn around the vertical axis through the
 * target otherwise. Keeps the projection.
 */
export function oppositeCamera(camera: CameraAnchor): CameraAnchor {
  const side = cameraSide(camera);
  if (side) return withProjection(sideCamera(camera, OPPOSITE[side]), camera.projection);
  return orbitCamera(camera, 180, 0);
}

/**
 * Orbits the camera around its target: `yaw` degrees around the vertical axis, counterclockwise seen from above, and
 * `pitch` degrees up. A side view seen orthographically that turns away from its side becomes perspective, as in
 * Blender.
 */
export function orbitCamera(camera: CameraAnchor, yaw: number, pitch: number): CameraAnchor {
  const [x, y, z] = offset(camera);
  const radius = Math.hypot(x, y, z);
  if (radius === 0) return copy(camera);
  const polar = clamp(Math.acos(clamp(y / radius, -1, 1)) - toRadians(pitch), POLE_MARGIN, Math.PI - POLE_MARGIN);
  const azimuth = Math.atan2(x, z) + toRadians(yaw);
  const direction: Vec3 = [Math.sin(polar) * Math.sin(azimuth), Math.cos(polar), Math.sin(polar) * Math.cos(azimuth)];
  const turned = { ...copy(camera), ...placed(camera, direction) };
  const leftSide = cameraSide(camera) !== null && cameraSide(turned) === null;
  return leftSide ? withProjection(turned, "perspective") : turned;
}

/** Switches between perspective and orthographic, keeping the camera where it is. */
export function toggleProjection(camera: CameraAnchor): CameraAnchor {
  return withProjection(copy(camera), camera.projection === "orthographic" ? "perspective" : "orthographic");
}

function placed(camera: CameraAnchor, direction: Vec3): Pick<CameraAnchor, "position" | "target"> {
  const distance = Math.hypot(...offset(camera)) || 1;
  const [tx, ty, tz] = camera.target;
  return {
    position: [tx + direction[0] * distance, ty + direction[1] * distance, tz + direction[2] * distance],
    target: [tx, ty, tz],
  };
}

/** Perspective is left out, as cameras made before orthographic views had none. */
function withProjection(camera: CameraAnchor, projection: CameraProjection | undefined): CameraAnchor {
  const { projection: _projection, ...perspective } = camera;
  return projection === "orthographic" ? { ...perspective, projection } : perspective;
}

function copy(camera: CameraAnchor): CameraAnchor {
  return {
    position: [...camera.position],
    target: [...camera.target],
    up: [...camera.up],
    fov: camera.fov,
    ...(camera.projection ? { projection: camera.projection } : {}),
  };
}

function offset(camera: CameraAnchor): Vec3 {
  return [
    camera.position[0] - camera.target[0],
    camera.position[1] - camera.target[1],
    camera.position[2] - camera.target[2],
  ];
}

function unit(vector: Vec3): Vec3 | null {
  const length = Math.hypot(...vector);
  return length > 0 ? [vector[0] / length, vector[1] / length, vector[2] / length] : null;
}

function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}
