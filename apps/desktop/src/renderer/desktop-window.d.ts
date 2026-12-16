import type { DesktopBridge } from "../shared/ipc";
import type { WindowHost } from "./window-host";

declare global {
  interface Window {
    arcueDesktop: DesktopBridge;
    arcueWindow: Pick<WindowHost, "client" | "store" | "update">;
  }
}
