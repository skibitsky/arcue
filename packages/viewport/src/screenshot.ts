import type { CameraAnchor, Clip } from "@arcue/scene";
import type { Scene, Vector3, WebGLRenderer } from "three";
import { Vector2, Vector4 } from "three";
import { clusterPoints } from "./math/clusters";
import { LABEL_FONT_SIZE, LABEL_HEIGHT, labelWidth, spreadLabels } from "./overlay/ghost-labels";
import type { ResolvedAnchor } from "./render/anchor-points";
import { anchorPoint, facesCamera, pinVisibility } from "./render/anchor-points";
import { IdPass } from "./render/id-pass";
import type { Palette } from "./render/palette";
import { TOKEN_DEFAULTS } from "./render/palette";
import { Projector } from "./render/projector";
import type { ViewCamera } from "./render/view-camera";
import { anchorCamera } from "./render/view-camera";
import type { CommentOverlay } from "./viewport";

const REFERENCE_HEIGHT = 720;
/** The screenshot's ID pass is a float target, so its long side is capped; pins are looked up at the scaled spot. */
const MAX_ID_PASS_SIZE = 1024;

export interface ScreenshotEntry {
  overlay: CommentOverlay;
  resolved: ResolvedAnchor | null;
}

/** A ghost's frame label at a point of the model. */
export interface ScreenshotLabel {
  text: string;
  color: string;
  point: Vector3;
}

export interface ScreenshotInput<Entry extends ScreenshotEntry> {
  renderer: WebGLRenderer;
  scene: Scene;
  cameraAnchor: CameraAnchor;
  width: number;
  height: number;
  palette: Palette;
  modelSize: number;
  skeleton: boolean;
  /** The time to render, or null for the time on screen. */
  pose: { clip: Clip | null; seconds: number } | null;
  setPose(clip: Clip | null, seconds: number): void;
  overlays: readonly Entry[];
  paintTint(entries: readonly Entry[]): void;
  /** The ghosts' labels, read once the pose is set, nearest ghosts first. `project` places a point on the image. */
  labels?(project: (point: Vector3) => { x: number; y: number } | null): readonly ScreenshotLabel[];
}

/**
 * Renders the view at another size, camera and time into a 2D canvas: the viewport's background gradient, the model
 * with the given regions tinted and its ghosts with their frames, and a dot without a number for each pin. All GPU
 * commands and restoration run in one task. Only the private canvas waits for the pins' depth samples.
 */
export function renderScreenshot<Entry extends ScreenshotEntry>(
  input: ScreenshotInput<Entry>,
): Promise<HTMLCanvasElement> {
  const { renderer, width, height, cameraAnchor } = input;
  const camera = anchorCamera(cameraAnchor, width / height, input.modelSize);

  if (input.pose) input.setPose(input.pose.clip, input.pose.seconds);
  input.paintTint(input.overlays);

  const savedRatio = renderer.getPixelRatio();
  const savedSize = renderer.getSize(new Vector2());
  const savedViewport = renderer.getViewport(new Vector4());
  const savedTarget = renderer.getRenderTarget();
  // Skeleton dots use the renderer's pixel ratio. Other draws can use a rectangle in the current buffer.
  const resize =
    width > savedSize.x * savedRatio || height > savedSize.y * savedRatio || (input.skeleton && savedRatio !== 1);
  let pass: IdPass | null = null;
  try {
    renderer.setRenderTarget(null);
    if (resize) renderer.setDrawingBufferSize(width, height, 1);
    else renderer.setViewport(0, 0, width / savedRatio, height / savedRatio);
    renderer.render(input.scene, camera);

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (context) {
      drawBackground(context, width, height, input.palette);
      const source = renderer.domElement;
      context.drawImage(source, 0, source.height - height, width, height, 0, 0, width, height);
      if (input.labels) {
        const projector = new Projector(camera, width, height);
        const labels = input.labels((point) => {
          const projected = projector.project(point.x, point.y, point.z);
          return projector.onScreen(projected) ? projected : null;
        });
        drawLabels(context, labels, projector, input);
      }
    }

    const idScale = Math.min(1, MAX_ID_PASS_SIZE / Math.max(width, height));
    if (context && input.overlays.some((entry) => entry.resolved)) {
      pass = new IdPass(renderer, Math.round(width * idScale), Math.round(height * idScale));
      pass.render(input.scene, camera, 0);
      return drawPins(context, input, camera, pass, idScale).then(() => canvas);
    }
    return Promise.resolve(canvas);
  } finally {
    pass?.dispose();
    if (resize) renderer.setDrawingBufferSize(savedSize.x, savedSize.y, savedRatio);
    renderer.setViewport(savedViewport.x, savedViewport.y, savedViewport.z, savedViewport.w);
    renderer.setRenderTarget(savedTarget);
  }
}

const PNG_URL = "data:image/png;base64,";

/**
 * The canvas as PNG bytes, or null when the browser could not encode it. `toBlob` encodes while the page is idle, so it
 * keeps the window answering, but a hidden window gets no idle time for a second: there it encodes at once.
 */
export async function pngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array | null> {
  if (canvas.ownerDocument.visibilityState !== "hidden") {
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
  }
  const url = canvas.toDataURL("image/png");
  if (!url.startsWith(PNG_URL)) return null;
  const binary = atob(url.slice(PNG_URL.length));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function drawBackground(context: CanvasRenderingContext2D, width: number, height: number, palette: Palette): void {
  context.save();
  context.fillStyle = palette.viewportEdge;
  context.fillRect(0, 0, width, height);
  context.translate(width * 0.5, height * 0.32);
  context.scale(width * 1.2, height * 0.95);
  const gradient = context.createRadialGradient(0, 0, 0, 0, 0, 1);
  gradient.addColorStop(0, palette.viewportGlow);
  gradient.addColorStop(0.78, palette.viewportEdge);
  gradient.addColorStop(1, palette.viewportEdge);
  context.fillStyle = gradient;
  context.fillRect(-1, -1, 2, 2);
  context.restore();
}

function drawLabels(
  context: CanvasRenderingContext2D,
  labels: readonly ScreenshotLabel[],
  projector: Projector,
  { height, palette }: { height: number; palette: Palette },
): void {
  if (labels.length === 0) return;
  const scale = Math.min(2.5, Math.max(0.6, height / REFERENCE_HEIGHT));
  const placed = spreadLabels(
    labels.flatMap((label) => {
      const projected = projector.project(label.point.x, label.point.y, label.point.z);
      if (!projector.onScreen(projected)) return [];
      return [{ text: label.text, color: label.color, x: projected.x, y: projected.y }];
    }),
    scale,
  );
  const labelHeight = LABEL_HEIGHT * scale;
  context.save();
  context.font = `500 ${LABEL_FONT_SIZE * scale}px ${TOKEN_DEFAULTS["--font-mono"]}`;
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.lineWidth = Math.max(1, scale);
  for (const label of placed) {
    const labelWidthPx = labelWidth(label.text, scale);
    context.beginPath();
    context.roundRect(
      label.x - labelWidthPx / 2,
      label.y - labelHeight / 2,
      labelWidthPx,
      labelHeight,
      labelHeight / 2,
    );
    context.globalAlpha = 0.72;
    context.fillStyle = palette.surfaceDesk;
    context.fill();
    context.globalAlpha = 0.4;
    context.strokeStyle = label.color;
    context.stroke();
    context.globalAlpha = 1;
    context.fillStyle = label.color;
    context.fillText(label.text, label.x, label.y + scale * 0.5);
  }
  context.restore();
}

async function drawPins<Entry extends ScreenshotEntry>(
  context: CanvasRenderingContext2D,
  input: ScreenshotInput<Entry>,
  camera: ViewCamera,
  pass: IdPass,
  idScale: number,
): Promise<void> {
  const projector = new Projector(camera, input.width, input.height);
  const scale = Math.min(2.5, Math.max(0.6, input.height / REFERENCE_HEIGHT));
  const radius = 9 * scale;
  const pins = input.overlays.flatMap((entry) => {
    const resolved = entry.resolved;
    if (!resolved) return [];
    const point = anchorPoint(resolved);
    const projected = projector.project(point.x, point.y, point.z);
    if (!projector.onScreen(projected)) return [];
    const state = entry.overlay.pending ? "draft" : entry.overlay.state;
    const fill =
      state === "sent"
        ? input.palette.feedbackSent
        : state === "resolved"
          ? input.palette.feedbackResolved
          : input.palette.feedback;
    return [
      {
        projected,
        fill,
        x: projected.x * idScale,
        y: projected.y * idScale,
        visible: facesCamera(resolved, camera),
        test: pinVisibility(resolved, point, projected.depth, input.modelSize),
      },
    ];
  });
  const clusters = clusterPoints(pins.filter((pin) => pin.visible));
  const hidden = document.visibilityState === "hidden";
  await Promise.all(
    clusters.map(async ({ left, top, width, height, points }) => {
      // The async GPU read polls a timer, throttled in hidden windows just like PNG encoding.
      const pixels = hidden ? pass.read(left, top, width, height) : await pass.readAsync(left, top, width, height);
      for (const pin of points) pin.visible = pin.test(pixels.at(pin.x, pin.y));
    }),
  );
  for (const { projected, fill, visible } of pins) {
    context.save();
    context.globalAlpha = visible ? 1 : 0.42;
    context.beginPath();
    context.arc(projected.x, projected.y, radius, 0, Math.PI * 2);
    context.fillStyle = fill;
    context.fill();
    context.lineWidth = 2.5 * scale;
    context.strokeStyle = input.palette.surfaceDesk;
    context.stroke();
    context.restore();
  }
}
