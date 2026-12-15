import type { ChatSummary } from "@arcue/protocol";
import { ContextMenu } from "radix-ui";
import type { KeyboardEvent } from "react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { formatChatTime } from "../format";
import { attentionOf, chatName } from "../store/chat-list";
import { useSelect } from "../store/observable";
import type { WorkspaceStore } from "../store/workspace-store";
import { useMinute } from "./AgentMenu";
import { IconButton } from "./controls";
import { Icon } from "./Icon";

/** How close to the end, in screens, the person scrolls before the list reads its next page. */
const MORE_SCREENS = 1.5;
/** The longest name a chat takes. */
const MAX_NAME = 80;

/** The name a chat's row shows: its name, or its first message until it has one. */
export function listedName(chat: Pick<ChatSummary, "title" | "preview">): string {
  return chatName(chat);
}

/**
 * The list of chats in the chat's place: newest first, a page at a time as the person scrolls, with a search field
 * once it is longer than the panel. A row opens its chat; its trash button or its menu deletes it with Undo.
 */
export function ChatList({ store, now }: { store: WorkspaceStore; now: () => Date }) {
  const list = store.chats;
  const all = useSelect(list.state, (state) => state.all);
  const found = useSelect(list.state, (state) => state.found);
  const search = useSelect(list.state, (state) => state.search);
  const deleted = useSelect(list.state, (state) => state.deleted);
  const current = useSelect(store.state, (state) => state.chat.id);
  useMinute();
  const clock = now();
  const today = useRef(clock);
  if (today.current.toDateString() !== clock.toDateString()) today.current = clock;
  const [renaming, setRenaming] = useState<string | null>(null);
  const [overflow, setOverflow] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const pages = found ?? all;
  const searched = found?.search ?? "";

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (body) body.scrollTop = list.scrollTop;
  }, [list]);
  const lastSearched = useRef(searched);
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    if (lastSearched.current !== searched) {
      lastSearched.current = searched;
      body.scrollTop = 0;
      list.scrollTop = 0;
    }
    if (!overflow && body.scrollHeight > body.clientHeight + 1) setOverflow(true);
    if (nearEnd(body)) void list.loadMore();
  });

  const showSearch = overflow || search !== "" || all.next !== null;
  return (
    <div className="chat-list">
      {showSearch ? <SearchField store={store} /> : null}
      <div
        className="panel-body chat-list-body"
        ref={bodyRef}
        onScroll={(event) => {
          const body = event.currentTarget;
          list.scrollTop = body.scrollTop;
          if (nearEnd(body)) void list.loadMore();
        }}
      >
        {pages.chats.length === 0 ? (
          pages.loaded ? (
            <p className="chat-list-none">{found ? "No chats found" : "No chats yet"}</p>
          ) : pages.failed ? (
            <ListProblem text="Couldn't load your chats." onRetry={() => void list.retry()} />
          ) : (
            <RowSkeletons count={6} />
          )
        ) : (
          <ol className="chat-rows" aria-label="Chats">
            {pages.chats.map((chat) => (
              <ChatRow
                key={chat.id}
                store={store}
                chat={chat}
                current={chat.id === current}
                deleted={deleted[chat.id] === true}
                renaming={renaming === chat.id}
                search={searched}
                today={today.current}
                onRename={setRenaming}
              />
            ))}
          </ol>
        )}
        {pages.chats.length > 0 && pages.next !== null ? (
          pages.failed ? (
            <ListProblem text="Couldn't load more chats." onRetry={() => void list.retry()} />
          ) : (
            <RowSkeletons count={3} />
          )
        ) : null}
      </div>
    </div>
  );
}

function nearEnd(body: HTMLElement): boolean {
  return body.scrollHeight - body.scrollTop - body.clientHeight < body.clientHeight * MORE_SCREENS;
}

function ListProblem({ text, onRetry }: { text: string; onRetry: () => void }) {
  return (
    <p className="chat-list-none" role="status">
      {text}{" "}
      <button type="button" className="chat-link" onClick={onRetry}>
        Try again
      </button>
    </p>
  );
}

const SKELETON_ROWS = ["a", "b", "c", "d", "e", "f"];

function RowSkeletons({ count }: { count: number }) {
  return (
    <div className="chat-row-skeletons" role="status" aria-label="Loading chats">
      {SKELETON_ROWS.slice(0, count).map((key) => (
        <div key={key} className="chat-row-skeleton">
          <span className="chat-skel" />
          <span className="chat-skel is-short" />
        </div>
      ))}
    </div>
  );
}

/** The field that searches chats by their names and their models' names. A cross or Escape clears it. */
function SearchField({ store }: { store: WorkspaceStore }) {
  const list = store.chats;
  const search = useSelect(list.state, (state) => state.search);
  const field = useRef<HTMLInputElement>(null);
  return (
    <div className="chat-search">
      <Icon name="search" className="chat-search-ic" />
      <input
        ref={field}
        type="text"
        className="chat-search-field"
        placeholder="Search chats"
        aria-label="Search chats"
        value={search}
        maxLength={200}
        spellCheck={false}
        autoComplete="off"
        onChange={(event) => list.setSearch(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || search === "") return;
          event.preventDefault();
          event.stopPropagation();
          list.setSearch("");
        }}
      />
      {search !== "" ? (
        <IconButton
          small
          icon="x"
          label="Clear search"
          className="chat-search-x"
          onClick={() => {
            list.setSearch("");
            field.current?.focus();
          }}
        />
      ) : null}
    </div>
  );
}

/** One chat in the list: its name and time, then the models it worked on, with its mark at the right. */
const ChatRow = memo(function ChatRow({
  store,
  chat,
  current,
  deleted,
  renaming,
  search,
  today,
  onRename,
}: {
  store: WorkspaceStore;
  chat: ChatSummary;
  current: boolean;
  deleted: boolean;
  renaming: boolean;
  search: string;
  /** A time on the current day, which the row's time is told from. */
  today: Date;
  onRename: (chatId: string | null) => void;
}) {
  const list = store.chats;
  const undoRef = useRef<HTMLButtonElement>(null);
  const focusUndo = useRef(false);
  const renameNext = useRef(false);
  useEffect(() => {
    if (!deleted || !focusUndo.current) return;
    focusUndo.current = false;
    undoRef.current?.focus();
  }, [deleted]);
  const name = listedName(chat);
  const models = chat.models.map((model) => model.name).join(", ");
  const attention = attentionOf(chat);
  const unread = attention === "unread";

  if (deleted) {
    return (
      <li className="chat-row is-deleted">
        <span className="chat-row-gone" role="status">
          Chat deleted
        </span>
        <button ref={undoRef} type="button" className="chat-row-undo" onClick={() => void list.undo(chat.id)}>
          Undo
        </button>
      </li>
    );
  }
  const classes = ["chat-row", current ? "is-current" : "", unread ? "is-unread" : ""].filter(Boolean).join(" ");
  const modelsLine =
    models === "" ? null : (
      <span className="chat-row-models">
        <Icon name="cube" className="chat-row-ic" />
        <span className="chat-row-models-text">
          <Marked text={models} search={search} />
        </span>
      </span>
    );
  if (renaming) {
    return (
      <li className={`${classes} is-renaming`}>
        <div className="chat-row-main">
          <span className="chat-row-line">
            <NameField
              initial={name}
              label="Chat name"
              onDone={(text) => {
                onRename(null);
                if (text !== null) void list.rename(chat.id, text);
              }}
            />
          </span>
          {modelsLine}
        </div>
      </li>
    );
  }
  return (
    <ContextMenu.Root modal={false}>
      <ContextMenu.Trigger asChild>
        <li className={classes}>
          <button
            type="button"
            className="chat-row-main"
            aria-current={current ? "true" : undefined}
            onPointerDown={() => void store.chat(chat.id).load()}
            onClick={() => store.openChat(chat.id)}
          >
            <span className="chat-row-line">
              <span className="chat-row-name">
                <Marked text={name} search={search} />
              </span>
              <span className="chat-row-end">
                {chat.status === "working" ? (
                  <span className="chat-row-spin" role="img" aria-label="Working" />
                ) : (
                  <>
                    {attention ? (
                      <span
                        className={`chat-row-dot is-${attention}`}
                        role="img"
                        aria-label={attention === "waiting" ? "Waiting for you" : "Unread"}
                      />
                    ) : null}
                    <span className="chat-row-time">{formatChatTime(chat.updatedAt, today)}</span>
                  </>
                )}
              </span>
            </span>
            {modelsLine}
          </button>
          <IconButton
            small
            icon="trash"
            label="Delete chat"
            className="chat-row-delete"
            onClick={(event) => {
              focusUndo.current = event.detail === 0;
              list.delete(chat.id);
            }}
          />
        </li>
      </ContextMenu.Trigger>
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
          <ContextMenu.Item
            className="menu-item"
            onSelect={() => {
              renameNext.current = true;
              onRename(chat.id);
            }}
          >
            <Icon name="pencil" className="mi-icon" />
            <span className="mi-label">Rename</span>
          </ContextMenu.Item>
          <ContextMenu.Separator className="menu-sep" />
          <ContextMenu.Item className="menu-item" onSelect={() => list.delete(chat.id)}>
            <Icon name="trash" className="mi-icon" />
            <span className="mi-label">Delete</span>
          </ContextMenu.Item>
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
});

/** The text with each place the search found in it bold and underlined. */
function Marked({ text, search }: { text: string; search: string }) {
  const parts = useMemo(() => matchParts(text, search), [text, search]);
  if (parts === null) return <>{text}</>;
  return (
    <>
      {parts.map((part) =>
        part.match ? (
          <b key={part.at} className="chat-match">
            {part.text}
          </b>
        ) : (
          <span key={part.at}>{part.text}</span>
        ),
      )}
    </>
  );
}

/** The text in parts, each where it starts and whether the search found it there; null when there is no search. */
export function matchParts(text: string, search: string): { text: string; at: number; match: boolean }[] | null {
  const needle = search.trim();
  if (needle === "") return null;
  const pattern = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  const parts: { text: string; at: number; match: boolean }[] = [];
  let at = 0;
  for (const found of text.matchAll(pattern)) {
    if (found.index > at) parts.push({ text: text.slice(at, found.index), at, match: false });
    parts.push({ text: found[0], at: found.index, match: true });
    at = found.index + found[0].length;
  }
  if (at < text.length) parts.push({ text: text.slice(at), at, match: false });
  return parts;
}

/**
 * A field that names a chat. Enter or a click elsewhere in the window names it; Escape, or an empty or unchanged
 * name, leaves it as it was. While the window is in the background it stays open.
 */
export function NameField({
  initial,
  label,
  onDone,
}: {
  initial: string;
  label: string;
  /** The name typed, or null when the person left it as it was. */
  onDone: (text: string | null) => void;
}) {
  const [text, setText] = useState(initial);
  const field = useRef<HTMLInputElement>(null);
  const finished = useRef(false);
  useLayoutEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, []);
  const finish = (value: string | null) => {
    if (finished.current) return;
    finished.current = true;
    const name = value?.trim() ?? "";
    onDone(name === "" || name === initial.trim() ? null : name);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter" || event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      finish(event.key === "Enter" ? text : null);
    }
  };
  return (
    <input
      ref={field}
      className="chat-name-field"
      aria-label={label}
      value={text}
      maxLength={MAX_NAME}
      spellCheck={false}
      autoComplete="off"
      onChange={(event) => setText(event.target.value)}
      onKeyDown={onKeyDown}
      onBlur={(event) => {
        if (event.currentTarget.ownerDocument.hasFocus()) finish(text);
      }}
    />
  );
}
