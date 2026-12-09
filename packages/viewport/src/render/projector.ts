import { OrthographicCamera, Vector3 } from "three";
import type { ViewCamera } from "./view-camera";

export interface Projection {
  /** CSS pixels from the view's top left. */
  x: number;
  y: number;
  /** Distance in front of the camera along its view direction; negative behind it. */
  depth: number;
}

export class Projector {
  private readonly camera: ViewCamera;
  private readonly width: number;
  private readonly height: number;
  private readonly point = new Vector3();

  constructor(camera: ViewCamera, width: number, height: number) {
    this.camera = camera;
    this.width = width;
    this.height = height;
  }

  project(x: number, y: number, z: number): Projection {
    const view = this.point.set(x, y, z).applyMatrix4(this.camera.matrixWorldInverse);
    const depth = -view.z;
    view.applyMatrix4(this.camera.projectionMatrix);
    return { x: ((view.x + 1) / 2) * this.width, y: ((1 - view.y) / 2) * this.height, depth };
  }

  onScreen(projection: Projection, margin = 0): boolean {
    return (
      projection.depth > this.camera.near &&
      projection.x >= -margin &&
      projection.y >= -margin &&
      projection.x <= this.width + margin &&
      projection.y <= this.height + margin
    );
  }

  /** The line of sight through a point on screen: from the camera, or parallel to its view for an orthographic one. */
  ray(x: number, y: number): { origin: Vector3; direction: Vector3 } {
    const ndcX = (x / this.width) * 2 - 1;
    const ndcY = 1 - (y / this.height) * 2;
    if (this.camera instanceof OrthographicCamera) {
      const origin = new Vector3(ndcX, ndcY, -1).unproject(this.camera);
      const direction = new Vector3(0, 0, -1).transformDirection(this.camera.matrixWorld);
      return { origin, direction };
    }
    const origin = new Vector3().setFromMatrixPosition(this.camera.matrixWorld);
    const direction = new Vector3(ndcX, ndcY, 0.5).unproject(this.camera).sub(origin).normalize();
    return { origin, direction };
  }
}
