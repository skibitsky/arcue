import type {
  ComputedContext,
  DisplayMode,
  GhostFrames,
  GhostSettings,
  GhostView,
  PaneTree,
  SplitAxis,
  TimeSelection,
  ViewLayout,
} from "@arcue/protocol";
import { ArcueError, DEFAULT_GHOSTS, MAX_PANES, paneLeaves } from "@arcue/protocol";
import type { CameraAnchor, Clip, PartView, SceneDescription, SpatialAnchor, SurfaceAnchor, Vec3 } from "@arcue/scene";
import {
  clampToClip,
  defaultPartView,
  frameToSeconds,
  lastFrame,
  meshPoseAt,
  poseAt,
  posedVertex,
  secondsToFrame,
  viewLabel,
  visibleMeshes,
  worldMatrices,
} from "@arcue/scene";
import type { Vector3 } from "three";
import { Emitter } from "./events";
import type { StrokeMode } from "./interaction/paint";
import { PaintStroke } from "./interaction/paint";
import { rayTriangleWeights, roundWeights } from "./math/barycentric";
import { clusterPoints } from "./math/clusters";
import { AnchorError, anchorContext, anchorVertices } from "./math/context";
import type { GhostFrame } from "./math/ghost-frames";
import { ghostFrames, ghostFramesBySide } from "./math/ghost-frames";
import {
  advancePlayback,
  clampRange,
  clampSpeed,
  frameStart,
  type PlaybackSettings,
  playbackStart,
  resolveTimeSelection,
  shownTime,
} from "./math/playback";
import { cameraSide, sideCamera, type ViewSide } from "./math/view-side";
import { DividerHandles, type LineMove } from "./overlay/dividers";
import { installStyles } from "./overlay/styles";
import { type OverlayEntry, Pane, type PinCandidate } from "./pane";
import {
  arrangePanes,
  clampShare,
  evenShare,
  layoutOf,
  layoutTree,
  MIN_PANE,
  mapPanes,
  type PaneArrangement,
  paneSplits,
  removePaneAt,
  splitPaneAt,
} from "./pane-tree";
import type { ResolvedAnchor } from "./render/anchor-points";
import {
  anchorPoint,
  facesCamera,
  pinVisibility,
  regionRadius,
  resolveAnchor,
  triangleCorners,
} from "./render/anchor-points";
import type { GhostPose } from "./render/ghosts";
import { GhostLayer } from "./render/ghosts";
import type { IdSample } from "./render/id-pass";
import type { MeshRuntime } from "./render/model";
import { Model } from "./render/model";
import type { Palette } from "./render/palette";
import { colorBytes, readPalette } from "./render/palette";
import { Projector } from "./render/projector";
import { SkeletonOverlay } from "./render/skeleton-overlay";
import { createRenderer, extentOf, Stage, type StageExtent } from "./render/stage";
import { cameraEye } from "./render/view-camera";
import { pngBytes, renderScreenshot } from "./screenshot";
import type {
  CommentOverlay,
  Heatmap,
  PaneLayout,
  PlaybackRange,
  ScreenPosition,
  ScreenshotGhosts,
  ScreenshotOptions,
  ToolId,
  VersionDiff,
  Viewport,
  ViewportEventName,
  ViewportEvents,
  ViewportOptions,
} from "./viewport";

/** Where a point is in a pane, or null when it is off screen. */
function onScreen(projector: Projector, point: Vector3): { x: number; y: number } | null {
  const projected = projector.project(point.x, point.y, point.z);
  return projector.onScreen(projected) ? projected : null;
}

const CLICK_SLOP = 4;
/** While playing, pins are checked for hidden surface at most this often. */
const PLAYING_VISIBILITY_MS = 100;

/** The side each pane of a layout looks from when the layout is chosen, null for the free pane. */
const LAYOUT_SIDES: Record<ViewLayout, (ViewSide | null)[]> = {
  single: [null],
  columns: [null, "front"],
  rows: [null, "front"],
  quad: ["top", null, "front", "right"],
};

/** The sides a new pane looks from, the first that no pane shows. */
const SPLIT_SIDES: readonly ViewSide[] = ["front", "right", "top", "back", "left", "bottom"];

type Rgba = [number, number, number, number];

/** The heatmap's steps, from the least moved to the farthest. */
const HEAT_STEPS = 12;

/** The heatmap from a vertex that barely moved to the farthest, and the tint of a mesh only one version has. */
interface HeatStyles {
  steps: Rgba[];
  whole: Rgba;
}

interface TintStyles {
  draft: Rgba;
  draftHovered: Rgba;
  draftSelected: Rgba;
  sent: Rgba;
  sentHovered: Rgba;
  sentSelected: Rgba;
  resolved: Rgba;
  resolvedHovered: Rgba;
  resolvedSelected: Rgba;
  stroke: Rgba;
  highlight: Rgba;
}

interface Gesture {
  pane: Pane;
  pointerId: number;
  startX: number;
  startY: number;
  moved: boolean;
  comment: boolean;
  mode: StrokeMode;
}

interface Pick {
  sample: IdSample;
  runtime: MeshRuntime;
  anchor: SurfaceAnchor;
}

export class ThreeViewport implements Viewport {
  private readonly container: HTMLElement;
  private readonly root: HTMLDivElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly maxPixelRatio: number;
  private readonly emitter = new Emitter<ViewportEvents>();
  private readonly renderer;
  private readonly palette: Palette;
  private readonly tintStyles: TintStyles;
  private readonly heatStyles: HeatStyles;
  private readonly stage: Stage;
  private panes: Pane[] = [];
  private tree: PaneTree<Pane>;
  private arrangement: PaneArrangement<Pane> = { rects: [], lines: [], junctions: [] };
  private focused = 0;
  private readonly handles: DividerHandles;
  private brushRadius = 22;
  private readonly resizeObserver: ResizeObserver;
  private readonly detach: (() => void)[] = [];

  private model: Model | null = null;
  private skeleton: SkeletonOverlay | null = null;
  private ghosts: GhostLayer | null = null;
  private comparedGhosts: GhostLayer | null = null;
  private ghostView: GhostView = DEFAULT_GHOSTS;
  /** The ghosts on screen, with their frames, for their labels. */
  private shownGhosts: readonly GhostFrame[] = [];
  /** What the ghost layers were last posed for; cleared whenever a layer is made or posed for something else. */
  private ghostKey = "";
  /** The earlier version shown in the left pane while comparing. Hidden except while that pane draws. */
  private compared: Model | null = null;
  private comparedSkeleton: SkeletonOverlay | null = null;
  private compareToken = 0;
  private heatmap: (Heatmap & { maxDistance: number }) | null = null;
  /** The shown model's heatmap tints, kept to put back under each repaint of its comment tints. */
  private heatTints: { diff: VersionDiff; model: Model; tints: (Uint8Array | null)[] } | null = null;
  /** The heatmap the compared model's tints show. */
  private comparedHeat: VersionDiff | null = null;
  /** The pane the pointer last went down or wheeled in, or the focused one after a camera command. */
  private inputPane: Pane | null = null;
  /** Grows when ID pass reads in flight go stale: a new scene, part view, display mode or overlay anchors. */
  private readToken = 0;
  private loadToken = 0;
  /** The newest `setScene` is still building its model. */
  private loading = false;
  /** A clip asked for while a scene loads that the scene on screen lacks, with the time and playing state set since. */
  private awaited: { clip: string; time: number; playing: boolean } | null = null;
  private disposed = false;
  private active = true;

  private clip: Clip | null = null;
  private time = 0;
  private playing = false;
  private speed = 1;
  private loop = true;
  private range: PlaybackRange | null = null;
  private poseDirty = true;

  private displayMode: DisplayMode = "lit";
  private skeletonVisible = false;
  private partView: PartView = defaultPartView();
  private tool: ToolId = "view";

  private overlays: OverlayEntry[] = [];
  private hoveredOverlay: string | null = null;
  private highlighted: ReadonlySet<string> = new Set();
  private tintDirty = true;

  private width = 1;
  private height = 1;
  /** The container had a size once, so panes can fit the model. */
  private sized = false;
  private frameRequest = 0;
  private lastTick = 0;
  private contextLost = false;
  private stopPixelRatioWatch: () => void = () => {};

  private gesture: Gesture | null = null;
  private stroke: PaintStroke | null = null;
  /** The pane the stroke is painted in. */
  private strokePane: Pane | null = null;
  private strokeFinished = false;
  /** Where the pointer is, in the pane it is over. */
  private pointer: { x: number; y: number; pane: Pane | null } = { x: 0, y: 0, pane: null };
  private hoverScheduled = false;
  private hoverInFlight = false;
  private hoverAgain = false;
  private hoverAnchorKey = "null";
  private overModel = false;

  constructor(options: ViewportOptions) {
    this.container = options.container;
    this.maxPixelRatio = options.maxPixelRatio ?? 2;
    const document = this.container.ownerDocument;
    installStyles(document);
    if (getComputedStyle(this.container).position === "static") this.container.style.position = "relative";

    this.root = document.createElement("div");
    this.root.className = "arcue-vp";
    this.canvas = document.createElement("canvas");
    this.canvas.className = "arcue-vp-canvas";
    this.canvas.setAttribute("role", "img");
    this.canvas.setAttribute("aria-label", "3D view of the model");
    this.root.append(this.canvas);
    this.container.append(this.root);

    this.palette = readPalette(this.container);
    this.tintStyles = tintStyles(this.palette);
    this.heatStyles = heatStyles(this.palette);
    this.renderer = createRenderer(this.canvas);
    this.stage = new Stage(this.renderer, this.palette);
    const first = this.createPane(null);
    this.panes = [first];
    this.tree = first;
    this.handles = new DividerHandles(this.root, {
      origin: () => {
        const { left, top } = this.root.getBoundingClientRect();
        return { left, top };
      },
      move: (moves) => this.moveLines(moves),
      even: (lines) => this.evenLines(lines),
      done: () => this.emitter.emit("dividersChange", {}),
    });

    this.listen(this.root, "pointerdown", (event) => this.onPointerDown(event), true);
    this.listen(
      this.root,
      "wheel",
      (event) => {
        this.inputPane = this.paneOf(event.target) ?? this.inputPane;
        this.focusPaneAt(event.target);
      },
      true,
    );

    const onContextLost = (event: Event) => this.onContextLost(event);
    const onContextRestored = () => this.onContextRestored();
    this.canvas.addEventListener("webglcontextlost", onContextLost);
    this.canvas.addEventListener("webglcontextrestored", onContextRestored);
    this.detach.push(() => {
      this.canvas.removeEventListener("webglcontextlost", onContextLost);
      this.canvas.removeEventListener("webglcontextrestored", onContextRestored);
    });

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.container);
    this.watchPixelRatio();
    this.resize();
  }

  private listen<K extends keyof HTMLElementEventMap>(
    target: HTMLElement,
    type: K,
    listener: (event: HTMLElementEventMap[K]) => void,
    capture = false,
    detach = this.detach,
  ): void {
    target.addEventListener(type, listener, capture);
    detach.push(() => target.removeEventListener(type, listener, capture));
  }

  private createPane(side: ViewSide | null, earlier = false): Pane {
    const pane: Pane = new Pane(this.root, this.renderer, side, earlier, {
      onCameraChange: () => this.requestRender(),
      onPinClick: (id) => {
        this.focusPane(this.panes.indexOf(pane));
        this.emitter.emit("overlayClicked", { id });
      },
      onPinHover: (id) => this.setHoveredOverlay(id),
    });
    this.listen(pane.surface, "pointermove", (event) => this.onPointerMove(pane, event), false, pane.detach);
    this.listen(pane.surface, "pointerup", (event) => this.onPointerUp(pane, event), false, pane.detach);
    this.listen(pane.surface, "pointercancel", () => this.cancelGesture(), false, pane.detach);
    this.listen(pane.surface, "pointerleave", () => this.onPointerLeave(pane), false, pane.detach);
    pane.brush.setRadius(this.brushRadius);
    pane.pins.sync(pane.earlier ? [] : this.overlays.map((entry) => entry.overlay));
    pane.pins.setHovered(this.hoveredOverlay);
    const extent = this.extent();
    if (extent) pane.rig.setModelSize(extent.size);
    return pane;
  }

  private get focusedPane(): Pane {
    const pane = this.panes[this.focused] ?? this.panes[0];
    if (!pane) throw new Error("The view has no pane.");
    return pane;
  }

  /** Every pane's ID pass is stale after the scene, its pose, parts or display mode changed. */
  private invalidatePanes(): void {
    for (const pane of this.panes) pane.invalidate();
  }

  private paneOf(target: EventTarget | null): Pane | null {
    if (!(target instanceof Node)) return null;
    return this.panes.find((pane) => pane.element.contains(target)) ?? null;
  }

  private focusPaneAt(target: EventTarget | null): void {
    const pane = this.paneOf(target);
    if (pane && !this.gesture) this.focusPane(this.panes.indexOf(pane));
  }

  focusPane(index: number): void {
    if (this.gesture || index === this.focused || index < 0 || index >= this.panes.length) return;
    if (this.panes[index]?.earlier) return;
    this.focused = index;
    this.markFocus();
    this.emitter.emit("focusChange", { pane: index });
  }

  private markFocus(): void {
    const split = this.panes.length > 1;
    for (const [index, pane] of this.panes.entries()) {
      pane.markFocused(split && index === this.focused);
      pane.pins.setFocusable(!split || index === this.focused);
    }
  }

  setLayout(layout: ViewLayout): void {
    if (this.disposed) return;
    this.endCompare();
    if (layoutOf(this.tree) === layout) return;
    const kept = this.focusedPane;
    const base = kept.rig.destination();
    const second: ViewSide = cameraSide(base) === "front" ? "right" : "front";
    const sides = LAYOUT_SIDES[layout];
    const fresh = new Set<Pane>();
    const panes = sides.map((side) => {
      if (side === null) return kept;
      const pane = this.createPane(sides.length === 2 ? second : side);
      fresh.add(pane);
      return pane;
    });
    kept.side = null;
    this.replaceTree(layoutTree(layout, panes), fresh);
    for (const pane of fresh) if (pane.side) this.lookFromSide(pane, pane.side, base);
    this.finishLayout(panes.indexOf(kept));
  }

  setPanes(panes: PaneTree<CameraAnchor>, options?: { focused?: number }): void {
    if (this.disposed) return;
    const cameras = paneLeaves(panes);
    if (cameras.length > MAX_PANES) return;
    this.endCompare();
    const fresh = new Set<Pane>();
    const tree = mapPanes(panes, (_camera, index) => {
      const existing = this.panes[index];
      if (existing) return existing;
      const pane = this.createPane(null);
      fresh.add(pane);
      return pane;
    });
    this.replaceTree(tree, fresh);
    for (const [index, pane] of this.panes.entries()) {
      const camera = cameras[index];
      pane.side = null;
      pane.unframed = false;
      if (camera) pane.rig.setAnchor(camera, false);
    }
    this.finishLayout(options?.focused ?? 0);
  }

  splitPane(split: SplitAxis, index = this.focused): boolean {
    const target = this.panes[index];
    if (this.disposed || !target || this.comparing || this.panes.length >= MAX_PANES) return false;
    const length = split === "columns" ? target.rect.width : target.rect.height;
    if (this.sized && length < 2 * MIN_PANE) return false;
    const base = target.rig.destination();
    const shown = new Set(this.panes.map((pane) => cameraSide(pane.rig.destination())));
    const side = SPLIT_SIDES.find((candidate) => !shown.has(candidate)) ?? null;
    const added = this.createPane(side);
    this.replaceTree(splitPaneAt(this.tree, index, split, added), new Set([added]));
    if (side) this.lookFromSide(added, side, base);
    else added.rig.setAnchor(base, false);
    this.finishLayout(index + 1);
    return true;
  }

  closePane(index = this.focused): boolean {
    if (this.disposed) return false;
    if (this.comparing) {
      if (!this.panes[index]) return false;
      this.endCompare();
      return true;
    }
    const removed = removePaneAt(this.tree, index);
    if (!removed) return false;
    this.replaceTree(removed.tree, new Set());
    this.finishLayout(removed.beside);
    return true;
  }

  evenPanes(): void {
    if (this.disposed) return;
    for (const split of paneSplits(this.tree)) split.share = evenShare(split);
    this.layoutPanes();
    this.requestRender();
  }

  /**
   * Puts a new tree of panes in place, disposing the panes it leaves out and slotting the fresh ones in beside the
   * panes they follow, so that a kept pane never moves in the page and keeps the keyboard focus.
   */
  private replaceTree(tree: PaneTree<Pane>, fresh: ReadonlySet<Pane>): void {
    this.cancelGesture();
    this.dropStroke();
    this.handles.cancel();
    this.setHoveredOverlay(null);
    if (this.pointer.pane) this.onPointerLeave(this.pointer.pane);
    const panes = paneLeaves(tree);
    for (const pane of this.panes) if (!panes.includes(pane)) pane.dispose();
    for (const [index, pane] of panes.entries()) {
      if (!fresh.has(pane)) continue;
      const previous = panes[index - 1];
      if (previous) previous.element.after(pane.element);
      else panes.find((other) => !fresh.has(other))?.element.before(pane.element);
    }
    this.tree = tree;
    this.panes = panes;
    if (this.inputPane && !panes.includes(this.inputPane)) this.inputPane = null;
    this.focused = -1;
    this.layoutPanes();
  }

  private finishLayout(focused: number): void {
    const last = this.panes.length - 1;
    this.focusPane(Number.isInteger(focused) ? Math.min(Math.max(focused, 0), last) : 0);
    this.readToken++;
    this.renderNow();
    this.scheduleHover();
  }

  /**
   * Looks from a side of the model, orthographic as in Blender's quad view, fitting it once there is one and the pane
   * has its size.
   */
  private lookFromSide(pane: Pane, side: ViewSide, base: CameraAnchor): void {
    pane.rig.setAnchor({ ...sideCamera(base, side), projection: "orthographic" }, false);
    pane.unframed = true;
    this.frameUnframed();
  }

  private frameUnframed(): void {
    const model = this.model;
    if (!model || !this.sized) return;
    for (const pane of this.panes) {
      if (!pane.unframed) continue;
      pane.unframed = false;
      this.ensurePose();
      const { center, radius } = this.posedBounds(model);
      pane.rig.frameSphere(center, radius, false);
    }
  }

  paneOverlays(): HTMLElement[] {
    return this.panes.map((pane) => pane.host);
  }

  getLayout(): PaneLayout {
    const panes = mapPanes(this.tree, (pane) => pane.rig.destination());
    const compared = this.panes.findIndex((pane) => pane.earlier);
    return { panes, cameras: paneLeaves(panes), focused: this.focused, compared: compared < 0 ? null : compared };
  }

  private get comparing(): boolean {
    return this.panes.some((pane) => pane.earlier);
  }

  async setCompare(scene: SceneDescription | null): Promise<void> {
    if (this.disposed) return;
    if (!scene) {
      this.endCompare();
      return;
    }
    const token = ++this.compareToken;
    const model = await Model.build(scene, this.palette, this.renderer.capabilities.getMaxAnisotropy());
    if (token !== this.compareToken || this.disposed) {
      model.dispose();
      return;
    }
    this.replaceCompared(model);
    if (!this.comparing) {
      const kept = this.focusedPane;
      const earlier = this.createPane(null, true);
      earlier.rig.setAnchor(kept.rig.getAnchor(), false);
      kept.side = null;
      this.replaceTree({ split: "columns", share: 0.5, first: earlier, second: kept }, new Set([earlier]));
      this.finishLayout(1);
    } else {
      this.renderNow();
    }
    if (this.playing) this.requestRender();
  }

  setHeatmap(heatmap: Heatmap | null): void {
    const current = this.heatmap;
    const same =
      heatmap?.diff === current?.diff && heatmap?.older === current?.older && heatmap?.newer === current?.newer;
    if (this.disposed || same) return;
    const maxDistance = heatmap?.diff.meshes.reduce((farthest, mesh) => Math.max(farthest, mesh.maxDistance), 0) ?? 0;
    this.heatmap = heatmap ? { ...heatmap, maxDistance } : null;
    this.heatTints = null;
    this.tintDirty = true;
    this.requestRender();
  }

  /** The heatmap while the view shows the versions it measured. */
  private shownHeat(): (Heatmap & { maxDistance: number }) | null {
    const heatmap = this.heatmap;
    if (!heatmap || this.model?.scene !== heatmap.newer || this.compared?.scene !== heatmap.older) return null;
    return heatmap;
  }

  /** Puts the shown version alone again, in the pane that showed it. */
  private endCompare(): void {
    this.compareToken++;
    this.replaceCompared(null);
    const index = this.panes.findIndex((pane) => pane.earlier);
    if (index < 0) return;
    const removed = removePaneAt(this.tree, index);
    if (!removed) return;
    this.replaceTree(removed.tree, new Set());
    this.finishLayout(removed.beside);
  }

  private replaceCompared(model: Model | null): void {
    this.compared?.dispose();
    this.comparedSkeleton?.dispose();
    this.comparedGhosts?.dispose();
    this.compared = model;
    this.comparedSkeleton = null;
    this.comparedGhosts = null;
    this.ghostKey = "";
    this.comparedHeat = null;
    this.poseDirty = true;
    this.tintDirty = true;
    if (model) {
      model.root.visible = false;
      this.stage.scene.add(model.root);
      model.setDisplayMode(this.displayMode);
      model.setVisibleMeshes(visibleMeshes(model.scene.parts, this.partView));
      this.comparedSkeleton = new SkeletonOverlay(model.scene, this.palette.text);
      this.comparedSkeleton.object.visible = false;
      this.stage.scene.add(this.comparedSkeleton.object);
      this.comparedGhosts = new GhostLayer(model);
      this.comparedGhosts.root.visible = false;
      this.stage.scene.add(this.comparedGhosts.root);
    }
    this.fitStage();
  }

  /**
   * Keeps the panes of a comparison on one camera: the pane whose camera moved since they last matched leads; when both
   * did, the one under a gesture, then the one last pressed or wheeled in.
   */
  private linkCameras(): void {
    if (!this.comparing) return;
    const moved = this.panes.filter((pane) => pane.rig.revision !== pane.linkedRevision);
    if (moved.length > 0) {
      const leader =
        moved.length === 1
          ? moved[0]
          : (moved.find((pane) => pane === this.gesture?.pane) ??
            moved.find((pane) => pane === this.inputPane) ??
            this.focusedPane);
      const anchor = leader?.rig.getAnchor();
      if (anchor) for (const pane of this.panes) if (pane !== leader) pane.rig.setAnchor(anchor, false);
    }
    for (const pane of this.panes) pane.linkedRevision = pane.rig.revision;
  }

  /** The room the shown model takes, and the compared one too while comparing. */
  private extent(): StageExtent | null {
    const shown = this.model?.scene.bounds;
    const compared = this.compared?.scene.bounds;
    if (!shown || !compared) return shown ? extentOf(shown) : compared ? extentOf(compared) : null;
    const [a, b] = [shown.min, compared.min];
    const [c, d] = [shown.max, compared.max];
    return extentOf({
      min: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2])],
      max: [Math.max(c[0], d[0]), Math.max(c[1], d[1]), Math.max(c[2], d[2])],
    });
  }

  private fitStage(): void {
    const extent = this.extent();
    if (!extent) return;
    this.stage.fit(extent);
    for (const pane of this.panes) pane.rig.setModelSize(extent.size);
  }

  paneSize(): { width: number; height: number } {
    const { width, height } = this.focusedPane.rect;
    return { width, height };
  }

  async setScene(scene: SceneDescription | null): Promise<void> {
    if (this.disposed) return;
    const token = ++this.loadToken;
    this.loading = scene !== null;
    if (!scene) {
      this.awaited = null;
      this.replaceModel(null);
      this.renderNow();
      return;
    }
    const model = await Model.build(scene, this.palette, this.renderer.capabilities.getMaxAnisotropy()).finally(() => {
      if (token === this.loadToken) this.loading = false;
    });
    if (token !== this.loadToken || this.disposed) {
      model.dispose();
      return;
    }
    const first = this.model === null;
    const awaited = this.awaited;
    this.awaited = null;
    const name = awaited ? awaited.clip : (this.clip?.name ?? null);
    const kept = name === null ? null : (scene.clips.find((clip) => clip.name === name) ?? null);
    this.clip = kept;
    this.time = kept ? clampToClip(awaited ? awaited.time : this.time, kept) : 0;
    this.range = kept ? clampRange(this.range, kept.duration) : null;
    this.playing = (awaited ? awaited.playing : this.playing) && playable(kept);
    this.replaceModel(model);
    this.fitStage();
    if (first) {
      const extent = extentOf(scene.bounds);
      const radius = Math.hypot(...scene.bounds.max.map((max, axis) => max - (scene.bounds.min[axis] ?? 0))) / 2;
      const center: Vec3 = [extent.center.x, extent.center.y, extent.center.z];
      const free = this.panes.find((pane) => pane.side === null) ?? this.focusedPane;
      free.rig.frameInitial(center, radius);
      const base = free.rig.destination();
      for (const pane of this.panes) if (pane.side) this.lookFromSide(pane, pane.side, base);
    }
    this.renderNow();
    if (this.playing) this.requestRender();
    this.emitTime();
  }

  private replaceModel(model: Model | null): void {
    this.cancelGesture();
    this.dropStroke();
    this.setHoveredOverlay(null);
    this.model?.dispose();
    this.skeleton?.dispose();
    this.ghosts?.dispose();
    this.ghosts = null;
    this.ghostKey = "";
    this.model = model;
    this.skeleton = null;
    this.heatTints = null;
    this.readToken++;
    this.poseDirty = true;
    this.invalidatePanes();
    if (model) {
      this.stage.scene.add(model.root);
      model.setDisplayMode(this.displayMode);
      model.setVisibleMeshes(visibleMeshes(model.scene.parts, this.partView));
      this.skeleton = new SkeletonOverlay(model.scene, this.palette.text);
      this.skeleton.object.visible = this.skeletonVisible;
      this.stage.scene.add(this.skeleton.object);
      this.ghosts = new GhostLayer(model);
      this.stage.scene.add(this.ghosts.root);
    } else {
      this.clip = null;
      this.time = 0;
      this.playing = false;
      this.range = null;
    }
    this.overlays = this.overlays.map((entry) => this.resolveEntry(entry.overlay));
    this.syncPins();
    this.tintDirty = true;
  }

  setClip(name: string | null): void {
    if (this.disposed) return;
    const clip = name === null ? null : (this.model?.scene.clips.find((candidate) => candidate.name === name) ?? null);
    this.awaited =
      this.loading && name !== null && clip === null
        ? { clip: name, time: 0, playing: this.awaited?.playing ?? this.playing }
        : null;
    if (clip === this.clip) return;
    this.clip = clip;
    this.time = 0;
    this.range = null;
    if (!playable(clip)) this.playing = false;
    this.poseDirty = true;
    this.lastTick = 0;
    this.requestRender();
    this.emitTime();
  }

  setTime(seconds: number): void {
    if (this.disposed) return;
    if (this.awaited) this.awaited.time = seconds;
    const time = this.clip ? clampToClip(seconds, this.clip) : 0;
    if (time === this.time && !this.playing) {
      this.emitTime();
      return;
    }
    this.time = time;
    this.poseDirty = true;
    this.requestRender();
    this.emitTime();
  }

  setPlaying(playing: boolean): void {
    if (this.disposed) return;
    if (this.awaited) this.awaited.playing = playing;
    const next = playing && playable(this.clip);
    if (next && !this.playing && this.clip) {
      this.time = playbackStart(this.time, this.clip.duration, this.playbackSettings());
      this.poseDirty = true;
    }
    if (!next && this.playing && this.clip) {
      this.time = frameStart(this.shownTime(), this.clip);
      this.poseDirty = true;
    }
    this.playing = next;
    this.lastTick = 0;
    this.requestRender();
    this.emitTime();
  }

  setSpeed(speed: number): void {
    if (this.disposed) return;
    this.speed = clampSpeed(speed);
  }

  setActive(active: boolean): void {
    if (this.disposed || active === this.active) return;
    this.active = active;
    this.lastTick = 0;
    if (!active) {
      cancelAnimationFrame(this.frameRequest);
      this.frameRequest = 0;
      this.cancelGesture();
      return;
    }
    this.resize();
    this.requestRender();
  }

  setLoop(loop: boolean): void {
    if (this.disposed) return;
    this.loop = loop;
    if (this.ghostView.shown) {
      this.poseDirty = true;
      this.requestRender();
    }
  }

  setPlaybackRange(range: PlaybackRange | null): void {
    if (this.disposed) return;
    this.range = range ? { start: range.start, end: range.end } : null;
    if (this.ghostView.shown) this.poseDirty = true;
    if (this.playing || this.ghostView.shown) this.requestRender();
  }

  private playbackSettings(): PlaybackSettings {
    return { speed: this.speed, loop: this.loop, range: this.range };
  }

  private emitTime(): void {
    this.emitter.emit("time", { seconds: this.shownTime(), playing: this.playing });
  }

  /** The time of the pose on screen; the playback clock can run a frame past the end while that frame shows. */
  private shownTime(): number {
    return this.clip ? shownTime(this.time, this.clip, this.range) : 0;
  }

  setDisplayMode(mode: DisplayMode): void {
    if (this.disposed || mode === this.displayMode) return;
    this.displayMode = mode;
    this.model?.setDisplayMode(mode);
    this.compared?.setDisplayMode(mode);
    this.readToken++;
    this.invalidatePanes();
    this.requestRender();
    this.scheduleHover();
  }

  setSkeletonVisible(visible: boolean): void {
    if (this.disposed) return;
    this.skeletonVisible = visible;
    if (this.skeleton) this.skeleton.object.visible = visible;
    this.requestRender();
  }

  setPartView(view: PartView): void {
    if (this.disposed) return;
    this.partView = { ...view, hidden: [...view.hidden], shown: [...view.shown] };
    this.compared?.setVisibleMeshes(visibleMeshes(this.compared.scene.parts, this.partView));
    this.comparedGhosts?.syncVisibility();
    if (this.compared) this.requestRender();
    const model = this.model;
    if (!model) return;
    this.cancelGesture();
    model.setVisibleMeshes(visibleMeshes(model.scene.parts, this.partView));
    this.ghosts?.syncVisibility();
    this.readToken++;
    this.invalidatePanes();
    this.overlays = this.overlays.map((entry) => this.resolveEntry(entry.overlay));
    this.syncPins();
    this.tintDirty = true;
    this.requestRender();
    this.scheduleHover();
  }

  setTool(tool: ToolId): void {
    if (this.disposed || tool === this.tool) return;
    this.tool = tool;
    this.cancelGesture();
    this.updateBrush();
    this.updateCursor();
  }

  setBrushSize(radius: number): void {
    if (this.disposed) return;
    for (const pane of this.panes) pane.brush.setRadius(radius);
    this.brushRadius = this.focusedPane.brush.size;
    this.pointer.pane?.brush.moveTo(this.pointer.x, this.pointer.y);
  }

  getCamera(): CameraAnchor {
    return this.focusedPane.rig.destination();
  }

  setCamera(camera: CameraAnchor, options?: { animate?: boolean }): void {
    if (this.disposed) return;
    this.inputPane = this.focusedPane;
    this.focusedPane.rig.setAnchor(camera, this.active && (options?.animate ?? false));
    this.requestRender();
  }

  frame(target?: SpatialAnchor | null, options?: { animate?: boolean }): void {
    const model = this.model;
    if (!model) return;
    this.ensurePose();
    const animate = this.active && (options?.animate ?? false);
    const extent = extentOf(model.scene.bounds);
    const resolved = target ? resolveAnchor(model, target) : null;
    const rig = this.focusedPane.rig;
    this.inputPane = this.focusedPane;
    if (resolved?.kind === "surface") {
      const point = anchorPoint(resolved);
      rig.frameSphere([point.x, point.y, point.z], Math.max(extent.size * 0.08, 0.01), animate);
    } else if (resolved?.kind === "region") {
      const center = anchorPoint(resolved);
      const radius = Math.max(regionRadius(resolved, center) * 1.15, extent.size * 0.04);
      rig.frameSphere([center.x, center.y, center.z], radius, animate);
    } else {
      const { center, radius } = this.posedBounds(model);
      rig.frameSphere(center, radius, animate);
    }
    this.requestRender();
  }

  private posedBounds(model: Model): { center: Vec3; radius: number } {
    const min = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
    const max = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];
    const point = new Float64Array(3);
    for (const runtime of model.meshes) {
      if (!runtime.visible) continue;
      const count = runtime.data.positions.length / 3;
      for (let vertex = 0; vertex < count; vertex++) {
        runtime.posed.get(vertex, point);
        for (let axis = 0; axis < 3; axis++) {
          const value = point[axis] ?? 0;
          if (value < (min[axis] ?? 0)) min[axis] = value;
          if (value > (max[axis] ?? 0)) max[axis] = value;
        }
      }
    }
    const [x0 = 0, y0 = 0, z0 = 0] = min;
    const [x1 = 0, y1 = 0, z1 = 0] = max;
    if (x0 > x1) {
      const extent = extentOf(model.scene.bounds);
      return { center: [extent.center.x, extent.center.y, extent.center.z], radius: extent.size / 2 };
    }
    return {
      center: [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2],
      radius: Math.max(Math.hypot(x1 - x0, y1 - y0, z1 - z0) / 2, 0.005),
    };
  }

  setHighlight(meshes: readonly string[] | null): void {
    if (this.disposed) return;
    const next = new Set(meshes ?? []);
    if (next.size === this.highlighted.size && [...next].every((path) => this.highlighted.has(path))) return;
    this.highlighted = next;
    this.tintDirty = true;
    this.requestRender();
  }

  setOverlays(overlays: readonly CommentOverlay[]): void {
    if (this.disposed) return;
    const hadTint = this.strokeFinished || this.overlays.some((entry) => entry.resolved?.kind === "region");
    const previous = new Map(this.overlays.map((entry) => [entry.overlay.id, entry]));
    let anchorsChanged = overlays.length !== this.overlays.length;
    let changed = this.strokeFinished || anchorsChanged;
    this.overlays = overlays.map((overlay, index) => {
      const key = anchorKey(overlay.anchor);
      const old = previous.get(overlay.id);
      const same = old?.key === key;
      if (!same || old?.overlay.state !== overlay.state || old.overlay.selected !== overlay.selected) changed = true;
      if (old?.overlay.pending !== overlay.pending) changed = true;
      if (old?.overlay.number !== overlay.number || this.overlays[index]?.overlay.id !== overlay.id) changed = true;
      if (!same) {
        for (const pane of this.panes) pane.surfaceVisibility.delete(overlay.id);
        anchorsChanged = true;
      }
      return same && old ? { overlay: { ...overlay }, key, resolved: old.resolved } : this.resolveEntry(overlay);
    });
    const ids = new Set(overlays.map((overlay) => overlay.id));
    for (const pane of this.panes)
      for (const id of pane.surfaceVisibility.keys()) if (!ids.has(id)) pane.surfaceVisibility.delete(id);
    if (anchorsChanged) this.readToken++;
    if (this.strokeFinished) {
      this.stroke = null;
      this.strokeFinished = false;
    }
    if (!changed) return;
    this.syncPins();
    for (const pane of this.panes) pane.visibilityVersion = -1;
    if (hadTint || this.overlays.some((entry) => entry.resolved?.kind === "region")) this.tintDirty = true;
    if (this.tintDirty || this.poseDirty) {
      this.requestRender();
      return;
    }
    // Surface pins are DOM overlays. Only a painted region changes the model's pixels.
    if (this.frameRequest || !this.active || this.contextLost) return;
    for (const pane of this.panes) {
      if (pane.earlier) continue;
      this.placePins(pane);
      this.checkVisibility(pane);
    }
  }

  private resolveEntry(overlay: CommentOverlay): OverlayEntry {
    return {
      overlay: { ...overlay },
      key: anchorKey(overlay.anchor),
      resolved: this.model ? resolveAnchor(this.model, overlay.anchor) : null,
    };
  }

  /** A hovered pin that goes away sends no pointerleave, so it stops being hovered here. */
  private syncPins(): void {
    const overlays = this.overlays.map((entry) => entry.overlay);
    for (const pane of this.panes) pane.pins.sync(pane.earlier ? [] : overlays);
    const hovered = this.hoveredOverlay;
    if (hovered !== null && !this.overlays.some((entry) => entry.overlay.id === hovered)) this.setHoveredOverlay(null);
  }

  private setHoveredOverlay(id: string | null): void {
    if (id === this.hoveredOverlay) return;
    const previous = this.hoveredOverlay;
    this.hoveredOverlay = id;
    for (const pane of this.panes) pane.pins.setHovered(id);
    const changedTint = this.overlays.some(
      (entry) => entry.resolved?.kind === "region" && (entry.overlay.id === previous || entry.overlay.id === id),
    );
    if (!changedTint) return;
    this.tintDirty = true;
    this.requestRender();
  }

  private projection(anchor: SpatialAnchor) {
    const model = this.model;
    if (!model) return null;
    this.ensurePose();
    const pane = this.focusedPane;
    const camera = pane.rig.view;
    camera.updateMatrixWorld();
    const resolved = resolveAnchor(model, anchor);
    if (!resolved) return null;
    const projector = new Projector(camera, pane.rect.width, pane.rect.height);
    const point = anchorPoint(resolved);
    const projected = projector.project(point.x, point.y, point.z);
    if (!projector.onScreen(projected)) return null;
    return { pane, camera, resolved, point, projected, x: pane.rect.x + projected.x, y: pane.rect.y + projected.y };
  }

  projectAnchor(anchor: SpatialAnchor): { x: number; y: number } | null {
    const position = this.projection(anchor);
    return position && { x: position.x, y: position.y };
  }

  screenPosition(anchor: SpatialAnchor): ScreenPosition | null {
    const position = this.projection(anchor);
    if (!position) return null;
    const { pane, camera, resolved, point, projected, x, y } = position;
    let visible = facesCamera(resolved, camera);
    if (visible) {
      pane.idPass.render(this.stage.scene, camera, pane.version());
      const sample = pane.idPass.read(projected.x, projected.y, 1, 1).at(projected.x, projected.y);
      visible = this.judgeVisible(resolved, point, projected.depth, sample);
    }
    return { x, y, visible };
  }

  on<Name extends ViewportEventName>(name: Name, listener: (payload: ViewportEvents[Name]) => void): () => void {
    return this.emitter.on(name, listener);
  }

  computeContext(anchor: SpatialAnchor | null, time: TimeSelection): ComputedContext {
    const model = this.model;
    const camera = this.focusedPane.rig.destination();
    const label = viewLabel(camera.position, camera.target, camera.projection);
    if (!model) throw new ArcueError("unavailable", "No scene is shown.");
    const at = resolveTimeSelection(model.scene.clips, time);
    if (!at)
      throw new ArcueError("not-found", `The scene has no clip named "${time.kind === "none" ? "" : time.clip}".`);
    if (!anchor) return { vertexCount: 0, bones: [], centroid: null, joints: [], viewLabel: label };
    const runtime = model.meshByPath.get(anchor.mesh);
    if (!runtime) throw new ArcueError("not-found", `The scene has no mesh at "${anchor.mesh}".`);
    if (!runtime.visible) throw new ArcueError("not-found", `The mesh at "${anchor.mesh}" is hidden.`);
    const scene = model.scene;
    const pose = poseAt(scene, at.clip, at.seconds);
    const worlds = worldMatrices(scene.nodes, pose);
    const meshPose = meshPoseAt(scene, runtime.node, runtime.index, pose, worlds);
    try {
      const context = anchorContext({
        scene,
        mesh: runtime.data,
        meshNode: runtime.node,
        target: anchorVertices(anchor, runtime.data),
        representatives: runtime.representatives,
        worlds,
        posedSource: (vertex, out) => {
          const rendered = runtime.representatives[vertex] ?? -1;
          if (rendered >= 0) {
            posedVertex(runtime.posedMesh, rendered, meshPose, out);
            return;
          }
          out.set(runtime.data.restPositions.subarray(vertex * 3, vertex * 3 + 3));
        },
      });
      return { ...context, viewLabel: label };
    } catch (error) {
      if (error instanceof AnchorError) throw new ArcueError("invalid-input", error.message, { cause: error });
      throw error;
    }
  }

  async screenshot(options: ScreenshotOptions): Promise<Uint8Array> {
    if (this.disposed) throw new ArcueError("unavailable", "The 3D view is closed.");
    if (this.contextLost) throw new ArcueError("unavailable", "The 3D view lost its graphics context.");
    const earlier = options.earlier !== undefined;
    const model = earlier ? this.compared : this.model;
    if (earlier && (!model || model.scene !== options.earlier || !this.comparing)) {
      throw new ArcueError("conflict", "The earlier version is no longer on screen.");
    }
    const time = options.time && model ? resolveTimeSelection(model.scene.clips, options.time) : null;
    if (options.time && model && !time) {
      throw new ArcueError("not-found", "The screenshot's clip is not in the scene.");
    }
    const still = earlier ? { clip: null, frames: [] } : this.stillGhosts(options);
    this.ensurePose();
    const liveGhosts = this.shownGhosts;
    const neutral = earlier || options.neutral ? model : null;
    let canvas: Promise<HTMLCanvasElement>;
    try {
      if (earlier) this.showVersion(true);
      if (neutral) this.showNeutral(neutral, true);
      this.poseGhostLayers(still.clip, still.frames);
      canvas = renderScreenshot({
        renderer: this.renderer,
        scene: this.stage.scene,
        cameraAnchor: options.camera ?? this.focusedPane.rig.getAnchor(),
        width: Math.min(4096, Math.max(1, Math.round(options.width))),
        height: Math.min(4096, Math.max(1, Math.round(options.height))),
        palette: this.palette,
        modelSize: this.extent()?.size ?? 1,
        skeleton: this.skeletonVisible && !neutral,
        setPose: (clip, seconds) => {
          model?.applyPose(clip, seconds);
          if (model && this.skeletonVisible && !neutral) this.skeleton?.update(model.worlds);
        },
        pose: time,
        overlays: model && !earlier ? (options.overlays ?? []).map((overlay) => this.resolveEntry(overlay)) : [],
        paintTint: (entries) => {
          if (!earlier || !model) return this.paintTint(entries, null, new Set());
          this.comparedHeat = null;
          for (const runtime of model.meshes) {
            runtime.tint.clear();
            runtime.tint.upload();
          }
        },
        labels: (project) => {
          const points = this.ghosts?.labelPoints(project) ?? [];
          return still.frames
            .flatMap((ghost, index) => {
              const point = points[index];
              return point ? [{ ghost, point }] : [];
            })
            .sort((a, b) => a.ghost.distance - b.ghost.distance)
            .map(({ ghost, point }) => ({ text: `f${ghost.frame}`, color: this.ghostColor(ghost), point }));
        },
      });
    } finally {
      if (neutral) this.showNeutral(neutral, false);
      if (earlier) {
        this.showVersion(false);
        if (time) this.applyComparedPose();
      } else if (model && time) model.applyPose(this.clip, this.shownTime());
      this.poseGhostLayers(this.clip, liveGhosts);
      this.tintDirty = true;
      this.renderNow();
    }
    const png = await pngBytes(await canvas);
    if (!png) throw new ArcueError("internal", "The browser could not encode the screenshot.");
    return png;
  }

  /** Draws the model lit with its default parts and no skeleton for a screenshot, or as the view shows it again. */
  private showNeutral(model: Model, neutral: boolean): void {
    model.setDisplayMode(neutral ? "lit" : this.displayMode);
    model.setVisibleMeshes(visibleMeshes(model.scene.parts, neutral ? undefined : this.partView));
    const earlier = model === this.compared;
    const ghosts = earlier ? this.comparedGhosts : this.ghosts;
    const skeleton = earlier ? this.comparedSkeleton : this.skeleton;
    ghosts?.syncVisibility();
    if (skeleton) skeleton.object.visible = !neutral && this.skeletonVisible;
  }

  private requestRender(): void {
    if (this.frameRequest || this.disposed || this.contextLost || !this.active) return;
    this.frameRequest = requestAnimationFrame((now) => this.tick(now));
  }

  private tick(now: number): void {
    this.frameRequest = 0;
    if (this.disposed || !this.active) return;
    const dt = this.lastTick ? Math.min((now - this.lastTick) / 1000, 0.1) : 0;
    this.lastTick = now;
    let again = false;
    let timeChanged = false;
    if (this.playing && this.clip) {
      const step = advancePlayback(this.time, dt, this.clip, this.playbackSettings());
      timeChanged = step.time !== this.time || step.playing !== this.playing;
      this.time = step.time;
      this.playing = step.playing;
      this.poseDirty = this.poseDirty || timeChanged;
      again = step.playing;
    }
    for (const pane of this.panes) {
      pane.moving = pane.rig.step(now);
      if (pane.moving) again = true;
    }
    this.renderNow();
    if (timeChanged) this.emitTime();
    if (again || this.stroke?.hasPending) this.requestRender();
    else this.lastTick = 0;
  }

  private ensurePose(): void {
    if (!this.poseDirty) return;
    this.poseDirty = false;
    for (const pane of this.panes) pane.touch();
    this.model?.applyPose(this.clip, this.shownTime());
    this.applyComparedPose();
    this.poseGhostLayers(
      this.clip,
      this.ghostsAt(this.clip, this.shownTime(), this.rangeFrames(), this.ghostView, this.playing),
    );
  }

  private applyComparedPose(): void {
    const compared = this.compared;
    if (!compared) return;
    const name = this.clip?.name;
    const clip =
      name === undefined ? null : (compared.scene.clips.find((candidate) => candidate.name === name) ?? null);
    const frame = this.clip ? this.shownTime() * this.clip.fps : 0;
    compared.applyPose(clip, clip ? clampToClip(frameToSeconds(frame, clip.fps), clip) : 0);
  }

  setGhosts(ghosts: GhostView): void {
    if (this.disposed) return;
    this.ghostView = { ...ghosts };
    this.poseDirty = true;
    this.requestRender();
  }

  ghostFrames(options: ScreenshotGhosts): GhostFrames {
    return ghostFramesBySide(this.stillGhosts(options).frames);
  }

  /**
   * The ghosts a screenshot draws: around its frame or across its range, or the playback range when it shows the time on
   * screen, with the view's settings unless `ghosts` changes them.
   */
  private stillGhosts(options: ScreenshotGhosts): {
    clip: Clip | null;
    frames: GhostFrame[];
  } {
    const settings = this.stillGhostSettings(options.ghosts);
    const model = this.model;
    if (!settings || !model) return { clip: null, frames: [] };
    const selection = options.time;
    const time = selection ? resolveTimeSelection(model.scene.clips, selection) : null;
    const clip = selection ? (time?.clip ?? null) : this.clip;
    if (!clip) return { clip: null, frames: [] };
    const last = lastFrame(clip);
    const range =
      selection?.kind === "range"
        ? { start: Math.min(selection.start, last), end: Math.min(selection.end, last) }
        : selection
          ? null
          : this.rangeFrames();
    const seconds = time ? time.seconds : this.shownTime();
    return {
      clip,
      frames: ghostFrames({
        settings,
        last,
        fps: clip.fps,
        frame: secondsToFrame(seconds, clip.fps, !time && this.playing ? "down" : "nearest"),
        range,
        loop: this.loop,
      }),
    };
  }

  private stillGhostSettings(ghosts: Partial<GhostSettings> | null | undefined): GhostSettings | null {
    if (ghosts === null) return null;
    if (ghosts === undefined) return this.ghostView.shown ? this.ghostView : null;
    return { ...this.ghostView, ...ghosts };
  }

  /**
   * The ghosts to draw at a time of the clip on screen: around its frame or across the range, as `settings` say. While
   * the clip plays, ghosts around the frame hide. `range` is the range ghosts stay in, in frames.
   */
  private ghostsAt(
    clip: Clip | null,
    seconds: number,
    range: { start: number; end: number } | null,
    settings: GhostView,
    playing: boolean,
  ): GhostFrame[] {
    if (!settings.shown || !clip || (playing && settings.mode === "around")) return [];
    return ghostFrames({
      settings,
      last: lastFrame(clip),
      fps: clip.fps,
      frame: secondsToFrame(seconds, clip.fps, playing ? "down" : "nearest"),
      range,
      loop: this.loop,
    });
  }

  /** The frames of the playback range, the range ghosts stay in. */
  private rangeFrames(): { start: number; end: number } | null {
    const clip = this.clip;
    const range = this.range && clip ? clampRange(this.range, clip.duration) : null;
    if (!range || !clip) return null;
    return { start: secondsToFrame(range.start, clip.fps), end: secondsToFrame(range.end, clip.fps) };
  }

  /** Poses the ghosts of the model on screen and of the compared version for the clip and time. */
  private poseGhostLayers(clip: Clip | null, frames: readonly GhostFrame[]): void {
    const key = `${clip?.name ?? ""}|${frames.map((ghost) => `${ghost.frame}${ghost.side}${ghost.distance}`).join(",")}`;
    if (key === this.ghostKey) return;
    this.ghostKey = key;
    this.shownGhosts = frames;
    const poses = frames.map((ghost) => this.ghostPose(ghost, clip));
    this.ghosts?.set(poses, clip);
    const compared = this.compared;
    if (!this.comparedGhosts || !compared) return;
    const comparedClip = clip ? (compared.scene.clips.find((candidate) => candidate.name === clip.name) ?? null) : null;
    this.comparedGhosts.set(
      comparedClip ? frames.map((ghost) => this.ghostPose(ghost, comparedClip)) : [],
      comparedClip,
    );
  }

  /** Nearer ghosts are stronger, and later ones draw over earlier ones. */
  private ghostPose(ghost: GhostFrame, clip: Clip | null): GhostPose {
    return {
      seconds: clip ? clampToClip(frameToSeconds(ghost.frame, clip.fps), clip) : 0,
      color: this.ghostColor(ghost),
      opacity: 0.72 - 0.32 * ghost.distance,
    };
  }

  private ghostColor(ghost: GhostFrame): string {
    return ghost.side === "before" ? this.palette.ghostBefore : this.palette.ghostAfter;
  }

  /**
   * Draws each pane's part of the canvas with its camera. The shadow map follows the pose, not the camera, so only the
   * first pane updates it.
   */
  private renderNow(): void {
    if (this.contextLost) return;
    this.ensurePose();
    if (this.stroke?.hasPending) this.processStroke();
    if (this.tintDirty) this.updateTint();
    if (this.skeletonVisible) {
      if (this.model) this.skeleton?.update(this.model.worlds);
      if (this.compared) this.comparedSkeleton?.update(this.compared.worlds);
    }
    this.linkCameras();
    const split = this.panes.length > 1;
    const shadows = this.renderer.shadowMap;
    try {
      for (const [index, pane] of this.panes.entries()) {
        const camera = pane.rig.view;
        camera.updateMatrixWorld();
        if (split) {
          const { x, y, width, height } = pane.rect;
          this.renderer.setViewport(x, this.height - y - height, width, height);
          this.renderer.setScissor(x, this.height - y - height, width, height);
          this.renderer.setScissorTest(true);
          shadows.autoUpdate = index === 0 || this.compared !== null;
        }
        this.showVersion(pane.earlier);
        this.renderer.render(this.stage.scene, camera);
      }
    } finally {
      this.showVersion(false);
      if (split) {
        shadows.autoUpdate = true;
        this.renderer.setScissorTest(false);
        this.renderer.setViewport(0, 0, this.width, this.height);
      }
    }
    for (const [index, pane] of this.panes.entries()) {
      if (!pane.earlier) this.placePins(pane);
      this.placeGhostLabels(pane);
      if (pane.rig.revision !== pane.lastCameraRevision) {
        pane.lastCameraRevision = pane.rig.revision;
        this.emitter.emit("cameraChange", { camera: pane.rig.getAnchor(), pane: index });
      }
    }
    for (const pane of this.panes) if (!pane.earlier) this.checkVisibility(pane);
    const hovered = this.pointer.pane;
    if (hovered && !this.playing && !hovered.moving && !this.gesture && hovered.version() !== hovered.hoverVersion) {
      this.scheduleHover();
    }
  }

  /** Shows the compared version in place of the shown one while the earlier pane draws, and the shown one otherwise. */
  private showVersion(earlier: boolean): void {
    const compared = earlier && this.compared !== null;
    if (this.model) this.model.root.visible = !compared;
    if (this.ghosts) this.ghosts.root.visible = !compared;
    if (this.comparedGhosts) this.comparedGhosts.root.visible = compared;
    if (this.skeleton) this.skeleton.object.visible = this.skeletonVisible && !compared;
    if (this.compared) this.compared.root.visible = compared;
    if (this.comparedSkeleton) this.comparedSkeleton.object.visible = this.skeletonVisible && compared;
  }

  private resize(): void {
    const width = this.container.clientWidth;
    const height = this.container.clientHeight;
    if (width <= 0 || height <= 0 || this.disposed) return;
    const ratio = Math.min(window.devicePixelRatio || 1, this.maxPixelRatio);
    if (this.sized && width === this.width && height === this.height && ratio === this.renderer.getPixelRatio()) return;
    this.width = width;
    this.height = height;
    this.sized = true;
    this.renderer.setDrawingBufferSize(width, height, ratio);
    this.layoutPanes();
    this.frameUnframed();
    this.renderNow();
  }

  private moveLines(moves: readonly LineMove[]): void {
    if (this.disposed) return;
    for (const { line, at } of moves) {
      const placed = this.arrangement.lines[line];
      if (placed) placed.split.share = clampShare(placed.split, (at - placed.start) / placed.length, placed.length);
    }
    this.layoutPanes();
    this.requestRender();
  }

  private evenLines(lines: readonly number[]): void {
    if (this.disposed) return;
    for (const line of lines) {
      const split = this.arrangement.lines[line]?.split;
      if (split) split.share = evenShare(split);
    }
    this.layoutPanes();
    this.requestRender();
  }

  private layoutPanes(): void {
    const arrangement = arrangePanes(this.tree, this.width, this.height);
    this.arrangement = arrangement;
    this.handles.place(arrangement.lines, arrangement.junctions);
    for (const [index, pane] of this.panes.entries()) {
      const rect = arrangement.rects[index];
      if (!rect) continue;
      pane.place(rect, {
        right: rect.x + rect.width < this.width,
        bottom: rect.y + rect.height < this.height,
      });
    }
  }

  /** Resizes when the window moves to a screen with another pixel ratio, which changes no element size. */
  private watchPixelRatio(): void {
    this.stopPixelRatioWatch();
    const query = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    const onChange = () => {
      this.watchPixelRatio();
      this.resize();
    };
    query.addEventListener("change", onChange);
    this.stopPixelRatioWatch = () => query.removeEventListener("change", onChange);
  }

  private updateTint(): void {
    this.tintDirty = false;
    const finished = this.stroke;
    const heat = this.shownHeat();
    this.paintTint(
      this.overlays.filter((entry) => !finished || entry.overlay.id !== finished.overlayId),
      finished,
      this.highlighted,
      heat,
    );
    const compared = this.compared;
    if (!compared || this.comparedHeat === (heat?.diff ?? null)) return;
    this.comparedHeat = heat?.diff ?? null;
    for (const runtime of compared.meshes) runtime.tint.clear();
    if (heat) this.paintHeat(compared, heat, "older");
    for (const runtime of compared.meshes) runtime.tint.upload();
  }

  /** Puts the heatmap under the shown model's other tints, painting it once for each diff. */
  private paintShownHeat(model: Model, heat: (Heatmap & { maxDistance: number }) | null): void {
    const kept = this.heatTints;
    if (heat && kept?.diff === heat.diff && kept.model === model) {
      for (const [index, runtime] of model.meshes.entries()) runtime.tint.restore(kept.tints[index] ?? null);
      return;
    }
    for (const runtime of model.meshes) runtime.tint.clear();
    if (!heat) return;
    this.paintHeat(model, heat, "newer");
    this.heatTints = { diff: heat.diff, model, tints: model.meshes.map((runtime) => runtime.tint.snapshot()) };
  }

  /** Tints each triangle by the farthest any of its corners moved, and a mesh the other version lacks as a whole. */
  private paintHeat(model: Model, heat: Heatmap & { maxDistance: number }, side: "older" | "newer"): void {
    const { diff, maxDistance } = heat;
    const byPath = new Map(diff.meshes.map((entry) => [entry.mesh, entry]));
    const whole = side === "newer" ? "added" : "removed";
    for (const runtime of model.meshes) {
      const entry = byPath.get(runtime.path);
      if (!entry) continue;
      if (entry.change === whole) {
        runtime.tint.fill(this.heatStyles.whole);
        continue;
      }
      const distances = entry[side];
      if (!distances || maxDistance <= diff.threshold) continue;
      const { indices, sourceVertex } = runtime.data;
      for (let triangle = 0; triangle < runtime.triangleCount; triangle++) {
        let farthest = 0;
        for (let corner = 0; corner < 3; corner++) {
          const source = sourceVertex[indices[triangle * 3 + corner] ?? 0] ?? 0;
          farthest = Math.max(farthest, distances[source] ?? 0);
        }
        if (farthest <= diff.threshold) continue;
        const step = Math.min(HEAT_STEPS - 1, Math.floor(Math.sqrt(farthest / maxDistance) * HEAT_STEPS));
        const style = this.heatStyles.steps[step];
        if (style) runtime.tint.set(triangle, style);
      }
    }
  }

  /**
   * Tints the heatmap, then the highlighted meshes, then the painted regions over them; screenshots pass no heatmap and
   * no highlight.
   */
  private paintTint(
    entries: readonly OverlayEntry[],
    stroke: PaintStroke | null,
    highlighted: ReadonlySet<string>,
    heat: (Heatmap & { maxDistance: number }) | null = null,
  ): void {
    const model = this.model;
    if (!model) return;
    this.paintShownHeat(model, heat);
    for (const runtime of model.meshes) {
      if (highlighted.has(runtime.path)) runtime.tint.fill(this.tintStyles.highlight);
    }
    const ranked = entries
      .filter((entry) => entry.resolved?.kind === "region")
      .map((entry) => ({ entry, rank: this.tintRank(entry.overlay) }))
      .sort((a, b) => a.rank - b.rank);
    for (const { entry } of ranked) {
      const resolved = entry.resolved;
      if (resolved?.kind !== "region") continue;
      resolved.runtime.tint.paint(resolved.triangles, this.tintStyle(entry.overlay));
    }
    if (stroke?.mesh) {
      stroke.mesh.tint.paint(stroke.painted, stroke.overlayId ? this.tintStyles.draftSelected : this.tintStyles.stroke);
    }
    for (const runtime of model.meshes) runtime.tint.upload();
  }

  private tintRank(overlay: CommentOverlay): number {
    if (overlay.selected) return 4;
    if (overlay.id === this.hoveredOverlay) return 3;
    const state = overlay.pending ? "draft" : overlay.state;
    return state === "draft" ? 2 : state === "sent" ? 1 : 0;
  }

  private tintStyle(overlay: CommentOverlay): Rgba {
    const state = overlay.pending ? "draft" : overlay.state;
    const level = overlay.selected ? "Selected" : overlay.id === this.hoveredOverlay ? "Hovered" : "";
    return this.tintStyles[`${state}${level}` as keyof TintStyles];
  }

  /** Labels each ghost with its frame, where it moved farthest from the model on screen, nearest ghosts first. */
  private placeGhostLabels(pane: Pane): void {
    const layer = pane.earlier && this.compared ? this.comparedGhosts : this.ghosts;
    const projector = new Projector(pane.rig.view, pane.rect.width, pane.rect.height);
    const points = layer?.labelPoints((point) => onScreen(projector, point)) ?? [];
    const labels = this.shownGhosts
      .flatMap((ghost, index) => {
        const point = points[index];
        if (!point) return [];
        const projected = projector.project(point.x, point.y, point.z);
        if (!projector.onScreen(projected)) return [];
        const color = this.ghostColor(ghost);
        return [{ text: `f${ghost.frame}`, color, x: projected.x, y: projected.y, distance: ghost.distance }];
      })
      .sort((a, b) => a.distance - b.distance);
    pane.ghostLabels.place(labels);
  }

  private placePins(pane: Pane): void {
    const camera = pane.rig.view;
    const projector = new Projector(camera, pane.rect.width, pane.rect.height);
    const candidates: PinCandidate[] = [];
    for (const entry of this.overlays) {
      const resolved = entry.resolved;
      if (!resolved) {
        pane.pins.place(entry.overlay.id, null);
        continue;
      }
      const point = anchorPoint(resolved);
      const projected = projector.project(point.x, point.y, point.z);
      const onScreen = projector.onScreen(projected, 16);
      const facing = facesCamera(resolved, camera);
      const visible = facing && (pane.surfaceVisibility.get(entry.overlay.id) ?? true);
      pane.pins.place(entry.overlay.id, { x: projected.x, y: projected.y, onScreen, surfaceVisible: visible });
      if (onScreen) candidates.push({ entry, x: projected.x, y: projected.y, depth: projected.depth, facing });
    }
    pane.pinCandidates = candidates;
  }

  /**
   * Reads the ID pass under the pins on screen in a few rectangles, without stalling, and fades pins whose surface
   * is hidden.
   */
  private checkVisibility(pane: Pane): void {
    if (this.contextLost || !this.model || !this.active || this.poseDirty) return;
    const version = pane.version();
    if (pane.visibilityInFlight || version === pane.visibilityVersion) return;
    const now = performance.now();
    if (this.playing && now - pane.lastVisibilityAt < PLAYING_VISIBILITY_MS) return;
    pane.visibilityVersion = version;
    pane.lastVisibilityAt = now;
    const { width, height } = pane.rect;
    const clusters = clusterPoints(
      pane.pinCandidates.filter(({ facing, x, y }) => facing && x >= 0 && y >= 0 && x < width && y < height),
    );
    if (clusters.length === 0) return;
    pane.idPass.render(this.stage.scene, pane.rig.view, version);
    pane.visibilityInFlight = true;
    const token = this.readToken;
    const reads = clusters.map(async ({ left, top, width, height, points }) => {
      const pixels = await pane.idPass.readAsync(left, top, width, height);
      return points.map((candidate) => ({ candidate, sample: pixels.at(candidate.x, candidate.y) }));
    });
    Promise.all(reads)
      .then((groups) => {
        if (!this.currentRead(pane, version, token)) return;
        for (const { candidate, sample } of groups.flat()) {
          const resolved = candidate.entry.resolved;
          if (!resolved) continue;
          const point = anchorPoint(resolved);
          pane.surfaceVisibility.set(
            candidate.entry.overlay.id,
            this.judgeVisible(resolved, point, candidate.depth, sample),
          );
        }
        this.placePins(pane);
      })
      .catch(() => {})
      .finally(() => {
        pane.visibilityInFlight = false;
        if (this.disposed || this.playing || !this.panes.includes(pane)) return;
        if (
          pane.visibilityVersion !== pane.version() &&
          !this.poseDirty &&
          pane.rig.revision === pane.lastCameraRevision
        ) {
          this.placePins(pane);
          this.checkVisibility(pane);
        }
      });
  }

  /** A time change can already be queued while the pane still has the last drawn pose's version. */
  private currentRead(pane: Pane, version: number, token: number): boolean {
    return (
      !this.disposed &&
      !this.contextLost &&
      this.active &&
      token === this.readToken &&
      !this.poseDirty &&
      this.panes.includes(pane) &&
      pane.version() === version
    );
  }

  private judgeVisible(resolved: ResolvedAnchor, point: Vector3, depth: number, sample: IdSample): boolean {
    const size = this.model ? extentOf(this.model.scene.bounds).size : 1;
    return pinVisibility(resolved, point, depth, size)(sample);
  }

  private onPointerDown(event: PointerEvent): void {
    const pane = this.paneOf(event.target);
    if (!pane) return;
    if (!this.gesture) this.inputPane = pane;
    if (this.gesture?.pointerId === event.pointerId) this.cancelGesture();
    if (this.gesture) {
      if (this.panes.some((candidate) => candidate.surface === event.target)) this.cancelGesture();
      return;
    }
    this.focusPane(this.panes.indexOf(pane));
    if (event.target !== pane.surface) return;
    const commenting = this.tool === "comment" && !event.altKey && !pane.earlier;
    const comment = commenting && event.button === 0;
    pane.rig.setLeftButtonOrbits(!commenting);
    if (event.button !== 0) return;
    if (comment) pane.rig.stopAnimation();
    const { x, y } = pane.localPoint(event);
    this.gesture = {
      pane,
      pointerId: event.pointerId,
      startX: x,
      startY: y,
      moved: false,
      comment,
      mode: event.ctrlKey || event.metaKey ? "erase" : event.shiftKey ? "add" : "paint",
    };
  }

  private onPointerMove(pane: Pane, event: PointerEvent): void {
    const { x, y } = pane.localPoint(event);
    if (this.pointer.pane && this.pointer.pane !== pane) this.onPointerLeave(this.pointer.pane);
    this.pointer = { x, y, pane };
    pane.brush.moveTo(x, y);
    const gesture = this.gesture;
    if (!gesture || gesture.pointerId !== event.pointerId) {
      if (event.buttons === 0) this.scheduleHover();
      return;
    }
    if (event.buttons === 0) {
      this.endLostPointer(gesture.pane, event);
      this.scheduleHover();
      return;
    }
    if (!gesture.moved && Math.hypot(x - gesture.startX, y - gesture.startY) > CLICK_SLOP) {
      gesture.moved = true;
      if (gesture.comment) this.beginStroke(pane, gesture.mode, gesture.startX, gesture.startY);
    }
    if (gesture.moved && this.stroke && !this.strokeFinished && this.strokePane === pane) {
      this.stroke.addPoint(x, y, pane.brush.size);
      this.requestRender();
    }
  }

  private onPointerUp(pane: Pane, event: PointerEvent): void {
    const gesture = this.gesture;
    if (!gesture || gesture.pointerId !== event.pointerId || gesture.pane !== pane) return;
    this.gesture = null;
    const { x, y } = pane.localPoint(event);
    if (gesture.moved) {
      if (gesture.comment) this.finishStroke();
    } else {
      this.click(gesture, x, y);
    }
    this.scheduleHover();
  }

  /** Cancels a drag whose pointerup never came as the browser cancels one, which also ends the orbit controls' drag. */
  private endLostPointer(pane: Pane, event: PointerEvent): void {
    pane.surface.dispatchEvent(
      new PointerEvent("pointercancel", { pointerId: event.pointerId, pointerType: event.pointerType }),
    );
  }

  private onPointerLeave(pane: Pane): void {
    if (this.pointer.pane !== pane) return;
    this.pointer = { ...this.pointer, pane: null };
    if (!this.stroke || this.strokeFinished || this.strokePane !== pane) pane.brush.setVisible(false);
    this.overModel = false;
    this.updateCursor();
    this.emitHover(null);
  }

  private click(gesture: Gesture, x: number, y: number): void {
    if (gesture.pane.earlier) return;
    const pick = this.pickAt(gesture.pane, x, y);
    if (gesture.comment) {
      if (pick) this.emitter.emit("pinPlaced", { anchor: pick.anchor });
      else this.emitter.emit("emptyClicked", {});
      return;
    }
    if (!pick) {
      this.emitter.emit("emptyClicked", {});
      return;
    }
    const region = this.overlays
      .filter(
        (entry) =>
          entry.resolved?.kind === "region" &&
          entry.resolved.runtime === pick.runtime &&
          entry.resolved.triangleSet.has(pick.sample.triangle),
      )
      .sort((a, b) => this.tintRank(b.overlay) - this.tintRank(a.overlay))[0];
    if (region) this.emitter.emit("overlayClicked", { id: region.overlay.id });
  }

  private cancelGesture(): void {
    this.gesture = null;
    if (!this.strokeFinished) this.dropStroke();
    for (const pane of this.panes) pane.brush.setPainting(false);
  }

  private dropStroke(): void {
    if (!this.stroke) return;
    this.stroke = null;
    this.strokePane = null;
    this.strokeFinished = false;
    this.tintDirty = true;
    this.requestRender();
  }

  private pickAt(pane: Pane, x: number, y: number): Pick | null {
    const model = this.model;
    if (!model || this.contextLost) return null;
    this.ensurePose();
    pane.rig.view.updateMatrixWorld();
    pane.idPass.render(this.stage.scene, pane.rig.view, pane.version());
    const sample = pane.idPass.read(x, y, 1, 1).at(x, y);
    return this.anchorFromSample(pane, sample, x, y);
  }

  private anchorFromSample(pane: Pane, sample: IdSample, x: number, y: number): Pick | null {
    const runtime = this.model?.meshes.find((candidate) => candidate.index === sample.mesh);
    if (!runtime || sample.triangle < 0 || sample.triangle >= runtime.triangleCount) return null;
    const projector = new Projector(pane.rig.view, pane.rect.width, pane.rect.height);
    const ray = projector.ray(x, y);
    const [a, b, c] = triangleCorners(runtime, sample.triangle);
    const hit = rayTriangleWeights(
      [ray.origin.x, ray.origin.y, ray.origin.z],
      [ray.direction.x, ray.direction.y, ray.direction.z],
      a,
      b,
      c,
    );
    const mesh = runtime.data;
    const source = (corner: number) => mesh.sourceVertex[mesh.indices[sample.triangle * 3 + corner] ?? 0] ?? 0;
    return {
      sample,
      runtime,
      anchor: {
        kind: "surface",
        mesh: runtime.path,
        vertices: [source(0), source(1), source(2)],
        weights: roundWeights(hit?.weights ?? [1 / 3, 1 / 3, 1 / 3]),
      },
    };
  }

  private scheduleHover(): void {
    if (this.hoverScheduled || this.disposed || !this.active) return;
    this.hoverScheduled = true;
    requestAnimationFrame(() => {
      this.hoverScheduled = false;
      this.probeHover();
    });
  }

  /** Reads the ID pass under the cursor without stalling and reports the surface there. Draws no frame. */
  private probeHover(): void {
    const pane = this.pointer.pane;
    if (!this.model || !pane || this.gesture || this.disposed || this.contextLost || !this.active) return;
    if (pane.earlier) {
      pane.hoverVersion = pane.version();
      this.overModel = false;
      this.updateBrush();
      this.updateCursor();
      this.emitHover(null);
      return;
    }
    if (this.hoverInFlight) {
      this.hoverAgain = true;
      return;
    }
    this.ensurePose();
    pane.rig.view.updateMatrixWorld();
    const version = pane.version();
    pane.idPass.render(this.stage.scene, pane.rig.view, version);
    const pointer = this.pointer;
    const { x, y } = pointer;
    const token = this.readToken;
    pane.hoverVersion = version;
    this.hoverInFlight = true;
    pane.idPass
      .readAsync(x, y, 1, 1)
      .then((pixels) => {
        if (this.disposed || this.gesture || this.contextLost || this.pointer.pane !== pane) return;
        if (this.pointer !== pointer || !this.currentRead(pane, version, token)) {
          this.hoverAgain = !this.playing;
          return;
        }
        const pick = this.anchorFromSample(pane, pixels.at(x, y), x, y);
        this.overModel = pick !== null;
        this.updateBrush();
        this.updateCursor();
        this.emitHover(pick?.anchor ?? null);
      })
      .catch(() => {})
      .finally(() => {
        this.hoverInFlight = false;
        if (this.hoverAgain) {
          this.hoverAgain = false;
          this.scheduleHover();
        }
      });
  }

  private emitHover(anchor: SurfaceAnchor | null): void {
    const key = JSON.stringify(anchor);
    if (key === this.hoverAnchorKey) return;
    this.hoverAnchorKey = key;
    this.emitter.emit("hover", { anchor });
  }

  private updateBrush(): void {
    const painting = this.stroke !== null && !this.strokeFinished;
    const shown = painting ? this.strokePane : this.pointer.pane;
    for (const pane of this.panes) {
      const here = pane === shown;
      pane.brush.setVisible(here && this.tool === "comment" && (this.overModel || painting));
      pane.brush.setPainting(here && painting);
    }
  }

  private updateCursor(): void {
    for (const pane of this.panes) {
      pane.setCursor(this.tool === "comment" && this.overModel && pane === this.pointer.pane ? "crosshair" : "");
    }
  }

  private beginStroke(pane: Pane, mode: StrokeMode, x: number, y: number): void {
    const selected = this.overlays.find((entry) => entry.overlay.selected && entry.resolved?.kind === "region");
    const base =
      selected?.resolved?.kind === "region"
        ? { overlayId: selected.overlay.id, runtime: selected.resolved.runtime, triangles: selected.resolved.triangles }
        : null;
    if (mode === "erase" && !base) return;
    this.stroke = new PaintStroke(mode, base);
    this.strokePane = pane;
    this.strokeFinished = false;
    this.stroke.addPoint(x, y, pane.brush.size);
    this.updateBrush();
    this.requestRender();
  }

  private processStroke(): void {
    const stroke = this.stroke;
    const pane = this.strokePane;
    const model = this.model;
    if (!stroke || !pane || !model) return;
    const camera = pane.rig.view;
    camera.updateMatrixWorld();
    const version = pane.version();
    const changed = stroke.process({
      model,
      projector: new Projector(camera, pane.rect.width, pane.rect.height),
      eye: cameraEye(camera),
      radius: pane.brush.size,
      modelSize: extentOf(model.scene.bounds).size,
      read: (x, y, width, height) => {
        pane.idPass.render(this.stage.scene, camera, version);
        return pane.idPass.read(x, y, width, height);
      },
    });
    if (changed) this.tintDirty = true;
  }

  private finishStroke(): void {
    const stroke = this.stroke;
    if (!stroke || this.strokeFinished) return;
    if (stroke.hasPending) {
      this.ensurePose();
      this.processStroke();
    }
    this.strokeFinished = true;
    this.updateBrush();
    const result = stroke.result();
    if (!result || (result.overlayId !== null && !stroke.changed)) {
      this.dropStroke();
      return;
    }
    this.tintDirty = true;
    this.requestRender();
    this.emitter.emit("regionPainted", result);
    if (this.stroke === stroke) this.dropStroke();
  }

  private onContextLost(event: Event): void {
    event.preventDefault();
    this.contextLost = true;
    if (this.frameRequest) cancelAnimationFrame(this.frameRequest);
    this.frameRequest = 0;
    this.cancelGesture();
    this.emitter.emit("contextLost", {});
  }

  /**
   * three.js rebuilds its GL state and uploads geometry and textures again from their CPU copies. What lived only on
   * the GPU is made again here: the environment map, the ID pass and the region tints.
   */
  private onContextRestored(): void {
    this.contextLost = false;
    this.stage.rebuildEnvironment(this.renderer);
    for (const pane of this.panes) {
      pane.idPass.invalidate();
      pane.touch();
      pane.visibilityVersion = -1;
    }
    this.tintDirty = true;
    this.lastTick = 0;
    this.requestRender();
    this.emitter.emit("contextRestored", {});
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.frameRequest) cancelAnimationFrame(this.frameRequest);
    this.resizeObserver.disconnect();
    this.stopPixelRatioWatch();
    for (const detach of this.detach) detach();
    for (const pane of this.panes) pane.dispose();
    this.handles.dispose();
    this.model?.dispose();
    this.skeleton?.dispose();
    this.compared?.dispose();
    this.comparedSkeleton?.dispose();
    this.ghosts?.dispose();
    this.comparedGhosts?.dispose();
    this.ghosts = null;
    this.comparedGhosts = null;
    this.model = null;
    this.skeleton = null;
    this.compared = null;
    this.comparedSkeleton = null;
    this.stage.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.root.remove();
    this.emitter.clear();
  }
}

function playable(clip: Clip | null): clip is Clip {
  return clip !== null && clip.duration > 0;
}

function anchorKey(anchor: SpatialAnchor): string {
  return JSON.stringify(anchor);
}

function tintStyle(color: string, opacity: number): Rgba {
  const [r, g, b] = colorBytes(color);
  return [r, g, b, Math.round(opacity * 255)];
}

function heatStyles(palette: Palette): HeatStyles {
  return {
    steps: Array.from({ length: HEAT_STEPS }, (_, step) =>
      tintStyle(palette.change, 0.3 + (0.45 * (step + 1)) / HEAT_STEPS),
    ),
    whole: tintStyle(palette.change, 0.6),
  };
}

function tintStyles(palette: Palette): TintStyles {
  const style = tintStyle;
  return {
    stroke: style(palette.feedback, 0.42),
    draft: style(palette.feedback, 0.5),
    draftHovered: style(palette.feedbackHover, 0.58),
    draftSelected: style(palette.feedback, 0.66),
    sent: style(palette.feedbackSent, 0.5),
    sentHovered: style(palette.feedbackSent, 0.58),
    sentSelected: style(palette.feedbackSent, 0.66),
    resolved: style(palette.feedbackResolved, 0.34),
    resolvedHovered: style(palette.feedbackResolved, 0.42),
    resolvedSelected: style(palette.feedbackResolved, 0.5),
    highlight: style(palette.alert, 0.55),
  };
}
