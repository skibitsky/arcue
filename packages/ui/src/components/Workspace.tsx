import type { ChatStatus, ConnectionState } from "@arcue/protocol";
import type { CreateViewport } from "@arcue/viewport";
import { Tooltip } from "radix-ui";
import type { ReactNode } from "react";
import { useEffect, useRef } from "react";
import { handleCopyKey, handleShortcut, isChatKey } from "../shortcuts";
import { watchSlowness } from "../slowness";
import { keepSpinnersInStep } from "../spinners";
import type { AssetSession } from "../store/asset-session";
import { type ChatSession, type ChatView, EMPTY_CHAT_VIEW } from "../store/chat";
import { Store, useSelect } from "../store/observable";
import type { WorkspaceStore } from "../store/workspace-store";
import { ChatPanel } from "./ChatPanel";
import { CommentsPanel } from "./CommentsPanel";
import { Tip } from "./controls";
import type { SampleAsset } from "./EmptyState";
import { EmptyState } from "./EmptyState";
import { Icon } from "./Icon";
import { OpeningView } from "./OpeningView";
import { CopySheet, ToastView } from "./Overlays";
import { SettingsDialog } from "./SettingsDialog";
import { Stage } from "./Stage";
import { StatusBar } from "./StatusBar";
import { Timeline } from "./Timeline";
import type { TabDragHandlers, TabFileActions } from "./TitleBar";
import { panelDomId, TitleBar, tabDomId } from "./TitleBar";

export interface WorkspaceProps extends TabDragHandlers {
  store: WorkspaceStore;
  /** Creates the 3D view for an asset tab. */
  createViewport: CreateViewport;
  /** Sample assets the empty state offers. */
  samples?: readonly SampleAsset[];
  /** Shows the host's file picker. Without it the empty state has no Open button. */
  onOpenFile?: () => void;
  /** Files dropped on the empty state. */
  onDropFiles?: (files: File[]) => void;
  /** Replaces opening a sample by its path, as when the host must fetch the file first. */
  onOpenSample?: (sample: SampleAsset) => void;
  /** The empty state's headline, "Drop an FBX or Blender file" unless given. */
  emptyTitle?: string;
  /** The line under the empty state's headline. */
  dropHint?: string;
  /** Why the host can't open dropped files, for a host without `onDropFiles`. A drop on the empty state shows it. */
  dropRefusal?: string;
  /** The status bar's tip while the window reconnects to the core, in place of saying that the core restarted. */
  reconnectingTip?: string;
  /** Replaces the "+" button's default, which adds an empty tab. */
  onNewTab?: () => void;
  /** Drawn at the left of the title bar, such as window buttons or the space macOS keeps for its own. */
  windowControls?: ReactNode;
  /** Drawn at the right of the title bar, such as the desktop app's offer to restart into an update. */
  titleBarEnd?: ReactNode;
  /** What a right click on an asset's tab offers for its model file. Without it, tabs have no menu. */
  fileActions?: TabFileActions;
  /** The clock for relative times in History. */
  now?: () => Date;
  /**
   * Whether the undo and redo keys run review.undo and review.redo for the visible tab. The default is true; a host
   * whose native Edit menu takes those keys turns it off, so one key press never undoes twice.
   */
  historyKeys?: boolean;
}

const systemNow = () => new Date();
const NO_FILE_ACTIONS: TabFileActions = {};

/** The Workspace window: tab strip, and for the active asset the toolbar, 3D view, timeline, comments and status. */
export function Workspace(props: WorkspaceProps) {
  const {
    store,
    createViewport,
    samples = [],
    onOpenFile,
    onDropFiles,
    windowControls,
    titleBarEnd,
    now = systemNow,
    historyKeys = true,
  } = props;
  const tabs = useSelect(store.state, (state) => state.tabs);
  const active = useSelect(store.state, (state) => state.active);
  const connection = useSelect(store.state, (state) => state.connection);
  const activeTab = tabs.find((tab) => tab.id === active);
  const opening = activeTab?.kind === "opening" ? store.openingTab(activeTab.id) : null;

  useEffect(() => store.start(), [store]);

  useEffect(() => watchSlowness((slow) => store.reportSlow(slow)), [store]);

  useEffect(() => keepSpinnersInStep(document), []);

  useEffect(() => {
    const onFocus = () => store.reportFocus();
    window.addEventListener("focus", onFocus);
    if (document.hasFocus()) store.reportFocus();
    return () => window.removeEventListener("focus", onFocus);
  }, [store]);

  const agents = useSelect(store.agents.state, (state) => (state.providers?.length ?? 0) > 0);
  const chatOpen = useSelect(store.state, (state) => state.chatOpen);
  const activeAsset = activeTab?.kind === "asset" ? store.session(activeTab.id) : null;
  const toggleFocus = useRef(false);

  useEffect(() => {
    if (!agents) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isChatKey(event)) return;
      event.preventDefault();
      if (!event.repeat) store.toggleChat();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [store, agents]);

  const toggle = agents ? (
    <ChatToggle store={store} assetId={activeAsset?.assetId ?? null} open={chatOpen} focus={toggleFocus} />
  ) : null;
  const end =
    titleBarEnd || (toggle && !chatOpen) ? (
      <>
        {titleBarEnd}
        {chatOpen ? null : toggle}
      </>
    ) : undefined;

  return (
    <Tooltip.Provider delayDuration={420} skipDelayDuration={500}>
      <div className={toggle ? "arcue-window has-agents" : "arcue-window"}>
        <div className="window-row">
          <div className="window-main">
            <TitleBar
              store={store}
              windowControls={windowControls}
              end={end}
              onNewTab={props.onNewTab ?? (() => store.openNewTab())}
              drag={props}
              fileActions={props.fileActions ?? NO_FILE_ACTIONS}
            />
            {tabs.map((tab) => {
              const session = tab.kind === "asset" ? store.session(tab.id) : null;
              return session ? (
                <AssetView
                  key={tab.id}
                  store={store}
                  session={session}
                  active={tab.id === active}
                  agentChat={toggle !== null}
                  connection={connection}
                  createViewport={createViewport}
                  now={now}
                  historyKeys={historyKeys}
                  reconnectingTip={props.reconnectingTip}
                />
              ) : null;
            })}
            {opening ? (
              <OpeningView key={opening.id} opening={opening} onDropFiles={onDropFiles} />
            ) : activeTab?.kind !== "asset" ? (
              <EmptyState
                store={store}
                samples={samples}
                onOpenFile={onOpenFile}
                onDropFiles={onDropFiles}
                onOpenSample={props.onOpenSample}
                title={props.emptyTitle}
                dropHint={props.dropHint}
                dropRefusal={props.dropRefusal}
                tabId={activeTab?.id ?? null}
              />
            ) : null}
          </div>
          {toggle && chatOpen ? (
            activeAsset ? (
              <ChatPanel
                key={activeAsset.assetId}
                store={store}
                session={activeAsset}
                chat={store.chat(activeAsset.assetId)}
                toggle={toggle}
                now={now}
              />
            ) : (
              <aside className="chat-column" aria-label="Agent chat">
                <div className="chat-head">
                  <span className="chat-title">Agent chat</span>
                  {toggle}
                </div>
                <p className="chat-none">Open a model to chat about it.</p>
              </aside>
            )
          ) : null}
        </div>
        <ToastView store={store} />
        <CopySheet store={store} />
        {agents ? <SettingsDialog store={store} /> : null}
      </div>
    </Tooltip.Provider>
  );
}

/**
 * Shows or hides the agent chat. It is the last button of the tabs row: in the chat's header while the chat shows, at the
 * title bar's end while it is hidden. It carries the mark of the visible model's chat: a spinner while the agent works,
 * a dot while it waits for the person.
 */
function ChatToggle({
  store,
  assetId,
  open,
  focus,
}: {
  store: WorkspaceStore;
  assetId: string | null;
  open: boolean;
  focus: { current: boolean };
}) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!focus.current) return;
    focus.current = false;
    ref.current?.focus();
  }, [focus]);
  const status = useChatStatus(assetId === null ? null : store.chat(assetId));
  const label =
    status === "waiting" ? "Agent chat, waiting for you" : status === "working" ? "Agent chat, working" : "Agent chat";
  return (
    <Tip label={open ? "Hide agent chat" : "Show agent chat"} shortcut="N" side="bottom">
      <button
        ref={ref}
        type="button"
        className="ibtn chat-toggle"
        aria-label={label}
        aria-pressed={open}
        aria-keyshortcuts="N"
        onClick={(event) => {
          focus.current = event.detail === 0;
          store.toggleChat();
        }}
      >
        <Icon name="agent" />
        {status === "working" ? <span className="chat-mark is-working" /> : null}
        {status === "waiting" ? <span className="chat-mark is-waiting" /> : null}
      </button>
    </Tip>
  );
}

const IDLE_CHAT = new Store<ChatView>(EMPTY_CHAT_VIEW);

function useChatStatus(chat: ChatSession | null): ChatStatus {
  return useSelect(chat?.state ?? IDLE_CHAT, (view) => view.chat?.status ?? "idle");
}

function AssetView({
  store,
  session,
  active,
  connection,
  createViewport,
  now,
  historyKeys,
  reconnectingTip,
  agentChat,
}: {
  store: WorkspaceStore;
  session: AssetSession;
  active: boolean;
  /** Whether the window has an agent chat, which takes the comments panel's place. */
  agentChat: boolean;
  connection: ConnectionState;
  createViewport: CreateViewport;
  now: () => Date;
  historyKeys: boolean;
  reconnectingTip: string | undefined;
}) {
  const rootRef = useRef<HTMLElement>(null);
  const hasNote = useSelect(session.state, (view) => view.note !== "");
  useEffect(() => {
    if (agentChat && hasNote) session.moveNoteToChat();
  }, [agentChat, hasNote, session]);
  useEffect(() => {
    if (!active) return;
    let spaceUsed = false;
    const shown = () => rootRef.current !== null && rootRef.current.closest("[hidden]") === null;
    const onCopyKey = (event: KeyboardEvent) => {
      if (shown() && !agentChat && handleCopyKey(event, session)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!shown()) return;
      if (handleShortcut(event, session, { history: historyKeys })) {
        event.preventDefault();
        spaceUsed = event.key === " ";
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === " " && spaceUsed) {
        event.preventDefault();
        spaceUsed = false;
      }
    };
    window.addEventListener("keydown", onCopyKey, { capture: true });
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onCopyKey, { capture: true });
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [active, session, historyKeys, agentChat]);

  return (
    <main
      className="ws"
      ref={rootRef}
      hidden={!active}
      id={panelDomId(session.assetId)}
      role="tabpanel"
      aria-labelledby={tabDomId(session.assetId)}
    >
      <Stage store={store} session={session} active={active} createViewport={createViewport} />
      <Timeline store={store} session={session} />
      {agentChat ? null : <CommentsPanel session={session} now={now} />}
      <StatusBar store={store} session={session} connection={connection} reconnectingTip={reconnectingTip} />
    </main>
  );
}
