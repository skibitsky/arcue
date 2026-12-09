import { ThreeViewport } from "./three-viewport";
import type { CreateViewport } from "./viewport";

export type { SideAxis, ViewSide } from "./math/view-side";
export { angledCamera, cameraSide, oppositeCamera, sideAxes, sideCamera, toggleProjection } from "./math/view-side";
export { viewSideName } from "./pane";
export type {
  CommentOverlay,
  CreateViewport,
  OverlayState,
  PaneLayout,
  PlaybackRange,
  ScreenPosition,
  ScreenshotOptions,
  ToolId,
  Viewport,
  ViewportEventName,
  ViewportEvents,
  ViewportOptions,
} from "./viewport";

/** Creates the three.js view of one asset inside `options.container`. */
export const createViewport: CreateViewport = (options) => new ThreeViewport(options);
