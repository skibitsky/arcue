import { fileNameOf } from "@arcue/scene";
import type { CreateViewport } from "@arcue/viewport";
import { DropdownMenu } from "radix-ui";
import type { CSSProperties, DragEvent } from "react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AssetSession } from "../store/asset-session";
import { useSelect } from "../store/observable";
import { offersAnimation } from "../store/view-files";
import type { WorkspaceStore } from "../store/workspace-store";
import { CommentBoxLayer } from "./CommentBox";
import { CompareBar, CompareCaption } from "./Compare";
import { IconButton } from "./controls";
import { Icon } from "./Icon";
import { OutlineDrawer } from "./Outline";
import { Toolbar } from "./Toolbar";
import { ViewGizmo } from "./ViewGizmo";

export function Stage({
  store,
  session,
  active,
  createViewport,
}: {
  store: WorkspaceStore;
  session: AssetSession;
  active: boolean;
  createViewport: CreateViewport;
}) {
  const [over, setOver] = useState(false);
  const takesFiles = store.canAddFiles;
  const hasFiles = (event: DragEvent) => takesFiles && event.dataTransfer.types.includes("Files");
  return (
    <section className="stage">
      <Toolbar store={store} session={session} />
      <div className="stage-row">
        <OutlineDrawer store={store} session={session} />
        <section
          className={`viewport-area${over ? " is-drop" : ""}`}
          aria-label="3D view"
          onDragOver={(event) => {
            if (!hasFiles(event)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "copy";
            setOver(true);
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false);
          }}
          onDrop={(event) => {
            if (!hasFiles(event)) return;
            event.preventDefault();
            setOver(false);
            const files = [...event.dataTransfer.files];
            const rect = event.currentTarget.getBoundingClientRect();
            const at = {
              x: Math.min(Math.max(0, event.clientX - rect.left), rect.width),
              y: Math.min(Math.max(0, event.clientY - rect.top), rect.height),
            };
            if (files.length > 0) void store.dropOnView(session.assetId, files, at);
          }}
        >
          <ViewportHost session={session} active={active} createViewport={createViewport} />
          <ViewportStatus session={session} since={store.openedSince(session.assetId)} />
          <PaneGizmos session={session} />
          <div className="float-bars">
            <RelinkOffer session={session} />
            <CompareBar session={session} />
          </div>
          <CommentBoxLayer session={session} />
          {active ? <DropMenu store={store} assetId={session.assetId} /> : null}
        </section>
      </div>
    </section>
  );
}

/** The core's offer to continue the review of an earlier file, which stays until it is taken or dismissed. */
function RelinkOffer({ session }: { session: AssetSession }) {
  const offer = useSelect(session.state, (state) => state.offer);
  if (!offer) return null;
  return (
    <div className="offer" role="status">
      <span className="offer-text">Looks like {fileNameOf(offer.path)}, renamed.</span>
      <button type="button" className="btn" onClick={() => void session.continueReview()}>
        Continue
      </button>
      <IconButton small icon="x" label="Dismiss" onClick={() => session.dismissOffer()} />
    </div>
  );
}

/**
 * "New tab", "Add to view" and, when a model can also join as an animation file, "Add as animation", at the point where
 * models were dropped on a tab that shows a model, or at the view's center for models picked in the open dialog. It
 * waits while the tab is in the background.
 */
function DropMenu({ store, assetId }: { store: WorkspaceStore; assetId: string }) {
  const prompt = useSelect(store.state, (state) => (state.dropPrompt?.assetId === assetId ? state.dropPrompt : null));
  if (!prompt) return null;
  const dropped = prompt.at !== null;
  return (
    <DropdownMenu.Root open onOpenChange={(open) => (open ? undefined : store.dismissDrop())} modal={false}>
      <DropdownMenu.Trigger asChild>
        <span
          className="drop-anchor"
          style={prompt.at ? { left: prompt.at.x, top: prompt.at.y } : { left: "50%", top: "50%" }}
          aria-hidden="true"
        />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className="menu menu-drop"
          side="bottom"
          align="start"
          sideOffset={4}
          collisionPadding={8}
          aria-label={dropped ? "Dropped file" : "Picked file"}
          aria-labelledby={undefined}
        >
          {dropped ? (
            <DropdownMenu.Item className="menu-item" onSelect={() => void store.answerDrop("tab")}>
              <Icon name="tab" className="mi-icon" />
              <span className="mi-label">New tab</span>
            </DropdownMenu.Item>
          ) : null}
          <DropdownMenu.Item className="menu-item" onSelect={() => void store.answerDrop("view")}>
            <Icon name="layers" className="mi-icon" />
            <span className="mi-label">Add to view</span>
          </DropdownMenu.Item>
          {offersAnimation(prompt.models) ? (
            <DropdownMenu.Item className="menu-item" onSelect={() => void store.answerDrop("animation")}>
              <Icon name="film" className="mi-icon" />
              <span className="mi-label">Add as animation</span>
            </DropdownMenu.Item>
          ) : null}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/** Mounts the asset's 3D view and connects it to the session. */
export function ViewportHost({
  session,
  active,
  createViewport,
}: {
  session: AssetSession;
  active: boolean;
  createViewport: CreateViewport;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const factoryRef = useRef(createViewport);
  factoryRef.current = createViewport;
  const activeRef = useRef(active);
  activeRef.current = active;
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const viewport = factoryRef.current({ container });
    viewport.setActive(activeRef.current);
    const detach = session.attachViewport(viewport);
    return () => {
      detach();
      viewport.dispose();
    };
  }, [session]);
  useLayoutEffect(() => {
    session.viewport?.setActive(active);
  }, [active, session]);
  return <div className="viewport" ref={containerRef} data-testid="viewport" />;
}

const overlayKeys = new WeakMap<HTMLElement, string>();
let overlayCount = 0;

/** A key per element, so a pane that a layout change keeps keeps its gizmo. */
function overlayKey(overlay: HTMLElement): string {
  const known = overlayKeys.get(overlay);
  if (known) return known;
  const key = String(overlayCount++);
  overlayKeys.set(overlay, key);
  return key;
}

/**
 * An axis gizmo in the corner of each pane, in the elements the view keeps over its panes. They are read again on each
 * focus change, which every layout change makes. While two versions are compared, one camera shows both, so only the
 * version on screen has a gizmo, and each pane names its version.
 */
function PaneGizmos({ session }: { session: AssetSession }) {
  const ready = useSelect(session.state, (state) => state.viewportReady);
  const count = useSelect(session.state, (state) => state.paneCount);
  const comparing = useSelect(session.state, (state) => state.compare !== null);
  useSelect(session.camera, (camera) => camera.focuses);
  const viewport = ready ? session.viewport : null;
  const overlays = viewport?.paneOverlays() ?? [];
  const compared = comparing ? (viewport?.getLayout().compared ?? null) : null;
  return overlays.map((overlay, pane) =>
    createPortal(
      compared === null ? (
        <ViewGizmo session={session} pane={pane} count={count} />
      ) : (
        <>
          {pane === compared ? null : <ViewGizmo session={session} pane={pane} count={1} />}
          <CompareCaption session={session} earlier={pane === compared} />
        </>
      ),
      overlay,
      overlayKey(overlay),
    ),
  );
}

function ViewportStatus({ session, since }: { session: AssetSession; since: number | null }) {
  const summary = useSelect(session.state, (state) => state.summary);
  const hasScene = useSelect(session.state, (state) => state.scene !== null);
  const ready = useSelect(session.state, (state) => state.viewportReady);
  const sceneError = useSelect(session.state, (state) => state.sceneError);
  if (sceneError && !ready) {
    return (
      <div className="vp-status is-alert" role="alert">
        <Icon name="alert" />
        <span>The 3D view could not start: {sceneError}</span>
      </div>
    );
  }
  if (summary.status === "failed" && !hasScene) {
    return (
      <div className="vp-status is-alert" role="alert">
        <Icon name="alert" />
        <span>
          {summary.name || "The file"} could not be opened{summary.error ? `: ${summary.error}` : "."}
        </span>
      </div>
    );
  }
  if (!ready) return <LoadingStatus progress={null} since={since} />;
  return null;
}

/**
 * The status of a 3D view that is not ready: a bar that fills while a download of a known size runs, otherwise one that
 * runs. `since` is the `performance.now()` time the tab began loading: the status fades in a moment after it, and the
 * running bar keeps its pace from it, so a tab that takes another's place goes on from where that one was.
 */
export function LoadingStatus({ progress, since }: { progress: number | null; since: number | null }) {
  const [elapsed] = useState(() => (since === null ? 0 : Math.max(0, performance.now() - since)));
  const labelId = useId();
  const label = progress === null ? "Loading model" : "Downloading";
  const style = elapsed > 0 ? ({ "--vp-status-elapsed": `${Math.round(elapsed)}ms` } as CSSProperties) : undefined;
  return (
    <div className="vp-status" role="status" style={style}>
      <span id={labelId}>{label}</span>
      {progress === null ? (
        <RunningBar since={since} />
      ) : (
        <span
          className="vp-bar"
          role="progressbar"
          aria-labelledby={labelId}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progress * 100)}
        >
          <i className="vp-fill" style={{ width: `${progress * 100}%` }} />
        </span>
      )}
    </div>
  );
}

function RunningBar({ since }: { since: number | null }) {
  const [elapsed] = useState(() => (since === null ? 0 : Math.max(0, performance.now() - since)));
  return (
    <span className="vp-bar">
      <i style={elapsed > 0 ? { animationDelay: `${-Math.round(elapsed)}ms` } : undefined} />
    </span>
  );
}
