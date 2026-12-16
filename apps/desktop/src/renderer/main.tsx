import "@arcue/ui/fonts.css";
import "@arcue/ui/tokens.css";
import "@arcue/ui/base.css";
import "@arcue/ui/workspace.css";
import "./desktop.css";
import type { CoreChannel, CoreClient } from "@arcue/protocol";
import { portEndpoint } from "@arcue/protocol";
import type { WorkspaceStore } from "@arcue/ui";
import { handlingMessage, inTextField, Workspace } from "@arcue/ui";
import { createViewport } from "@arcue/viewport";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { DesktopBridge } from "../shared/ipc";
import { CORE_PORT_MESSAGE } from "../shared/ipc";
import { UpdateButton } from "./UpdateButton";
import { WindowHost } from "./window-host";

declare global {
  interface Window {
    arcueDesktop: DesktopBridge;
    /** For tests and agents: this window's core client, workspace store and the app's update. */
    arcueWindow: { client: CoreClient; store: WorkspaceStore; update: WindowHost["update"] };
  }
}

/**
 * The window's channel to the core, which runs in a utility process. Electron delivers a message whose buffers a window
 * transfers to that process as null, so the window copies them, as a screenshot's picture.
 */
function onPort(listener: (channel: CoreChannel) => void): () => void {
  const onMessage = (event: MessageEvent) => {
    const [port] = event.ports;
    if (event.source !== window || event.data !== CORE_PORT_MESSAGE || !port) return;
    const endpoint = portEndpoint(port);
    listener({
      ...endpoint,
      listen: (handle) =>
        endpoint.listen((message) => {
          const done = handlingMessage(message);
          try {
            handle(message);
          } finally {
            done();
          }
        }),
      post: (message) => endpoint.post(message, []),
      close: () => port.close(),
    });
  };
  window.addEventListener("message", onMessage);
  return () => window.removeEventListener("message", onMessage);
}

const bridge = window.arcueDesktop;
const host = new WindowHost({
  bridge,
  onPort,
  closeWindow: () => window.close(),
  hasFocus: () => document.hasFocus(),
  inTextField: () => inTextField(document.activeElement),
});
window.arcueWindow = { client: host.client, store: host.store, update: host.update };

/** What the system calls its file manager, as the tab menu names it. */
function revealLabel(userAgent: string): string {
  if (userAgent.includes("Macintosh")) return "Reveal in Finder";
  if (userAgent.includes("Windows")) return "Show in File Explorer";
  return "Open containing folder";
}

const fileActions = {
  rename: true,
  reveal: { label: revealLabel(navigator.userAgent), run: (path: string) => void host.revealFile(path) },
};

const root = document.getElementById("app");
if (!root) throw new Error("index.html has no #app element.");
createRoot(root).render(
  <StrictMode>
    <Workspace
      store={host.store}
      createViewport={createViewport}
      windowControls={navigator.userAgent.includes("Macintosh") ? <div className="mac-lights" /> : undefined}
      titleBarEnd={<UpdateButton update={host.update} onAction={(action) => host.updateAction(action)} />}
      onOpenFile={() => void host.openDialog()}
      onDropFiles={(files) => host.openFiles(files)}
      onTabDragEnd={(assetId, event) => bridge.tabDragEnd(assetId, event.dataTransfer.dropEffect !== "none")}
      onTabDrop={(assetId, index) => void host.moveHere(assetId, index)}
      historyKeys={false}
      fileActions={fileActions}
    />
  </StrictMode>,
);

void host.start();
