import type {
  AgentProviderId,
  AgentStatus,
  ChatItem,
  ChatQueued,
  ChatState,
  ReviewFile,
  Settings,
} from "@arcue/protocol";
import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { agentInfo, isConnected, percent, resetTime, timeUntil, windowName } from "../agents";
import { plural } from "../format";
import { isPromptKey, isSubmitKey } from "../shortcuts";
import type { AssetSession } from "../store/asset-session";
import {
  agentStatus,
  type ChatSession,
  type ChatView,
  earlierOf,
  hasEarlier,
  lineIdOf,
  type OpenModel,
  pendingModelLine,
} from "../store/chat";
import { queuedComments } from "../store/history";
import { Store, useSelect } from "../store/observable";
import type { WorkspaceStore } from "../store/workspace-store";
import { AgentPicker, useMinute } from "./AgentMenu";
import { AgentSetup, asksWindows, DownloadButton, SigningIn } from "./AgentSetup";
import { ChangeHistory } from "./ChangeHistory";
import { CommentChip, Fold, Item, type ItemContext, ModelLine, useElapsed, useQueuedCount } from "./ChatItems";
import { ChatList, listedName, MAX_CHAT_NAME, NameField } from "./ChatList";
import { type ChatEntry, foldTurns, withoutRepeatedLines } from "./chat-turns";
import { fitHeight, IconButton, Tip } from "./controls";
import type { IconName } from "./Icon";
import { Icon } from "./Icon";

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const QUEUE_KEYS = IS_MAC ? "⌘⇧↵" : "Ctrl+Shift+↵";
/** How close to the top, in screens, the person scrolls before the conversation reads its earlier part. */
const EARLIER_SCREENS = 2;
const NO_ITEMS: readonly ChatItem[] = [];
const MAX_MESSAGE_CHARS = 100_000;
/** How long the agent's program may take to start before the chat says what may hold it up. */
const SLOW_START_MS = 5000;
/** How full a usage window must be before the chat mentions it. */
const NEARLY_PERCENT = 90;
/** Stands for every queued comment in `commentsOnTheirWay`, while a queued message will take them. */
const ALL_QUEUED = "*";
/** The React key of the model line before a message is sent, which the line keeps as the message goes. */
const PENDING_LINE = "model-line:pending";

/** What keeps the agent from taking a message, which the chat explains above the box to write in. */
type Blocker =
  | { kind: "limit"; resetsAt: number | null }
  | { kind: "signed-out" }
  | { kind: "signing-in" }
  | { kind: "outdated" }
  | { kind: "installing" }
  | { kind: "failed" };

/**
 * The window's agent chat beside its tabs: until an agent is set up, what it would do and how to connect it; then one
 * chat at a time, with its conversation, what waits, and the box to write in, or the list of chats in its place.
 */
export function ChatPanel({
  store,
  session,
  toggle,
  now: clock,
}: {
  store: WorkspaceStore;
  /** The asset on screen, which a message goes with; null on a tab without a model. */
  session: AssetSession | null;
  /** The button that hides the chat, the header's last. */
  toggle: ReactNode;
  now: () => Date;
}) {
  const agents = store.agents;
  const shown = useSelect(store.models, (models) => (session ? (models[session.assetId] ?? null) : null));
  const chatId = useSelect(store.state, (view) => view.chat.id);
  const listShown = useSelect(store.state, (view) => view.chat.list);
  const chat = useMemo(() => store.chat(chatId), [store, chatId]);
  const history = useSelect(store.state, (view) => view.chatHistory);
  useEffect(() => {
    void chat.load();
  }, [chat]);
  const state = useSelect(chat.state, (view) => view.chat);
  const status = useSelect(agents.state, (view) => agentStatus(view, state?.provider ?? null));
  const settings = useSelect(store.state, (view) => view.settings);
  const agentsUnknown = useSelect(agents.state, (view) => view.providers === null);
  const provider = status?.provider ?? null;
  useEffect(() => {
    if (provider) void agents.check(provider);
  }, [agents, provider]);
  const now = useMinute();
  const connected = provider !== null && isConnected(settings, provider);
  const setup = status !== null && (!connected || status.state === "missing" || asksWindows(status, connected));
  const copy = setup || (status === null && !agentsUnknown);
  const list = listShown && !setup && status !== null;
  const showsHistory = history && !list;
  const renaming = useSelect(store.renaming, (state) => state.chatId === chatId) && !list;
  const limit = useMemo(() => trailingLimit(state), [state]);
  const [triedAgain, setTriedAgain] = useState<string | null>(null);
  const [boxFocus, setBoxFocus] = useState(0);
  const room = status !== null && hasRoom(status);
  const limitResetsAt = limit && limit.id !== triedAgain && !room ? limit.resetsAt : null;
  const blockedState = status && !setup ? status.state : null;
  const blocker = useMemo(
    () => (blockedState === null ? null : blockerOf(blockedState, limitResetsAt, now)),
    [blockedState, limitResetsAt, now],
  );
  const working = !setup && status !== null && state !== null && state.status !== "idle";
  const loading = agentsUnknown || (status !== null && !setup && !conversationShown(state));
  const name = status?.name ?? "The agent";
  const summary = useSelect(store.chats.state, () => store.chats.summary(chatId));
  const renamed = useSelect(store.chats.state, (view) => view.renamed[chatId]);
  const exists = useSelect(chat.state, () => !chat.isEmpty()) || summary !== null;
  const named = renamed ?? summary?.title ?? state?.title ?? null;
  const chatName = named ?? (state ? firstLine(state) : null) ?? (summary ? listedName(summary) : null);
  const title = showsHistory ? "Comment history" : setup || status === null ? "Agent chat" : (chatName ?? "New chat");
  const agentName = useCallback(
    (id: AgentProviderId) => agentStatus(agents.state.get(), id)?.name ?? agentInfo(id).account,
    [agents],
  );
  const pane = list ? "list" : "chat";
  const entered = useRef<{ pane: string; from: string | null }>({ pane, from: null });
  if (entered.current.pane !== pane) entered.current = { pane, from: list ? "is-from-left" : "is-from-right" };

  const lastStopped = useMemo(() => {
    const last = state?.items.at(-1);
    return last?.kind === "notice" && last.problem?.code === "stopped" ? last.id : null;
  }, [state?.items]);
  useEffect(() => {
    if (lastStopped && provider) void agents.check(provider);
  }, [agents, provider, lastStopped]);

  const copying = useRef(false);
  const copyPrompt = useCallback(async () => {
    if (!session || copying.current) return;
    copying.current = true;
    try {
      const text = store.draft(chatId);
      if (text.trim() !== "") {
        store.setDraft(chatId, "");
        if (!(await session.addTextComment(text))) {
          store.returnDraft(chatId, text);
          return;
        }
      }
      await session.copyPrompt();
    } finally {
      copying.current = false;
    }
  }, [store, session, chatId]);

  const context = useMemo<ItemContext>(
    () => ({
      name,
      company: provider ? agentInfo(provider).company : "",
      program: provider ? agentInfo(provider).program : "",
      retry: () => {
        const review = session?.state.get().review ?? null;
        const comments = review ? queuedComments(review).map((comment) => comment.id) : [];
        void chat.send(shown, "Continue", "now", comments, session?.comparisonStart());
      },
      restart: () => {
        const last = chat.state.get().chat?.items.findLast((item) => item.kind === "user");
        store.newChat();
        const next = store.state.get().chat.id;
        if (last?.kind === "user" && store.draft(next).trim() === "") store.setDraft(next, last.text);
      },
      store,
    }),
    [store, chat, session, shown, name, provider],
  );

  return (
    <aside className="chat-column" aria-label="Agent chat">
      <div className="chat-head">
        {list ? (
          <span className="chat-title">Chats</span>
        ) : (
          <>
            {!setup && status !== null ? <BackButton store={store} chatId={chatId} exists={exists} /> : null}
            {renaming && !showsHistory ? (
              <TitleField store={store} name={chatName ?? ""} />
            ) : (
              <ChatTitle
                key={chatId}
                title={title}
                named={state === null ? undefined : (renamed ?? state.title)}
                isNew={!showsHistory && !setup && status !== null && chatName === null}
                onRename={
                  !showsHistory && !setup && status !== null && exists
                    ? () => store.startRename(chatId, (chatName ?? "").slice(0, MAX_CHAT_NAME))
                    : null
                }
              />
            )}
            <IconButton
              small
              icon="commentHistory"
              label="Comment history"
              className="chat-head-btn"
              pressed={showsHistory}
              onClick={() => store.showChatHistory(!history)}
            />
          </>
        )}
        {!setup && status !== null ? (
          <IconButton small icon="newChat" label="New chat" className="chat-head-btn" onClick={() => store.newChat()} />
        ) : null}
        {toggle}
      </div>
      <div className={entered.current.from ? `chat-pane ${entered.current.from}` : "chat-pane"} key={pane}>
        {list ? (
          <ChatList store={store} now={clock} />
        ) : showsHistory ? (
          <div className="chat-history">
            {session ? (
              <ChangeHistory session={session} now={clock} agentName={agentName} />
            ) : (
              <p className="history-none">Changes to the model show here.</p>
            )}
          </div>
        ) : setup ? (
          <AgentSetup
            agents={agents}
            status={status}
            connected={connected}
            adopting={settings?.agents?.[status.provider]?.connected === undefined}
          />
        ) : (
          <Conversation
            key={chatId}
            store={store}
            state={state}
            chat={chat}
            session={session}
            model={shown}
            name={name}
            blocker={blocker}
            starting={status?.state === "starting"}
            context={context}
          />
        )}
        {list || (!session && copy) ? null : (
          <div className="panel-foot chat-foot">
            {!setup && state ? (
              <Queue store={store} chat={chat} queue={state.queue} paused={state.paused} carriers={carriersOf(state)} />
            ) : null}
            {status && blocker ? (
              <BlockerBanner
                store={store}
                status={status}
                blocker={blocker}
                now={now}
                copyPrompt={copyPrompt}
                tryAgain={() => {
                  if (limit) setTriedAgain(limit.id);
                  setBoxFocus((count) => count + 1);
                }}
              />
            ) : status && !setup ? (
              <NearlyNote status={status} now={now} />
            ) : null}
            <ChatError chat={chat} />
            <Composer
              store={store}
              session={session}
              model={shown}
              chat={chat}
              working={working}
              status={status}
              settings={settings}
              copy={copy}
              loading={loading}
              blocked={blocker !== null}
              copyPrompt={copyPrompt}
              focusRequest={boxFocus}
            />
          </div>
        )}
      </div>
    </aside>
  );
}

/**
 * Goes to the list of chats. A dot on it says another chat needs the person: sand while one waits for an answer, white
 * once one finished unread. Before the first chat there is none.
 */
const BackButton = memo(function BackButton({
  store,
  chatId,
  exists,
}: {
  store: WorkspaceStore;
  chatId: string;
  exists: boolean;
}) {
  const attention = useSelect(store.chats.state, () => store.chats.attention(chatId));
  const any = useSelect(store.chats.state, (view) => view.all.chats.length > 0 || view.all.failed);
  if (!exists && !any) return null;
  const label =
    attention === "waiting" ? "Chats, one waiting for you" : attention === "unread" ? "Chats, one finished" : "Chats";
  return (
    <Tip label="Chats">
      <button
        type="button"
        className="ibtn ibtn-sm chat-head-btn chat-back"
        aria-label={label}
        onClick={() => store.showChatList()}
      >
        <Icon name="chevronLeft" />
        {attention ? <span className={`chat-back-dot is-${attention}`} /> : null}
      </button>
    </Tip>
  );
});

/**
 * The chat's name in its header, which a click renames once the chat has begun. A name the agent gives while the chat
 * shows comes in with a short reveal; one the chat had when it loaded, or the person gave it, shows as it is. `named`
 * is undefined until the chat loaded.
 */
function ChatTitle({
  title,
  named,
  isNew,
  onRename,
}: {
  title: string;
  named: string | null | undefined;
  isNew: boolean;
  onRename: (() => void) | null;
}) {
  const before = useRef(named);
  const lastTitle = useRef(title);
  const [revealed, setRevealed] = useState<string | null>(null);
  useEffect(() => {
    if (before.current === null && typeof named === "string" && lastTitle.current !== named) setRevealed(named);
    before.current = named;
  }, [named]);
  useEffect(() => {
    lastTitle.current = title;
  });
  const classes = ["chat-title", revealed === title ? "is-named" : "", isNew ? "is-new" : ""].filter(Boolean).join(" ");
  if (!onRename) {
    return (
      <span key={title} className={classes} title={title}>
        {title}
      </span>
    );
  }
  return (
    <button
      key={title}
      type="button"
      className={`${classes} chat-title-btn`}
      title={title}
      aria-label={`Rename ${title}`}
      onClick={onRename}
    >
      {title}
    </button>
  );
}

/** The field that renames the chat in its header. Enter or a click elsewhere names it; Escape leaves it as it was. */
function TitleField({ store, name }: { store: WorkspaceStore; name: string }) {
  return (
    <span className="chat-title chat-title-edit">
      <NameField store={store} name={name} label="Chat name" />
    </span>
  );
}

/** The first line of the chat's first message, which names it until it has a name. */
function firstLine(state: ChatState): string | null {
  for (const item of state.items) {
    if (item.kind !== "user") continue;
    const line = item.text.trim().split("\n")[0]?.trim();
    if (line) return line;
    if (item.comments.length > 0) return item.comments.length === 1 ? "1 comment" : `${item.comments.length} comments`;
  }
  return null;
}

function blockerOf(state: AgentStatus["state"], limitResetsAt: number | null, now: number): Blocker | null {
  switch (state) {
    case "signed-out":
      return { kind: "signed-out" };
    case "signing-in":
      return { kind: "signing-in" };
    case "outdated":
      return { kind: "outdated" };
    case "installing":
      return { kind: "installing" };
    case "failed":
      return { kind: "failed" };
  }
  if (limitResetsAt !== null && limitResetsAt > now) return { kind: "limit", resetsAt: limitResetsAt };
  return null;
}

/**
 * The usage limit that refused the chat's last message, and when it resets: the limit notice the chat ended with, before
 * anything the agent did after it. A full usage bar alone blocks nothing, since the agent may still have credits.
 */
function trailingLimit(state: ChatState | null): { id: string; resetsAt: number | null } | null {
  if (!state) return null;
  for (let index = state.items.length - 1; index >= 0; index--) {
    const item: ChatItem | undefined = state.items[index];
    if (!item || item.kind === "agent" || item.kind === "step") return null;
    if (item.kind === "notice" && item.problem?.code === "limit") {
      return { id: item.id, resetsAt: item.problem.resetsAt ?? null };
    }
  }
  return null;
}

/** Whether the agent says its plan has room again: it reports its usage, and none of it is used up. */
function hasRoom(status: AgentStatus): boolean {
  return status.usage?.windows.every((window) => window.usedPercent < 100) ?? false;
}

/** The notices a banner above the box explains, which the conversation leaves out while it shows. */
function explained(state: ChatState, blocker: Blocker | null): ReadonlySet<string> {
  const ids = new Set<string>();
  if (!blocker) return ids;
  const code =
    blocker.kind === "limit"
      ? "limit"
      : blocker.kind === "signed-out" || blocker.kind === "signing-in"
        ? "signed-out"
        : blocker.kind === "outdated" || blocker.kind === "installing"
          ? "outdated"
          : null;
  for (let index = state.items.length - 1; index >= 0; index--) {
    const item = state.items[index];
    if (!item || item.kind === "agent" || item.kind === "step") break;
    if (item.kind === "notice" && item.problem?.code === code) ids.add(item.id);
  }
  return ids;
}

/**
 * Whether a click is the second or later of a quick series, such as the rest of a double click on Send, which turns
 * into Stop under the pointer.
 */
function laterClick(event: MouseEvent): boolean {
  return event.detail > 1;
}

/** A message that failed to send as the chat shows it while it is sent again: last, and no longer failed. */
function sending(item: ChatItem): ChatItem {
  if (item.kind !== "user" || item.failed === undefined) return item;
  const { failed: _failed, ...rest } = item;
  return rest;
}

/**
 * The conversation's first item and how far down the conversation it is. The browser keeps the view in place when items
 * arrive above it, but not at the very top, where the chat keeps this item in place instead.
 */
function firstItem(body: HTMLElement): { element: Element; top: number } | null {
  const element = body.querySelector(".chat-items > li");
  return element ? { element, top: offsetIn(body, element) } : null;
}

/**
 * Lays out the items an earlier page put before `kept` in full for a moment, rather than at the small size an item that
 * never showed takes, so the view holds still as they land and they keep their real size once they scroll away.
 */
function renderOnce(body: HTMLElement, kept: Element): void {
  const fresh: HTMLElement[] = [];
  for (const item of body.querySelectorAll<HTMLElement>(".chat-items > li")) {
    if (item === kept) break;
    item.style.contentVisibility = "visible";
    fresh.push(item);
  }
  if (fresh.length === 0) return;
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      for (const item of fresh) item.style.contentVisibility = "";
    }),
  );
}

function offsetIn(body: HTMLElement, element: Element): number {
  return element.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop;
}

/** Scrolls to the end and remembers where, so the scroll event this causes isn't taken for the person scrolling away. */
function toBottom(body: HTMLElement, own: { current: number | null }): void {
  body.scrollTop = body.scrollHeight;
  own.current = body.scrollTop;
}

/** An entry of the conversation, or the model line a message from the tab would start with. */
type ShownEntry = ChatEntry | { kind: "line"; id: string; name: string };

function Conversation({
  store,
  state,
  chat,
  session,
  model,
  name,
  blocker,
  starting,
  context,
}: {
  store: WorkspaceStore;
  state: ChatState | null;
  chat: ChatSession;
  /** The model on screen; null on a tab without one. */
  session: AssetSession | null;
  model: OpenModel | null;
  name: string;
  blocker: Blocker | null;
  /** Whether the agent's program is starting. */
  starting: boolean;
  context: ItemContext;
}) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const ownScroll = useRef<number | null>(null);
  /** The first item and how far down the conversation it is, to keep it in place when earlier items arrive at the top. */
  const first = useRef<{ element: Element; top: number } | null>(null);
  const shown = conversationShown(state);
  const lastUser = state?.items.findLast((item) => item.kind === "user")?.id;
  const asking = state?.items.findLast((item) => item.kind === "request" && item.state === "pending")?.id;
  useLayoutEffect(() => {
    if (lastUser === undefined && asking === undefined) return;
    pinned.current = true;
    const body = bodyRef.current;
    if (body) toBottom(body, ownScroll);
  }, [lastUser, asking]);
  useLayoutEffect(() => {
    const body = bodyRef.current;
    const content = contentRef.current;
    if (!shown || !body || !content) return;
    const stick = () => {
      if (pinned.current) toBottom(body, ownScroll);
    };
    stick();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(stick);
    observer.observe(body);
    observer.observe(content);
    return () => observer.disconnect();
  }, [shown]);
  const hiddenNotices = useMemo(() => (state ? explained(state, blocker) : new Set<string>()), [state, blocker]);
  const outgoing = useSelect(chat.state, (view) => view.outgoing);
  const retrying = useSelect(chat.state, (view) => view.retrying);
  const stateItems = state?.items;
  const earlierItems = useSelect(chat.state, (view) => earlierOf(view)?.items ?? NO_ITEMS);
  const more = useSelect(chat.state, hasEarlier);
  const sendsTurn = (outgoing !== null && outgoing.item.delivery === "turn") || retrying !== null;
  const running = (state !== null && state.status !== "idle") || sendsTurn;
  const comes = useSelect(store.bringing, (view) => view.chatId === chat.chatId);
  const models = useSelect(store.models, (open) => open);
  const pending = useSelect(chat.state, (view) => (comes ? null : pendingModelLine(view, model, models)));
  const entries = useMemo(() => {
    const all = [...earlierItems, ...(stateItems ?? [])];
    const items = withoutRepeatedLines(all).flatMap((item) =>
      hiddenNotices.has(item.id) ? [] : item.id === retrying ? [sending(item)] : [item],
    );
    const sent = outgoing && !items.some((item) => item.id === outgoing.item.id) ? outgoing : null;
    const latest = items.findLast((item) => item.kind === "model");
    const lined =
      sent !== null &&
      ((latest?.kind === "model" && latest.asset === sent.item.asset) ||
        all.some((item) => item.id === lineIdOf(sent.item.id)));
    if (sent) items.push(sent.item);
    const shownEntries: ShownEntry[] = foldTurns(items);
    if (sent?.line && !lined) shownEntries.splice(-1, 0, { kind: "line", id: PENDING_LINE, name: sent.line });
    if (pending !== null) {
      shownEntries.push({ kind: "line", id: sent?.line ? `${PENDING_LINE}:next` : PENDING_LINE, name: pending });
    }
    return shownEntries;
  }, [earlierItems, stateItems, hiddenNotices, outgoing, retrying, pending]);
  const lastItem = entries.findLastIndex((entry) => entry.kind !== "line");
  const lastLine = entries.findLastIndex((entry) => entry.kind === "item" && entry.item.kind === "model");
  const chatModel = state?.model ?? null;
  useLayoutEffect(() => {
    if (!outgoing) return;
    pinned.current = true;
    const body = bodyRef.current;
    if (body) toBottom(body, ownScroll);
  }, [outgoing]);
  const unpin = useCallback(() => {
    pinned.current = false;
    ownScroll.current = null;
  }, []);
  useLayoutEffect(() => {
    const body = bodyRef.current;
    const kept = first.current;
    if (!body || !kept || earlierItems.length === 0 || !kept.element.isConnected) return;
    renderOnce(body, kept.element);
    if (pinned.current || body.scrollTop !== 0) return;
    const moved = offsetIn(body, kept.element) - kept.top;
    if (moved <= 0) return;
    body.scrollTop = moved;
    ownScroll.current = body.scrollTop;
  }, [earlierItems]);
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    first.current = firstItem(body);
    if (shown && more && body.scrollTop < body.clientHeight * EARLIER_SCREENS) void chat.loadEarlier();
  });
  if (!state || !shown) {
    return (
      <div className="panel-body chat-body" ref={bodyRef} aria-busy="true">
        <ChatSkeleton />
      </div>
    );
  }
  const idle = state.status === "idle" && !sendsTurn;
  const waiting = state.paused && state.queue.length > 0;
  return (
    <div
      className="panel-body chat-body"
      ref={bodyRef}
      onScroll={(event) => {
        const body = event.currentTarget;
        first.current = firstItem(body);
        if (more && body.scrollTop < body.clientHeight * EARLIER_SCREENS) void chat.loadEarlier();
        if (ownScroll.current !== null && Math.abs(body.scrollTop - ownScroll.current) < 1) return;
        ownScroll.current = null;
        pinned.current = body.scrollHeight - body.scrollTop - body.clientHeight < 24;
      }}
      onWheel={(event) => {
        if (event.deltaY < 0 && event.currentTarget.scrollTop > 0) {
          pinned.current = false;
          ownScroll.current = null;
        }
      }}
    >
      <div className="chat-content" ref={contentRef}>
        {lastItem === -1 ? (
          <p className="chat-empty">
            {model
              ? `${name} sees the model you have open and the comments you send with a message.`
              : `Ask ${name} anything, or open a model to send it comments.`}
          </p>
        ) : null}
        {more ? <EarlierSkeleton /> : null}
        <ol className="chat-items" aria-label="Conversation">
          {entries.map((entry, index) =>
            entry.kind === "line" ? (
              <li key={entry.id}>
                <ModelLine name={entry.name} />
              </li>
            ) : entry.kind === "fold" ? (
              <li key={entry.id}>
                <Fold fold={entry} chat={chat} session={session} context={context} onToggle={unpin} />
              </li>
            ) : (
              <li key={entry.item.id}>
                <Item
                  item={entry.item}
                  chat={chat}
                  session={session}
                  last={index === lastItem}
                  idle={idle && !waiting}
                  context={context}
                  chatModel={entry.item.kind === "user" && index > lastLine ? chatModel : null}
                />
              </li>
            ),
          )}
        </ol>
        {state.retrying ? (
          <Retrying text={state.retrying} company={context.company} />
        ) : running ? (
          <Working
            waiting={state.status === "waiting"}
            startedAt={state.startedAt ?? outgoing?.at ?? null}
            starting={starting}
            name={name}
            program={context.program}
          />
        ) : null}
      </div>
    </div>
  );
}

/**
 * The line that says the agent works, or waits for the person, at the end of the conversation. When the agent's
 * program takes long to start, it says why that may be: macOS asks once before it opens a program from the internet.
 */
function Working({
  waiting,
  startedAt,
  starting,
  name,
  program,
}: {
  waiting: boolean;
  startedAt: number | null;
  starting: boolean;
  name: string;
  program: string;
}) {
  const elapsed = useElapsed(startedAt);
  const [slowStart, setSlowStart] = useState(false);
  useEffect(() => {
    setSlowStart(false);
    if (!starting) return;
    const timer = setTimeout(() => setSlowStart(true), SLOW_START_MS);
    return () => clearTimeout(timer);
  }, [starting]);
  return (
    <div className="chat-working-block">
      <div className="chat-working">
        <span className={waiting ? "chat-wait-dot" : "chat-pulse"} />
        <span className="chat-working-label">
          <span aria-live="polite">{waiting ? "Waiting for you" : "Working"}</span>
          {waiting ? null : ` for ${elapsed}`}
        </span>
      </div>
      {slowStart ? (
        <p className="chat-working-note" role="status">
          {IS_MAC
            ? `${name} is starting. If macOS asks whether to open ${program}, choose Open.`
            : `${name} is still starting.`}
        </p>
      ) : null}
    </div>
  );
}

/** The agent lost its service and tries again, such as "Trying again, 2 of 5". */
function Retrying({ text, company }: { text: string; company: string }) {
  const attempt = /(\d+)\s*\/\s*(\d+)/.exec(text);
  return (
    <div className="chat-line" role="status">
      <Icon name="alert" className="chat-line-ic" />
      <span className="chat-line-text">
        Lost the connection to {company}.{" "}
        <span className="chat-faint">{attempt ? `Trying again, ${attempt[1]} of ${attempt[2]}` : "Trying again"}</span>
      </span>
    </div>
  );
}

const Queue = memo(function Queue({
  store,
  chat,
  queue,
  paused,
  carriers,
}: {
  store: WorkspaceStore;
  chat: ChatSession;
  queue: readonly ChatQueued[];
  paused: boolean;
  /** The queued messages that take their model's queued comments when they go, as `carriersOf` tells. */
  carriers: string;
}) {
  const carrying = useMemo(() => new Set(carriers.split(" ")), [carriers]);
  if (queue.length === 0) return null;
  return (
    <div className="chat-queue">
      {paused ? (
        <div className="chat-paused">
          <span>Paused</span>
          <button type="button" className="chat-btn" onClick={() => void chat.resume()}>
            Send
          </button>
        </div>
      ) : null}
      <ol aria-label="Queued messages">
        {queue.map((entry) => (
          <li key={entry.id} className="chat-queued">
            <QueuedText store={store} entry={entry} carries={carrying.has(entry.id)} />
            {entry.held ? null : (
              <IconButton small icon="trash" label="Remove from queue" onClick={() => void chat.unqueue(entry.id)} />
            )}
          </li>
        ))}
      </ol>
    </div>
  );
});

/**
 * A queued message's text, and how many queued comments of its model it takes with it, when it carries them and a tab
 * shows that model.
 */
function QueuedText({ store, entry, carries }: { store: WorkspaceStore; entry: ChatQueued; carries: boolean }) {
  const key = carries ? entry.asset : undefined;
  const assetId = useSelect(store.models, () => (key === undefined ? null : (store.openModel(key)?.assetId ?? null)));
  const comments = useQueuedCount(assetId === null ? null : store.session(assetId));
  if (comments === 0) return <span>{entry.text || "Comments only"}</span>;
  if (entry.text === "") return <span>{plural(comments, "comment")}</span>;
  return (
    <span>
      {entry.text}
      <span className="chat-faint"> · {plural(comments, "comment")}</span>
    </span>
  );
}

function BlockerBanner({
  store,
  status,
  blocker,
  now,
  copyPrompt,
  tryAgain,
}: {
  store: WorkspaceStore;
  status: AgentStatus;
  blocker: Blocker;
  now: number;
  copyPrompt: () => Promise<void>;
  /** Lets the person send again, as after they added credits. */
  tryAgain: () => void;
}) {
  const agents = store.agents;
  const busy = useSelect(agents.state, (view) => view.busy);
  const error = useSelect(agents.state, (view) => view.error);
  const { provider, name } = status;
  const info = agentInfo(provider);
  switch (blocker.kind) {
    case "limit": {
      const at = blocker.resetsAt;
      const sameDay = at !== null && new Date(at).toDateString() === new Date(now).toDateString();
      const when =
        at === null ? "" : `It resets ${sameDay ? "at" : "on"} ${resetTime(at, now)}, in ${timeUntil(at, now)}. `;
      return (
        <Banner
          icon="clock"
          title={`You've reached your ${name} limit`}
          text={`${when}Your chat and comments are kept.`}
        >
          <button type="button" className="chat-btn is-white" onClick={() => agents.open(provider, info.usageUrl)}>
            Manage usage
            <Icon name="external" />
          </button>
          <button type="button" className="chat-btn" onClick={tryAgain}>
            Try again
          </button>
          <button type="button" className="chat-btn is-quiet" onClick={() => void copyPrompt()}>
            Copy prompt instead
          </button>
        </Banner>
      );
    }
    case "signed-out":
      return (
        <Banner icon="key" title={`Sign in to ${name} again`} text={error ?? "Your sign-in expired. The chat is kept."}>
          <button
            type="button"
            className="chat-btn is-white"
            disabled={busy}
            onClick={() => void agents.connect(provider)}
          >
            Continue with {info.account}
          </button>
        </Banner>
      );
    case "signing-in":
      return (
        <Banner icon="key" title={`Sign in to ${name} again`} text={null}>
          <SigningIn agents={agents} status={status} />
        </Banner>
      );
    case "outdated":
      return (
        <Banner
          icon="download"
          title={`${name} needs an update`}
          text={error ?? `${info.company} stopped accepting this version of ${name}.`}
        >
          {status.installable ? (
            <>
              <button
                type="button"
                className="chat-btn is-white"
                disabled={busy}
                onClick={() => void agents.install(provider)}
              >
                Update {name}
              </button>
              <span className="chat-faint chat-btn-note">{capitalize(info.download)}</span>
            </>
          ) : (
            <button type="button" className="chat-btn" disabled={busy} onClick={() => void agents.restart(provider)}>
              Check again
            </button>
          )}
        </Banner>
      );
    case "installing":
      return (
        <Banner icon="download" title={`Updating ${name}`} text={null}>
          <DownloadButton name={name} progress={status.progress} />
        </Banner>
      );
    case "failed":
      return (
        <Banner icon="alert" title={`${name} couldn't start`} text={error ?? status.problem?.message ?? null}>
          <button
            type="button"
            className="chat-btn is-white"
            disabled={busy}
            onClick={() => void agents.restart(provider)}
          >
            Restart {name}
          </button>
        </Banner>
      );
  }
}

function Banner({
  icon,
  title,
  text,
  children,
}: {
  icon: IconName;
  title: string;
  text: string | null;
  children: ReactNode;
}) {
  return (
    <div className="chat-banner" role="status">
      <div className="chat-banner-top">
        <Icon name={icon} />
        <b>{title}</b>
      </div>
      {text ? <p className="chat-banner-text">{text}</p> : null}
      <div className="chat-btns">{children}</div>
    </div>
  );
}

/** One quiet line once a usage window is nearly used up. */
function NearlyNote({ status, now }: { status: AgentStatus; now: number }) {
  const window = (status.usage?.windows ?? [])
    .filter((entry) => entry.usedPercent >= NEARLY_PERCENT)
    .sort((a, b) => b.usedPercent - a.usedPercent)[0];
  if (!window) return null;
  return (
    <div className="chat-note" role="status">
      <Icon name="clock" />
      <span>
        {percent(window)}% of your {windowName(window).toLowerCase()} limit used
        {window.resetsAt ? ` · resets ${resetTime(window.resetsAt, now)}` : ""}
      </span>
    </div>
  );
}

function ChatError({ chat }: { chat: ChatSession }) {
  const error = useSelect(chat.state, (view) => view.error);
  if (!error) return null;
  return (
    <div className="chat-line chat-error" role="alert">
      <Icon name="alert" className="chat-line-ic" />
      <span className="chat-line-text">{error}</span>
      <IconButton small icon="trash" label="Dismiss" className="chat-error-x" onClick={() => chat.dismissError()} />
    </div>
  );
}

const Composer = memo(function Composer({
  store,
  session,
  model,
  chat,
  working,
  status,
  settings,
  copy,
  blocked,
  loading,
  copyPrompt,
  focusRequest,
}: {
  store: WorkspaceStore;
  /** The model on screen, whose queued comments go with a message; null on a tab without one. */
  session: AssetSession | null;
  model: OpenModel | null;
  chat: ChatSession;
  /** Whether the agent works on a message, so Enter steers it and Esc stops it. */
  working: boolean;
  status: AgentStatus | null;
  settings: Settings | null;
  /** Whether the box copies a prompt for any agent, while no agent is set up. */
  copy: boolean;
  /** Whether the agent can't take a message now, which the banner above says. */
  blocked: boolean;
  /** Whether the chat or the agent is still loading, so the box waits. */
  loading: boolean;
  copyPrompt: () => Promise<void>;
  /** Counts the times the banner above asked to focus the box to write in, as once the person may send again. */
  focusRequest: number;
}) {
  const chatId = chat.chatId;
  const text = useSelect(store.drafts, (drafts) => drafts[chatId] ?? "");
  const review = useSelect(session?.state ?? NO_REVIEW, (view) => view.review);
  const sending = useSelect(chat.state, (view) => view.sending);
  const modelComing = useSelect(store.bringing, (view) => view.chatId === chatId);
  const frozen = useSelect(chat.state, (view) => view.chat?.frozen ?? null);
  const key = model?.key ?? null;
  const onTheirWay = useSelect(chat.state, (view) => commentsOnTheirWay(view, key));
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (focusRequest > 0) fieldRef.current?.focus();
  }, [focusRequest]);
  const drafts = useMemo(() => {
    if (onTheirWay === ALL_QUEUED) return [];
    const queued = review ? queuedComments(review) : [];
    const shown = new Set(onTheirWay.split(" "));
    return queued.filter((comment) => !shown.has(comment.id));
  }, [review, onTheirWay]);
  useLayoutEffect(() => {
    const field = fieldRef.current;
    if (field?.value === text) fitHeight(field, 180);
  }, [text]);
  const name = status?.name ?? "the agent";
  const ready = status?.state === "ready" || status?.state === "stopped" || status?.state === "starting";
  const empty = text.trim() === "" && drafts.length === 0;
  const canSend = !copy && !blocked && !loading && frozen === null && ready && !sending && !modelComing && !empty;

  const send = async (when: "now" | "queue") => {
    if (!canSend || chat.busy() || (session !== null && !(await session.saveOpenEdit()))) return;
    const sent = store.draft(chatId);
    if (sent.trim() === "" && drafts.length === 0) return;
    fieldRef.current?.focus();
    store.setDraft(chatId, "");
    const taken = await chat.send(
      model,
      sent,
      when,
      drafts.map((comment) => comment.id),
      session?.comparisonStart(),
    );
    if (!taken) store.returnDraft(chatId, sent);
  };
  const promptKey = useRef<() => void>(() => undefined);
  useLayoutEffect(() => {
    promptKey.current = copy ? () => void copyPrompt() : () => void send("now");
  });
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (!isPromptKey(event) || store.setupShowing) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) promptKey.current();
    };
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", onKeyDown, { capture: true });
  }, [store]);
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const native = event.nativeEvent;
    if (native.isComposing) return;
    const modEnter = native.key === "Enter" && (native.metaKey || native.ctrlKey);
    if (copy && (isSubmitKey(native) || modEnter)) {
      event.preventDefault();
      if (!native.repeat) void copyPrompt();
    } else if (modEnter && native.shiftKey) {
      event.preventDefault();
      if (!native.repeat) void send(working ? "queue" : "now");
    } else if (isSubmitKey(native) || modEnter) {
      event.preventDefault();
      if (!native.repeat) void send("now");
    } else if (event.key === "Escape") {
      if (working) {
        event.preventDefault();
        void chat.stop();
      } else event.currentTarget.blur();
    }
  };
  const placeholder = copy
    ? "Use the comment tool, then copy a prompt for any agent"
    : working
      ? `Steer ${name}, or queue a follow-up`
      : session
        ? `Ask ${name} to make changes, or use the comment tool`
        : `Ask ${name} to make changes`;
  const sendLabel = session?.sendLabel ?? null;
  const copyLabel = sendLabel ?? "Copy prompt";
  let action: ReactNode;
  if (copy) {
    action = (
      <Tip label={copyLabel} shortcut="↵">
        <button type="button" className="chat-copy" onClick={() => void copyPrompt()}>
          <Icon name={sendLabel ? "sent" : "copy"} />
          {copyLabel}
        </button>
      </Tip>
    );
  } else if (working && empty) {
    action = (
      <Tip label="Stop" shortcut="Esc">
        <button
          type="button"
          className="chat-send is-stop"
          aria-label="Stop"
          onClick={(event) => {
            if (!laterClick(event)) void chat.stop();
          }}
        >
          <span className="chat-stop-square" />
        </button>
      </Tip>
    );
  } else {
    action = (
      <Tip
        label={
          <span className="tip-rows">
            <span>
              {working ? "Send now" : "Send"}
              <kbd>↵</kbd>
            </span>
            {working ? (
              <span className="tip-dim">
                Queue
                <kbd>{QUEUE_KEYS}</kbd>
              </span>
            ) : null}
            <span className="tip-dim">
              New line
              <span>
                <kbd>⇧</kbd>
                <kbd>↵</kbd>
              </span>
            </span>
          </span>
        }
      >
        <button type="submit" className="chat-send" aria-label={working ? "Send now" : "Send"} disabled={!canSend}>
          <Icon name="arrowUp" />
        </button>
      </Tip>
    );
  }
  return (
    <form
      className={blocked ? "chat-composer is-dim" : "chat-composer"}
      data-keeps-mod-enter=""
      onSubmit={(event) => {
        event.preventDefault();
        void send("now");
      }}
    >
      {drafts.length > 0 ? (
        <ul className="chat-drafts" aria-label="Comments to send">
          {drafts.map((comment, index) => (
            <li key={comment.id} className="chat-draft">
              {session ? (
                <>
                  <CommentChip session={session} comment={comment} number={index + 1} className="chat-draft-main" />
                  <IconButton
                    small
                    icon="trash"
                    className="chat-draft-x"
                    label={`Delete comment ${index + 1}`}
                    onClick={() => void session.deleteDraft(comment.id)}
                  />
                </>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      <textarea
        ref={fieldRef}
        rows={1}
        value={text}
        placeholder={placeholder}
        disabled={loading || frozen !== null}
        aria-label={copy ? "Note for the prompt" : `Message to ${name}`}
        maxLength={MAX_MESSAGE_CHARS}
        onChange={(event) => store.setDraft(chatId, event.target.value)}
        onFocus={() => {
          if (!copy && status) void store.agents.check(status.provider);
        }}
        onKeyDown={onKeyDown}
      />
      <div className="chat-composer-row">
        {loading ? (
          <span className="chat-pill chat-picker is-loading" aria-hidden="true">
            <span className="chat-skel" />
          </span>
        ) : !copy && status ? (
          <AgentPicker store={store} status={status} settings={settings} />
        ) : null}
        <span className="chat-spacer" />
        {action}
      </div>
    </form>
  );
});

const NO_REVIEW = new Store<{ review: ReviewFile | null }>({ review: null });

/**
 * The queued comments of the model on screen, by its key, that a message already carries on its way to the agent, which
 * the composer stops showing: the message on its way to the core, every one while a queued message about the model will
 * take them, and the ones of the message the agent works on before its round is saved. Ids joined by spaces, or
 * `ALL_QUEUED`, so the composer renders only when they change.
 */
function commentsOnTheirWay(view: ChatView, key: string | null): string {
  if (view.outgoing) return view.outgoing.item.comments.join(" ");
  const chat = view.chat;
  if (!chat || chat.status === "idle") return "";
  if (key !== null && chat.queue.some((entry) => !entry.held && entry.asset === key)) return ALL_QUEUED;
  const last = chat.items.findLast((item) => item.kind === "user" && item.delivery === "turn");
  return last?.kind === "user" && last.failed === undefined ? last.comments.join(" ") : "";
}

/**
 * The queued messages that take their model's queued comments when they go, once the running turn ends: for each
 * model, the first about it that carries no comments of its own. Ids joined by spaces, so the queue renders only when
 * they change. None while no turn runs, since the next message the person sends takes them then, and none about no
 * model.
 */
function carriersOf(chat: Pick<ChatState, "status" | "queue">): string {
  if (chat.status === "idle") return "";
  const models = new Set<string>();
  const carriers: string[] = [];
  for (const entry of chat.queue) {
    if (entry.held || entry.asset === undefined || models.has(entry.asset)) continue;
    models.add(entry.asset);
    carriers.push(entry.id);
  }
  return carriers.join(" ");
}

/** Whether the chat has something to show: it read its file, or it holds messages while it reads it again. */
function conversationShown(state: ChatState | null): boolean {
  return state !== null && !(state.loading && state.items.length === 0);
}

/** Grey lines in the shape of a conversation while the chat loads. */
/** Stands for the earlier conversation above, while it is read. */
function EarlierSkeleton() {
  return (
    <div className="chat-skeleton is-earlier" role="status" aria-label="Loading earlier messages">
      <span className="chat-skel is-user is-narrow" />
      <span className="chat-skel" />
      <span className="chat-skel is-short" />
    </div>
  );
}

function ChatSkeleton() {
  return (
    <div className="chat-skeleton" role="status" aria-label="Loading the chat">
      <span className="chat-skel is-user" />
      <span className="chat-skel" />
      <span className="chat-skel is-short" />
      <span className="chat-skel is-user is-narrow" />
      <span className="chat-skel" />
      <span className="chat-skel is-short" />
    </div>
  );
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
