import type { PaneDividers, ViewLayout } from "@arcue/protocol";
import type { WebGLRenderer } from "three";
import type { ViewSide } from "./math/view-side";
import { BrushCursor } from "./overlay/brush";
import { clampDivider, EVEN_DIVIDERS } from "./overlay/dividers";
import { PinLayer } from "./overlay/pins";
import type { ResolvedAnchor } from "./render/anchor-points";
import { CameraRig } from "./render/camera-rig";
import { IdPass } from "./render/id-pass";
import type { CommentOverlay } from "./viewport";

export interface OverlayEntry {
  overlay: CommentOverlay;
  key: string;
  resolved: ResolvedAnchor | null;
}

export interface PinCandidate {
  entry: OverlayEntry;
  x: number;
  y: number;
  depth: number;
  facing: boolean;
}

export interface PaneRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PaneCallbacks {
  onCameraChange: () => void;
  onPinClick: (id: string) => void;
  onPinHover: (id: string | null) => void;
}

/**
 * One camera's part of the view. The renderer draws every pane into the view's canvas; a pane owns the element above
 * its part that takes the pointer, its camera, ID pass, pins and brush.
 */
export class Pane {
  readonly element: HTMLDivElement;
  /** Takes the pointer for the camera controls, picking and painting; pins sit above it. */
  readonly surface: HTMLDivElement;
  readonly rig: CameraRig;
  readonly idPass: IdPass;
  readonly pins: PinLayer;
  readonly brush: BrushCursor;
  /** Holds the host's own controls for the pane, above its pins. */
  readonly host: HTMLDivElement;
  readonly detach: (() => void)[] = [];
  /** The side the pane was made to look from, which it keeps when the first scene is framed. */
  side: ViewSide | null;
  rect: PaneRect = { x: 0, y: 0, width: 1, height: 1 };
  readonly surfaceVisibility = new Map<string, boolean>();
  pinCandidates: PinCandidate[] = [];
  /** Grows when the scene, pose, parts, display mode or size change; the camera's revision adds to it in `version`. */
  private stamp = 0;
  private seenCameraRevision = -1;
  lastCameraRevision = -1;
  visibilityVersion = -1;
  lastVisibilityAt = 0;
  visibilityInFlight = false;
  hoverRevision = -1;
  moving = false;
  /** Looks from its side but waits for the model and a size to fit it. */
  unframed = false;

  constructor(root: HTMLElement, renderer: WebGLRenderer, side: ViewSide | null, callbacks: PaneCallbacks) {
    const document = root.ownerDocument;
    this.side = side;
    this.element = document.createElement("div");
    this.element.className = "arcue-vp-pane";
    this.surface = document.createElement("div");
    this.surface.className = "arcue-vp-surface";
    const overlay = document.createElement("div");
    overlay.className = "arcue-vp-overlay";
    this.host = document.createElement("div");
    this.host.className = "arcue-vp-pane-host";
    this.element.append(this.surface, overlay, this.host);
    root.append(this.element);
    this.rig = new CameraRig(this.surface, callbacks.onCameraChange);
    this.idPass = new IdPass(renderer);
    this.pins = new PinLayer(overlay, callbacks.onPinClick, callbacks.onPinHover);
    this.brush = new BrushCursor(overlay);
  }

  /** A number that changes whenever the scene, pose, camera or size changes, so the ID pass knows when it is stale. */
  version(): number {
    if (this.rig.revision !== this.seenCameraRevision) {
      this.seenCameraRevision = this.rig.revision;
      this.stamp++;
    }
    return this.stamp;
  }

  touch(): void {
    this.stamp++;
  }

  /** Forgets what the ID pass showed, after the scene, parts or display mode changed. */
  invalidate(): void {
    this.stamp++;
    this.idPass.invalidate();
    this.surfaceVisibility.clear();
    this.visibilityVersion = -1;
  }

  place(rect: PaneRect, edges: { right: boolean; bottom: boolean }): void {
    this.rect = rect;
    const style = this.element.style;
    style.left = `${rect.x}px`;
    style.top = `${rect.y}px`;
    style.width = `${rect.width}px`;
    style.height = `${rect.height}px`;
    this.element.classList.toggle("has-right-edge", edges.right);
    this.element.classList.toggle("has-bottom-edge", edges.bottom);
    this.stamp++;
    this.rig.setAspect(Math.max(rect.width, 1) / Math.max(rect.height, 1));
    this.idPass.setSize(rect.width, rect.height);
  }

  /** Marks the focused pane of a split view. */
  markFocused(focused: boolean): void {
    this.element.classList.toggle("is-focused", focused);
  }

  setCursor(cursor: string): void {
    if (this.surface.style.cursor !== cursor) this.surface.style.cursor = cursor;
  }

  /** The pointer's place in the pane, in CSS pixels from its top left. */
  localPoint(event: { clientX: number; clientY: number }): { x: number; y: number } {
    const rect = this.surface.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  dispose(): void {
    for (const detach of this.detach) detach();
    this.rig.dispose();
    this.idPass.dispose();
    this.pins.dispose();
    this.brush.dispose();
    this.element.remove();
  }
}

/** Where the lines between panes sit, in whole CSS pixels from the view's top left. */
export function dividerLines(width: number, height: number, dividers: PaneDividers): { x: number; y: number } {
  return {
    x: Math.round(width * clampDivider(dividers.x, width)),
    y: Math.round(height * clampDivider(dividers.y, height)),
  };
}

/** Each pane's rectangle, whole pixels that tile the view, left to right and then top to bottom. */
export function paneRects(
  layout: ViewLayout,
  width: number,
  height: number,
  dividers: PaneDividers = EVEN_DIVIDERS,
): PaneRect[] {
  const { x: left, y: top } = dividerLines(width, height, dividers);
  if (layout === "columns") {
    return [
      { x: 0, y: 0, width: left, height },
      { x: left, y: 0, width: width - left, height },
    ];
  }
  if (layout === "rows") {
    return [
      { x: 0, y: 0, width, height: top },
      { x: 0, y: top, width, height: height - top },
    ];
  }
  if (layout === "quad") {
    return [
      { x: 0, y: 0, width: left, height: top },
      { x: left, y: 0, width: width - left, height: top },
      { x: 0, y: top, width: left, height: height - top },
      { x: left, y: top, width: width - left, height: height - top },
    ];
  }
  return [{ x: 0, y: 0, width, height }];
}
