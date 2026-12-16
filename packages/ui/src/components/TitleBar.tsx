import { ContextMenu } from "radix-ui";
import type { DragEvent, KeyboardEvent, ReactNode } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { modShortcut } from "../format";
import type { AssetSession } from "../store/asset-session";
import { useSelect } from "../store/observable";
import type { OpeningTab } from "../store/opening-tab";
import type { TabEntry, WorkspaceStore } from "../store/workspace-store";
import { Tip } from "./controls";
import { Icon } from "./Icon";

/** The drag data type of a tab; its value is the asset id. */
export const TAB_DRAG_TYPE = "application/x-arcue-tab";

export interface TabDragHandlers {
  /** A tab drag started. The host can track it to tear the tab off into a new window. */
  onTabDragStart?: (assetId: string, event: DragEvent<HTMLElement>) => void;
  /** A tab drag ended. `event.dataTransfer.dropEffect` is "none" when no strip took the tab. */
  onTabDragEnd?: (assetId: string, event: DragEvent<HTMLElement>) => void;
  /** A tab from another window was dropped on this strip at `index`. */
  onTabDrop?: (assetId: string, index: number, event: DragEvent<HTMLElement>) => void;
}

/** What a tab's menu offers for its model file. Without either, a tab has no menu. */
export interface TabFileActions {
  /** Offers to rename the model file, for hosts whose core works on the person's own files. */
  rename?: boolean;
  /** Shows the model file in the system's file manager, under this label, such as "Reveal in Finder". */
  reveal?: { label: string; run: (path: string) => void };
}

export function TitleBar({
  store,
  windowControls,
  end,
  onNewTab,
  drag,
  fileActions,
}: {
  store: WorkspaceStore;
  windowControls?: ReactNode;
  end?: ReactNode;
  onNewTab: () => void;
  drag: TabDragHandlers;
  fileActions: TabFileActions;
}) {
  const tabs = useSelect(store.state, (state) => state.tabs);
  const active = useSelect(store.state, (state) => state.active);

  const dropIndex = (event: DragEvent<HTMLElement>) => {
    const elements = [...event.currentTarget.querySelectorAll<HTMLElement>("[role='tab']")];
    const index = elements.findIndex((element) => {
      const rect = (element.closest(".tab") ?? element).getBoundingClientRect();
      return event.clientX < rect.left + rect.width / 2;
    });
    return index === -1 ? elements.length : index;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const current = tabs.findIndex((tab) => tab.id === active);
    if (current === -1 || !(event.target instanceof Element) || event.target.getAttribute("role") !== "tab") return;
    const last = tabs.length - 1;
    const next =
      event.key === "ArrowRight"
        ? current === last
          ? 0
          : current + 1
        : event.key === "ArrowLeft"
          ? current === 0
            ? last
            : current - 1
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? last
              : null;
    const tab = next === null ? undefined : tabs[next];
    if (!tab) return;
    event.preventDefault();
    store.activate(tab.id);
    event.currentTarget.ownerDocument.getElementById(tabDomId(tab.id))?.focus();
  };

  return (
    <header className="titlebar">
      {windowControls}
      <div className="tabs">
        <div
          className="tab-list"
          role="tablist"
          aria-label="Open assets"
          onKeyDown={onKeyDown}
          onDragOver={(event) => {
            if (!event.dataTransfer.types.includes(TAB_DRAG_TYPE)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "move";
          }}
          onDrop={(event) => {
            const assetId = event.dataTransfer.getData(TAB_DRAG_TYPE);
            if (!assetId) return;
            event.preventDefault();
            const index = dropIndex(event);
            if (store.state.get().tabs.some((tab) => tab.id === assetId)) store.moveTab(assetId, index);
            else drag.onTabDrop?.(assetId, index, event);
          }}
        >
          {tabs.map((tab) => (
            <Tab
              key={store.tabKey(tab.id)}
              store={store}
              tab={tab}
              active={tab.id === active}
              drag={drag}
              fileActions={fileActions}
            />
          ))}
        </div>
        <Tip label="New tab" shortcut={modShortcut("T")} side="bottom">
          <button type="button" className="tab-add" aria-label="New tab" onClick={onNewTab}>
            <Icon name="plus" />
          </button>
        </Tip>
      </div>
      {end ? <div className="titlebar-end">{end}</div> : null}
    </header>
  );
}

/** The DOM id of a tab and of the panel it controls. */
export function tabDomId(id: string): string {
  return `arcue-tab-${id.replace(/[^\w-]/g, "-")}`;
}

export function panelDomId(id: string): string {
  return `arcue-panel-${id.replace(/[^\w-]/g, "-")}`;
}

function Tab({
  store,
  tab,
  active,
  drag,
  fileActions,
}: {
  store: WorkspaceStore;
  tab: TabEntry;
  active: boolean;
  drag: TabDragHandlers;
  fileActions: TabFileActions;
}) {
  const session = tab.kind === "asset" ? store.session(tab.id) : null;
  const opening = tab.kind === "opening" ? store.openingTab(tab.id) : null;
  const renaming = useRenaming(session) && fileActions.rename === true;
  const mainRef = useRef<HTMLButtonElement>(null);
  const asked = useRef(false);
  const refocus = useRef(false);
  const closing = useRef(false);
  useEffect(() => {
    if (renaming || !refocus.current) return;
    refocus.current = false;
    mainRef.current?.focus();
  }, [renaming]);
  const menu = session !== null && (fileActions.rename === true || fileActions.reveal !== undefined);
  return (
    <ContextMenu.Root modal={false}>
      <ContextMenu.Trigger asChild disabled={!menu || renaming}>
        <div className={`tab${active ? " is-active" : ""}`}>
          <button
            ref={mainRef}
            type="button"
            role="tab"
            id={tabDomId(tab.id)}
            className="tab-main"
            hidden={renaming}
            aria-selected={active}
            aria-controls={panelDomId(tab.id)}
            tabIndex={active ? 0 : -1}
            draggable={tab.kind === "asset"}
            onClick={() => store.activate(tab.id)}
            onDragStart={(event) => {
              if (tab.kind !== "asset") return;
              event.dataTransfer.setData(TAB_DRAG_TYPE, tab.id);
              event.dataTransfer.effectAllowed = "move";
              drag.onTabDragStart?.(tab.id, event);
            }}
            onDragEnd={(event) => {
              if (tab.kind === "asset") drag.onTabDragEnd?.(tab.id, event);
            }}
          >
            {session ? (
              <>
                <AssetTabLabel session={session} />
                <ChatMark store={store} session={session} />
              </>
            ) : opening ? (
              <OpeningTabLabel opening={opening} />
            ) : (
              <EmptyTabLabel />
            )}
          </button>
          {session && renaming ? (
            <TabRename
              session={session}
              takeFocus={asked.current}
              discarded={() => closing.current}
              onRename={(name) => void store.renameAsset(session.assetId, name)}
              onDone={(focusTab) => {
                asked.current = false;
                refocus.current = focusTab;
                session.setRenameText(null);
              }}
            />
          ) : null}
          <button
            type="button"
            className="tab-x"
            aria-label="Close tab"
            tabIndex={active ? 0 : -1}
            onClick={() => {
              closing.current = renaming;
              void store.closeTab(tab.id);
            }}
          >
            <Icon name="x" />
          </button>
        </div>
      </ContextMenu.Trigger>
      {menu && session ? (
        <TabMenu
          session={session}
          fileActions={fileActions}
          onRename={() => {
            closing.current = false;
            asked.current = true;
            store.activate(tab.id);
            session.setRenameText(splitName(currentName(session)).stem);
          }}
        />
      ) : null}
    </ContextMenu.Root>
  );
}

/** The menu a right click on an asset's tab opens, with what the host can do with the model file. */
function TabMenu({
  session,
  fileActions,
  onRename,
}: {
  session: AssetSession;
  fileActions: TabFileActions;
  onRename: () => void;
}) {
  const renameNext = useRef(false);
  const { reveal } = fileActions;
  return (
    <ContextMenu.Portal>
      <ContextMenu.Content
        className="menu menu-context"
        collisionPadding={8}
        onCloseAutoFocus={(event) => {
          if (!renameNext.current) return;
          renameNext.current = false;
          event.preventDefault();
        }}
      >
        {fileActions.rename ? (
          <ContextMenu.Item
            className="menu-item"
            onSelect={() => {
              renameNext.current = true;
              onRename();
            }}
          >
            <span className="mi-label">Rename</span>
          </ContextMenu.Item>
        ) : null}
        {reveal ? (
          <ContextMenu.Item className="menu-item" onSelect={() => reveal.run(session.state.get().summary.path)}>
            <span className="mi-label">{reveal.label}</span>
          </ContextMenu.Item>
        ) : null}
      </ContextMenu.Content>
    </ContextMenu.Portal>
  );
}

/** Whether the session's rename field is open. */
function useRenaming(session: AssetSession | null): boolean {
  const subscribe = useCallback((listener: () => void) => session?.state.subscribe(listener) ?? (() => {}), [session]);
  const read = () => (session?.state.get().rename ?? null) !== null;
  return useSyncExternalStore(subscribe, read, read);
}

/**
 * The model's name as a field, with its extension beside it, which a rename keeps. Its text lives in the session, so a
 * restart or a move to another window opens it again. Enter or a click elsewhere renames the file; Escape, an empty
 * name, the same name or closing the tab leaves it as it is. A click or tap elsewhere renames once it has landed, so
 * the tab keeps its width until then. While the window is in the background the field stays open, so switching to
 * another app never renames the file.
 */
function TabRename({
  session,
  takeFocus,
  discarded,
  onRename,
  onDone,
}: {
  session: AssetSession;
  /** Whether the field takes the focus from another element, as when the person asked to rename. */
  takeFocus: boolean;
  /** Whether the rename is dropped, as when the tab closes. */
  discarded: () => boolean;
  onRename: (name: string) => void;
  /** Ends the rename; `focusTab` when it ended by a key, so the tab takes the focus back. */
  onDone: (focusTab: boolean) => void;
}) {
  const [current] = useState(() => currentName(session));
  const { extension } = splitName(current);
  const stem = useSelect(session.state, (state) => state.rename) ?? "";
  const field = useRef<HTMLInputElement>(null);
  const finished = useRef(false);
  const mounted = useRef(true);
  const pointerDown = useRef(false);
  const [focusFirst] = useState(takeFocus);
  useLayoutEffect(() => {
    const input = field.current;
    const focused = input?.ownerDocument.activeElement;
    if (!input || !(focusFirst || !focused || focused === input.ownerDocument.body)) return;
    input.focus();
    input.select();
  }, [focusFirst]);
  useEffect(() => {
    mounted.current = true;
    const view = field.current?.ownerDocument.defaultView;
    const down = () => {
      pointerDown.current = true;
    };
    const up = () => {
      pointerDown.current = false;
    };
    view?.addEventListener("pointerdown", down, true);
    view?.addEventListener("pointerup", up, true);
    view?.addEventListener("pointercancel", up, true);
    return () => {
      mounted.current = false;
      view?.removeEventListener("pointerdown", down, true);
      view?.removeEventListener("pointerup", up, true);
      view?.removeEventListener("pointercancel", up, true);
    };
  }, []);
  const finish = (rename: boolean, focusTab: boolean) => {
    if (finished.current || !mounted.current) return;
    finished.current = true;
    const kept = (session.state.get().rename ?? "").trim();
    const name = `${kept}${extension}`;
    if (rename && !discarded() && kept !== "" && name !== current) onRename(name);
    onDone(focusTab);
  };
  return (
    <div className="tab-main tab-renaming">
      <Icon name="cube" className="tab-ic" />
      <input
        ref={field}
        className="tab-rename"
        aria-label="File name"
        value={stem}
        size={Math.max(stem.length, 1)}
        spellCheck={false}
        autoComplete="off"
        onChange={(event) => session.setRenameText(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === IME_KEY_CODE) return;
          if (event.key === "Enter" || event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            finish(event.key === "Enter", true);
          }
        }}
        onBlur={(event) => {
          const document = event.currentTarget.ownerDocument;
          if (!document.hasFocus()) return;
          const view = document.defaultView;
          if (!view) {
            finish(true, false);
            return;
          }
          const landed = () => {
            view.removeEventListener("pointerup", landed);
            view.removeEventListener("pointercancel", landed);
            view.setTimeout(() => finish(true, false), 0);
          };
          if (!pointerDown.current) {
            landed();
            return;
          }
          view.addEventListener("pointerup", landed);
          view.addEventListener("pointercancel", landed);
        }}
      />
      {extension ? <span className="tab-ext">{extension}</span> : null}
    </div>
  );
}

/**
 * The tab's mark while its agent chat works, or waits for the person. Where agents run, it reads the chat once the model
 * loaded, so a chat the window never showed, as after a reload, is marked too.
 */
function ChatMark({ store, session }: { store: WorkspaceStore; session: AssetSession }) {
  const chat = store.chat(session.assetId);
  const agents = useSelect(store.agents.state, (state) => (state.providers?.length ?? 0) > 0);
  const loaded = useSelect(session.state, (state) => state.summary.status !== "loading");
  useEffect(() => {
    if (agents && loaded) void chat.load();
  }, [chat, agents, loaded]);
  const status = useSelect(chat.state, (view) => view.chat?.status ?? "idle");
  if (status === "working") return <span className="tab-mark is-working" role="img" aria-label="Agent working" />;
  if (status === "waiting") {
    return <span className="tab-mark is-waiting" role="img" aria-label="Agent waiting for you" />;
  }
  return null;
}

function AssetTabLabel({ session }: { session: AssetSession }) {
  const summary = useSelect(session.state, (state) => state.summary);
  const name = summary.name || fileName(summary.path) || "Loading";
  return (
    <>
      <Icon name="cube" className={`tab-ic${summary.status === "failed" ? " is-alert" : ""}`} />
      <span className="tab-name" title={summary.path}>
        {name}
      </span>
    </>
  );
}

function OpeningTabLabel({ opening }: { opening: OpeningTab }) {
  return (
    <>
      <Icon name="cube" className="tab-ic" />
      <span className="tab-name" title={opening.path}>
        {opening.name}
      </span>
    </>
  );
}

function EmptyTabLabel() {
  return (
    <>
      <Icon name="plus" className="tab-ic" />
      <span className="tab-name">New tab</span>
    </>
  );
}

function fileName(path: string): string {
  const segments = path.split("/");
  return segments[segments.length - 1] ?? "";
}

/** The key code browsers give a key that an input method takes, which Safari sends without `isComposing`. */
const IME_KEY_CODE = 229;

/** The extension a rename keeps, such as ".fbx", or "" for a name without one. */
function currentName(session: AssetSession): string {
  const { summary } = session.state.get();
  return summary.name || fileName(summary.path);
}

/** A file name's stem and its extension, with the dot. */
function splitName(name: string): { stem: string; extension: string } {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? { stem: name.slice(0, dot), extension: name.slice(dot) } : { stem: name, extension: "" };
}
