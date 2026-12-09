import type { CameraAnchor, Vec3 } from "@arcue/scene";
import { MathUtils, MOUSE, OrthographicCamera, PerspectiveCamera, Spherical, TOUCH, Vector3 } from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { WheelIntentTracker, type WheelSample, wheelSample } from "../interaction/wheel";
import { ANGLED_DIRECTION, cameraSide } from "../math/view-side";
import { matchOrthographic, type ViewCamera } from "./view-camera";

const TWEEN_MS = 520;
const INITIAL_DIRECTION = new Vector3(...ANGLED_DIRECTION);

interface Tween {
  fromTarget: Vector3;
  toTarget: Vector3;
  from: Spherical;
  to: Spherical;
  turn: number;
  fromFov: number;
  toFov: number;
  toOrthographic: boolean;
  /** Where the animation ends. */
  anchor: CameraAnchor;
  start: number;
}

function ease(k: number): number {
  return k < 0.5 ? 4 * k * k * k : 1 - (-2 * k + 2) ** 3 / 2;
}

/**
 * The camera and its orbit controls. Orbit with the left button (the View tool), the right button, or Alt with the
 * left button; pan with the middle button, Shift with the right, or two fingers on a trackpad; zoom with the wheel, a
 * pinch, or two fingers with Ctrl or Cmd held.
 *
 * The controls always move a perspective camera. An orthographic view renders with a camera that follows it and shows
 * what it shows at its target, so orbiting, panning, framing and animation work the same in both. Orbiting away from a
 * side view seen orthographically switches to perspective, as Blender does.
 */
export class CameraRig {
  readonly camera = new PerspectiveCamera(30, 1, 0.01, 100);
  readonly controls: OrbitControls;
  private readonly ortho = new OrthographicCamera();
  private orthographic = false;
  /** Where the camera looked from when an orbit began on a side view seen orthographically. */
  private orbitStart: Vector3 | null = null;
  private dragging = false;
  private readonly element: HTMLElement;
  private tween: Tween | null = null;
  private modelSize = 1;
  private readonly onChange: () => void;
  private changes = 0;
  private readonly wheel = new WheelIntentTracker();
  private pointer: { x: number; y: number } | null = null;
  private pinchScale = 1;

  constructor(element: HTMLElement, onChange: () => void) {
    this.onChange = onChange;
    this.element = element;
    element.addEventListener("wheel", this.onWheel, { capture: true, passive: false });
    element.addEventListener("pointermove", this.onPointerMove);
    element.addEventListener("gesturestart", this.onSafariPinchStart);
    element.addEventListener("gesturechange", this.onSafariPinch);
    this.controls = new OrbitControls(this.camera, element);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.16;
    this.controls.rotateSpeed = 0.85;
    this.controls.zoomSpeed = 0.9;
    this.controls.screenSpacePanning = true;
    this.controls.zoomToCursor = true;
    this.controls.mouseButtons = { LEFT: MOUSE.ROTATE, MIDDLE: MOUSE.PAN, RIGHT: MOUSE.ROTATE };
    this.controls.touches = { ONE: TOUCH.ROTATE, TWO: TOUCH.DOLLY_PAN };
    this.controls.addEventListener("change", () => {
      this.changes++;
      this.leaveSideOnOrbit();
      onChange();
    });
    this.controls.addEventListener("start", () => {
      this.tween = null;
      this.dragging = true;
      const sideView = this.orthographic && cameraSide(this.getAnchor()) !== null;
      this.orbitStart = sideView ? this.direction() : null;
    });
    this.controls.addEventListener("end", () => {
      this.dragging = false;
    });
    this.camera.position.set(-1.6, 1.8, 3.6);
    this.controls.target.set(0, 0.9, 0);
    this.controls.update();
  }

  private readonly onWheel = (event: WheelEvent): void => {
    const sample = wheelSample(event);
    const intent = this.wheel.classify(sample);
    if (!this.controls.enabled) return;
    if (intent === "zoom") {
      if (!this.orthographic || !this.controls.enableZoom || this.dragging) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      this.zoomOrthographic(sample, event.clientX, event.clientY);
      return;
    }
    if (!this.controls.enablePan) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    this.panBy(event.deltaX, event.deltaY);
  };

  /**
   * Zooms an orthographic view as the controls zoom a perspective one, by the same steps, keeping the point under the
   * cursor in place. The controls' own zoom aims along the perspective ray through the cursor, which drifts here.
   */
  private zoomOrthographic(sample: WheelSample, clientX: number, clientY: number): void {
    let delta = sample.deltaY * (sample.deltaMode === 1 ? 16 : sample.deltaMode === 2 ? 100 : 1);
    if (sample.ctrlKey && Reflect.get(this.controls, "_controlActive") !== true) delta *= 10;
    if (delta === 0) return;
    const step = 0.95 ** (this.controls.zoomSpeed * Math.abs(delta * 0.01));
    const target = this.controls.target;
    const distance = this.camera.position.distanceTo(target);
    const next = MathUtils.clamp(
      delta < 0 ? distance * step : distance / step,
      this.controls.minDistance,
      this.controls.maxDistance,
    );
    if (distance === 0 || next === distance) return;
    const rect = this.element.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    const half = distance * Math.tan(MathUtils.degToRad(this.camera.fov) / 2);
    this.camera.updateMatrixWorld();
    const cursor = target
      .clone()
      .addScaledVector(
        new Vector3().setFromMatrixColumn(this.camera.matrixWorld, 0),
        (((clientX - rect.left) / rect.width) * 2 - 1) * half * this.camera.aspect,
      )
      .addScaledVector(
        new Vector3().setFromMatrixColumn(this.camera.matrixWorld, 1),
        (1 - ((clientY - rect.top) / rect.height) * 2) * half,
      );
    const ratio = next / distance;
    this.tween = null;
    this.camera.position.sub(cursor).multiplyScalar(ratio).add(cursor);
    target.sub(cursor).multiplyScalar(ratio).add(cursor);
    this.controls.update();
    this.changes++;
    this.onChange();
  }

  private direction(): Vector3 {
    return this.camera.position.clone().sub(this.controls.target).normalize();
  }

  /** An orbit that turns a side view seen orthographically away from its side switches it to perspective. */
  private leaveSideOnOrbit(): void {
    const start = this.orbitStart;
    if (!start || this.tween) return;
    if (this.direction().angleTo(start) < 1e-4) return;
    this.orbitStart = null;
    this.orthographic = false;
  }

  private readonly onPointerMove = (event: PointerEvent): void => {
    this.pointer = { x: event.clientX, y: event.clientY };
  };

  private readonly onSafariPinchStart = (event: Event): void => {
    event.preventDefault();
    this.pinchScale = 1;
  };

  private readonly onSafariPinch = (event: Event): void => {
    event.preventDefault();
    const scale: unknown = Reflect.get(event, "scale");
    if (typeof scale !== "number" || !(scale > 0)) return;
    const ratio = scale / this.pinchScale;
    this.pinchScale = scale;
    const rect = this.element.getBoundingClientRect();
    const at = this.pointer ?? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    this.element.dispatchEvent(
      new WheelEvent("wheel", {
        deltaY: -100 * Math.log(ratio),
        ctrlKey: true,
        clientX: at.x,
        clientY: at.y,
        cancelable: true,
      }),
    );
  };

  private panBy(dx: number, dy: number): void {
    const height = this.element.clientHeight;
    if (height === 0) return;
    const distance = this.camera.position.distanceTo(this.controls.target);
    const perPixel = (2 * distance * Math.tan(MathUtils.degToRad(this.camera.fov) / 2)) / height;
    const offset = new Vector3(dx * perPixel, -dy * perPixel, 0).applyQuaternion(this.camera.quaternion);
    this.tween = null;
    this.camera.position.add(offset);
    this.controls.target.add(offset);
    this.controls.update();
    this.changes++;
    this.onChange();
  }

  /** Whether the left button orbits for the gesture that starts now: always with the View tool, with Alt otherwise. */
  setLeftButtonOrbits(orbits: boolean): void {
    this.controls.mouseButtons.LEFT = orbits ? MOUSE.ROTATE : null;
    this.controls.touches.ONE = orbits ? TOUCH.ROTATE : null;
  }

  /** Grows whenever the camera's position, orientation or projection may have changed. */
  get revision(): number {
    return this.changes;
  }

  setAspect(aspect: number): void {
    this.changes++;
    this.camera.aspect = aspect;
    this.camera.updateProjectionMatrix();
  }

  setModelSize(size: number): void {
    this.modelSize = Math.max(size, 0.01);
    this.controls.minDistance = this.modelSize * 0.02;
    this.controls.maxDistance = this.modelSize * 40;
    this.updateClipping();
  }

  /**
   * The camera to render, pick and project with: the controlled camera, or for an orthographic view the orthographic
   * camera that follows it.
   */
  get view(): ViewCamera {
    if (!this.orthographic) return this.camera;
    const distance = this.camera.position.distanceTo(this.controls.target);
    this.ortho.position.copy(this.camera.position);
    this.ortho.quaternion.copy(this.camera.quaternion);
    this.ortho.up.copy(this.camera.up);
    matchOrthographic(this.ortho, this.camera.fov, this.camera.aspect, distance, this.modelSize);
    this.ortho.updateMatrixWorld();
    return this.ortho;
  }

  getAnchor(): CameraAnchor {
    const p = this.camera.position;
    const t = this.controls.target;
    const u = this.camera.up;
    return {
      position: [p.x, p.y, p.z],
      target: [t.x, t.y, t.z],
      up: [u.x, u.y, u.z],
      fov: this.camera.fov,
      ...(this.orthographic ? { projection: "orthographic" as const } : {}),
    };
  }

  /** Where the camera animates to, or where it is when it doesn't animate. */
  destination(): CameraAnchor {
    return this.tween ? structuredClone(this.tween.anchor) : this.getAnchor();
  }

  /**
   * Moves the camera, ending any drift left from an orbit. An animation to an orthographic view turns orthographic as
   * it arrives; one away from it, as it leaves. One that would not move the camera switches its projection at once.
   */
  setAnchor(anchor: CameraAnchor, animate: boolean): void {
    this.orbitStart = null;
    this.stopDrift();
    const up = new Vector3(...anchor.up);
    if (up.lengthSq() > 0) this.camera.up.copy(up.normalize());
    const orthographic = anchor.projection === "orthographic";
    this.changes++;
    if (!animate || this.isAt(anchor)) {
      this.tween = null;
      this.orthographic = orthographic;
      this.apply(new Vector3(...anchor.position), new Vector3(...anchor.target), anchor.fov);
      return;
    }
    if (!orthographic) this.orthographic = false;
    const fromTarget = this.controls.target.clone();
    const toTarget = new Vector3(...anchor.target);
    const from = new Spherical().setFromVector3(this.camera.position.clone().sub(fromTarget));
    const to = new Spherical().setFromVector3(new Vector3(...anchor.position).sub(toTarget));
    const turn = MathUtils.euclideanModulo(to.theta - from.theta + Math.PI, Math.PI * 2) - Math.PI;
    this.tween = {
      fromTarget,
      toTarget,
      from,
      to,
      turn,
      fromFov: this.camera.fov,
      toFov: anchor.fov,
      toOrthographic: orthographic,
      anchor: {
        position: [...anchor.position],
        target: [...anchor.target],
        up: [this.camera.up.x, this.camera.up.y, this.camera.up.z],
        fov: anchor.fov,
        ...(orthographic ? { projection: "orthographic" as const } : {}),
      },
      start: performance.now(),
    };
    this.onChange();
  }

  /** Whether the camera already sits at the anchor's position and target, with its field of view. */
  private isAt(anchor: CameraAnchor): boolean {
    const target = new Vector3(...anchor.target);
    const tolerance = 1e-9 * Math.max(1, target.distanceTo(new Vector3(...anchor.position)));
    return (
      this.tween === null &&
      this.camera.position.distanceTo(new Vector3(...anchor.position)) <= tolerance &&
      this.controls.target.distanceTo(target) <= tolerance &&
      Math.abs(this.camera.fov - anchor.fov) <= 1e-9
    );
  }

  /** Applies at once what is left of an orbit's or pan's damping, so it does not carry the camera on afterwards. */
  private stopDrift(): void {
    if (!this.controls.enableDamping) return;
    this.controls.enableDamping = false;
    this.controls.update();
    this.controls.enableDamping = true;
  }

  frameSphere(center: Vec3, radius: number, animate: boolean): void {
    const destination = this.tween?.anchor;
    const direction = destination
      ? new Vector3(...destination.position).sub(new Vector3(...destination.target))
      : this.camera.position.clone().sub(this.controls.target);
    if (direction.lengthSq() === 0) direction.copy(INITIAL_DIRECTION);
    direction.normalize();
    this.setAnchor(this.fitAnchor(center, radius, direction), animate);
  }

  frameInitial(center: Vec3, radius: number): void {
    this.setAnchor(this.fitAnchor(center, radius, INITIAL_DIRECTION), false);
  }

  private fitAnchor(center: Vec3, radius: number, direction: Vector3): CameraAnchor {
    const fov = this.tween?.anchor.fov ?? this.camera.fov;
    const vertical = MathUtils.degToRad(fov) / 2;
    const horizontal = Math.atan(Math.tan(vertical) * this.camera.aspect);
    const distance = (Math.max(radius, 1e-4) / Math.sin(Math.min(vertical, horizontal))) * 1.04;
    const position = new Vector3(...center).addScaledVector(direction, distance);
    const u = this.camera.up;
    const orthographic = this.tween?.toOrthographic ?? this.orthographic;
    return {
      position: [position.x, position.y, position.z],
      target: center,
      up: [u.x, u.y, u.z],
      fov,
      ...(orthographic ? { projection: "orthographic" as const } : {}),
    };
  }

  /** Advances the camera animation and the controls' damping. Returns whether the camera is still moving. */
  step(now: number): boolean {
    let moving = false;
    if (this.tween) {
      const tween = this.tween;
      const k = Math.min(1, (now - tween.start) / TWEEN_MS);
      const e = ease(k);
      const target = tween.fromTarget.clone().lerp(tween.toTarget, e);
      const spherical = new Spherical(
        MathUtils.lerp(tween.from.radius, tween.to.radius, e),
        MathUtils.lerp(tween.from.phi, tween.to.phi, e),
        tween.from.theta + tween.turn * e,
      );
      this.apply(
        new Vector3().setFromSpherical(spherical).add(target),
        target,
        MathUtils.lerp(tween.fromFov, tween.toFov, e),
      );
      if (k >= 1) {
        this.tween = null;
        if (tween.toOrthographic && !this.orthographic) {
          this.orthographic = true;
          this.changes++;
        }
      } else moving = true;
    }
    if (this.controls.update()) moving = true;
    this.updateClipping();
    return moving;
  }

  get animating(): boolean {
    return this.tween !== null;
  }

  /** Leaves the camera where the animation has it, as an orbit does. */
  stopAnimation(): void {
    this.tween = null;
  }

  private apply(position: Vector3, target: Vector3, fov: number): void {
    this.changes++;
    this.camera.position.copy(position);
    this.controls.target.copy(target);
    if (Number.isFinite(fov) && fov > 0 && fov < 180 && fov !== this.camera.fov) {
      this.camera.fov = fov;
      this.camera.updateProjectionMatrix();
    }
    this.camera.lookAt(target);
    this.controls.update();
    this.updateClipping();
  }

  private updateClipping(): void {
    const distance = this.camera.position.distanceTo(this.controls.target);
    const near = Math.max(distance * 0.01, this.modelSize * 1e-4, 1e-4);
    const far = (distance + this.modelSize * 4) * 6;
    if (Math.abs(near - this.camera.near) > near * 0.05 || Math.abs(far - this.camera.far) > far * 0.05) {
      this.camera.near = near;
      this.camera.far = far;
      this.camera.updateProjectionMatrix();
      this.changes++;
    }
  }

  dispose(): void {
    this.element.removeEventListener("wheel", this.onWheel, { capture: true });
    this.element.removeEventListener("pointermove", this.onPointerMove);
    this.element.removeEventListener("gesturestart", this.onSafariPinchStart);
    this.element.removeEventListener("gesturechange", this.onSafariPinch);
    this.controls.dispose();
  }
}
