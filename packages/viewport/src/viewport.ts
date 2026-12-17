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
import type {
  CameraAnchor,
  PartView,
  RegionAnchor,
  SceneDescription,
  SpatialAnchor,
  SurfaceAnchor,
} from "@arcue/scene";

export type ToolId = "view" | "comment";

export type OverlayState = "draft" | "sent" | "resolved";

/** A comment drawn in the view: a pin for a surface anchor, a tinted area plus a pin for a region. */
export interface CommentOverlay {
  /** The comment id, or an id the UI picks for the comment being written. */
  id: string;
  /** The comment's queue number shown on its pin; null shows no number. */
  number: number | null;
  state: OverlayState;
  anchor: SpatialAnchor;
  /** A selected region is the one that Shift strokes add to and Ctrl or Cmd strokes erase from. */
  selected: boolean;
  /** The comment is still being written: drawn in the feedback color whatever its state, without a number, pulsing. */
  pending?: boolean;
}

export interface ViewportOptions {
  /** The element the view fills. The view adds its canvas and an overlay layer for pins and the brush. */
  container: HTMLElement;
  /** Upper limit for the device pixel ratio; defaults to 2. */
  maxPixelRatio?: number;
}

/** Seconds from the start of the clip. */
export interface PlaybackRange {
  start: number;
  end: number;
}

export interface ScreenshotOptions {
  width: number;
  height: number;
  /** Defaults to the focused pane's camera. */
  camera?: CameraAnchor;
  /** Defaults to the clip and time on screen. A range renders its start frame. */
  time?: TimeSelection;
  /** Comments to draw. Pins are drawn without numbers, so a saved image stays right when the queue is renumbered. */
  overlays?: readonly CommentOverlay[];
  /**
   * Ghosts to draw around the screenshot's frame, by default the view's own when it shows them. Settings given here
   * draw ghosts over the view's settings; null draws none. A screenshot shows ghosts also while the clip plays.
   */
  ghosts?: Partial<GhostSettings> | null;
  /** Draws the model lit, with the parts a view shows by default and without the skeleton, whatever the view shows. */
  neutral?: boolean;
  /** Draw the earlier pane of a comparison. The exact scene must still be loaded. */
  earlier?: SceneDescription;
}

/** What decides a screenshot's ghosts. */
export type ScreenshotGhosts = Pick<ScreenshotOptions, "time" | "ghosts">;

export interface ViewportEvents {
  /** A click on the model with the Comment tool. */
  pinPlaced: { anchor: SurfaceAnchor };
  /**
   * A finished brush stroke. `overlayId` is null for a new region, or names the selected region that a Shift or
   * Ctrl/Cmd stroke changed. `anchor` is null when the stroke erased the whole region. A listener takes the stroke by
   * calling `setOverlays` before it returns; a stroke nobody takes is no longer drawn.
   */
  regionPainted: { overlayId: string | null; anchor: RegionAnchor | null };
  /** The surface under the cursor, or null when the cursor is off the model. */
  hover: { anchor: SurfaceAnchor | null };
  overlayClicked: { id: string };
  /** A click on empty space, which deselects. */
  emptyClicked: Record<string, never>;
  /** The time on screen, sent while playing and after every change. */
  time: { seconds: number; playing: boolean };
  /**
   * A pane's camera moved, by the user or by an animation, sent on every rendered frame while it moves.
   * The UI uses it with `projectAnchor` to keep the comment box beside its pin.
   */
  cameraChange: { camera: CameraAnchor; pane: number };
  /** Another pane took the focus, as when the pointer goes down in it, or the panes changed. */
  focusChange: { pane: number };
  /** A drag, key or double click moved the lines between panes, sent once it is done. */
  dividersChange: Record<string, never>;
  /**
   * The browser took the view's graphics context away, as after a GPU reset. The view draws nothing until the context
   * comes back, then rebuilds itself and sends `contextRestored`.
   */
  contextLost: Record<string, never>;
  contextRestored: Record<string, never>;
}

export type ViewportEventName = keyof ViewportEvents;

/** The panes of a view. */
export interface PaneLayout {
  /** How the view is split, with each pane's camera, or where it is animating to. */
  panes: PaneTree<CameraAnchor>;
  /** The cameras in pane order: the first part of each split before the second. */
  cameras: CameraAnchor[];
  /** The pane that the camera, framing, `screenPosition`, `computeContext` and screenshots use. */
  focused: number;
  /** The pane that shows the earlier version while comparing, or null. */
  compared: number | null;
}

/** How each mesh changed from one version to another, as `scene.diff` measures it with its distances. */
export interface VersionDiff {
  /** Distances up to this many meters count as unmoved. */
  threshold: number;
  meshes: readonly {
    mesh: string;
    change: "same" | "moved" | "remeshed" | "added" | "removed";
    maxDistance: number;
    /** How far each source vertex of the older mesh is from the newer mesh, and each of the newer from the older. */
    older?: Float32Array | null;
    newer?: Float32Array | null;
  }[];
}

/** A diff of the compared version, `older`, and the shown one, `newer`, for `setHeatmap`. */
export interface Heatmap {
  diff: VersionDiff;
  older: SceneDescription;
  newer: SceneDescription;
}

/** Where an anchor's point is on screen, in CSS pixels from the container's top left. */
export interface ScreenPosition {
  x: number;
  y: number;
  /** False when the surface faces away or something hides it. */
  visible: boolean;
}

/**
 * The 3D view of one asset. It renders only while something changes: camera motion, playback or painting.
 * Clips are named by their name in the file; null means the rest pose, which is the bind pose.
 *
 * The UI calls the viewport directly for actions local to the view, such as orbiting, scrubbing or switching the
 * display mode, and reports the result to the core with "view.reportState", debounced. The window runs the "view.*"
 * commands with runsIn "view" against its viewport: "view.showAsset" comes from the core itself, and the others are
 * requests from the command line, MCP or tests that the core forwards. Times are selections by clip name in the file;
 * a stored `TimeAnchor` is one too.
 */
export interface Viewport {
  /**
   * Resolves once textures are decoded and the first frame is drawn, or, when a later call replaced the scene before
   * then, without drawing it. Replacing a scene, as on reload after an export, keeps the camera, keeps the clip when
   * the new scene has a clip of that name and shows the rest pose otherwise, and clamps the time to the clip's length.
   * A clip set while the scene loads, with its time and playing state, applies to it once it is shown.
   */
  setScene(scene: SceneDescription | null): Promise<void>;
  setClip(clip: string | null): void;
  setTime(seconds: number): void;
  setPlaying(playing: boolean): void;
  /** Inactive views freeze playback and stop automatic drawing; explicit queries and screenshots still work. */
  setActive(active: boolean): void;
  /** From 0.25 to 2. */
  setSpeed(speed: number): void;
  setLoop(loop: boolean): void;
  /** Playback loops inside the range; null plays the whole clip. */
  setPlaybackRange(range: PlaybackRange | null): void;
  setDisplayMode(mode: DisplayMode): void;
  setSkeletonVisible(visible: boolean): void;
  /**
   * Draws the clip's poses at other frames as see-through shapes behind the model: teal before the frame on screen and
   * lilac after it, around the frame, hidden while the clip plays, or across the playback range or the clip.
   */
  setGhosts(ghosts: GhostView): void;
  /** The frames of the ghosts a screenshot with these options draws. */
  ghostFrames(options: ScreenshotGhosts): GhostFrames;
  /**
   * Which parts to draw, LOD0 without collision helpers by default. Hidden parts are left out of picking, painting,
   * pins, framing, screenshots and `computeContext`. The view keeps it across `setScene`.
   */
  setPartView(view: PartView): void;
  setTool(tool: ToolId): void;
  /** Brush radius in CSS pixels. */
  setBrushSize(radius: number): void;
  /**
   * Arranges the view as the layout menu does, in panes that share the scene, time, parts and comments, each with its
   * own camera. The focused pane's camera moves to the free pane, which takes the focus, and the others look from the
   * front, or in four panes from the top, front and right, orthographic and fitting the model.
   */
  setLayout(layout: ViewLayout): void;
  /** Splits the view into panes with the given cameras, as a saved view state holds them. */
  setPanes(panes: PaneTree<CameraAnchor>, options?: { focused?: number }): void;
  /**
   * Splits a pane, the focused one by default, in two, as Ghostty does: the new pane, right of it for columns or below
   * it for rows, looks from a side no pane shows, orthographic, and takes the focus. Returns false when the view has
   * `MAX_PANES` panes or the pane is too small to split.
   */
  splitPane(split: SplitAxis, pane?: number): boolean;
  /** Closes a pane, the focused one by default; the pane beside it takes its room and the focus. */
  closePane(pane?: number): boolean;
  /** Gives every pane the same room along each line, as Ghostty's equalize does. */
  evenPanes(): void;
  /**
   * Shows another version of the model beside this one, in the left of two panes side by side that share one camera,
   * clip, time, display mode and parts; null goes back to the right pane alone, as does any other layout. The left
   * pane only looks: it has no pins, picking or painting, and never takes the focus. Resolves once it is drawn, or,
   * when a later call replaced it, without drawing it.
   */
  setCompare(scene: SceneDescription | null): Promise<void>;
  /**
   * While comparing, tints both versions where they differ at rest: deeper the farther a vertex moved, and whole meshes
   * only one version has. It tints only while the view shows `older` beside `newer`; null takes the tint away.
   */
  setHeatmap(heatmap: Heatmap | null): void;
  getLayout(): PaneLayout;
  /** Gives a pane the focus, as a pointer going down in it does. A pane keeps the focus while a gesture in it lasts. */
  focusPane(pane: number): void;
  /**
   * An element over each pane, in pane order, for the host's own controls. A pointer going down on them focuses the pane
   * but does not reach its camera controls. Read them again after the layout changes.
   */
  paneOverlays(): readonly HTMLElement[];
  /** The focused pane's size in CSS pixels. */
  paneSize(): { width: number; height: number };
  /** The focused pane's camera, or where it is animating to. */
  getCamera(): CameraAnchor;
  setCamera(camera: CameraAnchor, options?: { animate?: boolean }): void;
  /** Fits the posed model, or the given target, in the focused pane, keeping the view direction. */
  frame(target?: SpatialAnchor | null, options?: { animate?: boolean }): void;
  /** Replaces every drawn comment. */
  setOverlays(overlays: readonly CommentOverlay[]): void;
  /**
   * Tints whole meshes, by node path, in the warnings' amber under any painted region, as when pointing at an import
   * warning. Null or an empty list clears the tint. Unknown paths are ignored, and the paths survive `setScene`.
   */
  setHighlight(meshes: readonly string[] | null): void;
  /** Position for layout, without reading the GPU to test occlusion. */
  projectAnchor(anchor: SpatialAnchor): Pick<ScreenPosition, "x" | "y"> | null;
  /**
   * Where the anchor's point is in the focused pane in the current pose, or null when it is outside the pane or not in
   * the scene.
   * A region's point is its posed centroid, the same point as `context.centroid.posed`.
   */
  screenPosition(anchor: SpatialAnchor): ScreenPosition | null;
  on<Name extends ViewportEventName>(name: Name, listener: (payload: ViewportEvents[Name]) => void): () => void;
  /**
   * Bones, positions and joints for a target at a time, and a view label for the camera `getCamera` gives.
   * A range is evaluated at its start frame.
   */
  computeContext(anchor: SpatialAnchor | null, time: TimeSelection): ComputedContext;
  /** PNG bytes. */
  screenshot(options: ScreenshotOptions): Promise<Uint8Array>;
  dispose(): void;
}

export type CreateViewport = (options: ViewportOptions) => Viewport;
