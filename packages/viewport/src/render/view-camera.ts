import type { CameraAnchor } from "@arcue/scene";
import type { Camera } from "three";
import { MathUtils, OrthographicCamera, PerspectiveCamera, Vector3, Vector4 } from "three";

/** The camera a view renders, picks and projects with. */
export type ViewCamera = PerspectiveCamera | OrthographicCamera;

/**
 * Fits an orthographic camera to what a perspective camera with this field of view shows at `distance`, its target's
 * distance, or at the model's size for a camera on its target. Its depth range reaches as far behind it as in front,
 * so moving it close never cuts the model.
 */
export function matchOrthographic(
  camera: OrthographicCamera,
  fov: number,
  aspect: number,
  distance: number,
  modelSize: number,
): void {
  const half = (distance > 0 ? distance : Math.max(modelSize, 1e-3)) * Math.tan(MathUtils.degToRad(fov) / 2);
  const depth = (distance + modelSize * 4) * 6;
  camera.top = half;
  camera.bottom = -half;
  camera.left = -half * aspect;
  camera.right = half * aspect;
  camera.near = -depth;
  camera.far = depth;
  camera.updateProjectionMatrix();
}

/** A camera at an anchor, with the clipping the view uses for a model of this size. */
export function anchorCamera(anchor: CameraAnchor, aspect: number, modelSize: number): ViewCamera {
  const position = new Vector3(...anchor.position);
  const target = new Vector3(...anchor.target);
  const distance = position.distanceTo(target);
  const camera = anchor.projection === "orthographic" ? new OrthographicCamera() : new PerspectiveCamera();
  camera.up.set(...anchor.up);
  camera.position.copy(position);
  camera.lookAt(target);
  if (camera instanceof OrthographicCamera) {
    matchOrthographic(camera, anchor.fov, aspect, distance, modelSize);
  } else {
    camera.fov = anchor.fov;
    camera.aspect = aspect;
    camera.near = Math.max(distance * 0.01, modelSize * 1e-4, 1e-4);
    camera.far = (distance + modelSize * 4) * 6;
    camera.updateProjectionMatrix();
  }
  camera.updateMatrixWorld();
  return camera;
}

/**
 * The camera's position as a homogeneous point. An orthographic camera looks from infinitely far, so its eye is the
 * direction toward it, with w 0: a surface faces it when `normal · (eye.xyz - point * eye.w)` is positive.
 */
export function cameraEye(camera: Camera): Vector4 {
  if (camera instanceof OrthographicCamera) {
    const back = new Vector3().setFromMatrixColumn(camera.matrixWorld, 2).normalize();
    return new Vector4(back.x, back.y, back.z, 0);
  }
  const position = new Vector3().setFromMatrixPosition(camera.matrixWorld);
  return new Vector4(position.x, position.y, position.z, 1);
}
