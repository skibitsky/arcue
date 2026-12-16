import { ThreeViewport } from "./three-viewport";
import type { CreateViewport } from "./viewport";

export type { GhostFrame, GhostFrameInput } from "./math/ghost-frames";
export { ghostFrames, ghostFramesBySide, ghostStep } from "./math/ghost-frames";
export type { SideAxis, ViewSide } from "./math/view-side";
export { angledCamera, cameraSide, oppositeCamera, sideAxes, sideCamera, toggleProjection } from "./math/view-side";
export type { PaneArrangement, PaneJunction, PaneLine, PaneRect } from "./pane-tree";
export {
  arrangePanes,
  countPanes,
  evenShare,
  layoutOf,
  layoutTree,
  MIN_PANE,
  mapPanes,
  paneSplits,
  removePaneAt,
  splitPaneAt,
} from "./pane-tree";
export { TOKEN_DEFAULTS as VIEWPORT_TOKEN_DEFAULTS } from "./render/palette";
export type {
  CommentOverlay,
  CreateViewport,
  Heatmap,
  OverlayState,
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

/** Creates the three.js view of one asset inside `options.container`. */
export const createViewport: CreateViewport = (options) => new ThreeViewport(options);
