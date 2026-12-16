import type { AgentProblem, ChatItem, ChatModel, Comment, ReviewFile } from "@arcue/protocol";
import { fileNameOf } from "@arcue/scene";
import { memo, useDeferredValue, useEffect, useMemo, useState } from "react";
import { plural } from "../format";
import { Markdown } from "../markdown";
import type { AssetSession } from "../store/asset-session";
import type { ChatSession } from "../store/chat";
import { currentMessage, messageForRound, queuedComments } from "../store/history";
import { type Readable, Store, useSelect } from "../store/observable";
import type { WorkspaceStore } from "../store/workspace-store";
import { type ChatFold, duration, foldLabel, sameFold } from "./chat-turns";
import type { IconName } from "./Icon";
import { Icon } from "./Icon";

/** What the conversation's items need from the chat around them. */
export interface ItemContext {
  /** The agent's name for people, such as "ChatGPT". */
  name: string;
  /** Who runs the agent's service, such as "OpenAI". */
  company: string;
  /** The program that runs the agent on this computer, such as "Codex". */
  program: string;
  /** Tries the failed reply again, with the comments waiting to be sent. */
  retry(): void;
  /** Starts a new conversation, with the person's last message back in the box to send there. */
  restart(): void;
  /** The window, which keeps the answers started for the agent's questions until they are sent. */
  store: WorkspaceStore;
}

/**
 * One entry of the conversation. `session` is the model on screen, or null on a tab without one. `last` says whether
 * nothing came after it, so a failed reply can be tried again. `chatModel` is the chat's model for a message after the
 * chat's latest model line, which its comments are on when no tab has the key it names, as after a relink handed the
 * key over.
 */
export const Item = memo(function Item({
  item,
  chat,
  session,
  last,
  idle,
  context,
  chatModel = null,
}: {
  item: ChatItem;
  chat: ChatSession;
  session: AssetSession | null;
  last: boolean;
  idle: boolean;
  context: ItemContext;
  chatModel?: ChatModel | null;
}) {
  switch (item.kind) {
    case "user":
      return (
        <>
          <div className={item.failed !== undefined ? "cm-user is-failed" : "cm-user"}>
            {item.text ? <p>{item.text}</p> : null}
            {item.comments.length > 0 ? (
              <SentComments
                store={context.store}
                chat={chat}
                shown={session}
                asset={item.asset}
                chatModel={chatModel}
                ids={item.comments}
                round={item.round}
              />
            ) : null}
          </div>
          {item.failed !== undefined ? <Unsent item={item} chat={chat} offer={idle} /> : null}
        </>
      );
    case "agent":
      return <AgentText text={item.text} />;
    case "model":
      return <ModelLine name={item.name} />;
    case "step":
      return (
        <div className={`cm-step is-${item.state}`} title={item.detail}>
          <div className="cm-step-line">
            <Icon name={STEP_ICONS[item.tool]} className="cm-ic" />
            <span className="cm-step-title">{item.title}</span>
            {item.state === "running" ? <span className="cm-spinner" role="img" aria-label="Running" /> : null}
            {item.state === "failed" ? (
              <span className="cm-step-failed" role="img" aria-label="Failed">
                <Icon name="alert" className="cm-ic cm-failed" />
              </span>
            ) : null}
          </div>
        </div>
      );
    case "turn":
      return item.durationMs === null ? null : <p className="cm-turn">Worked for {duration(item.durationMs)}</p>;
    case "request":
      return <Request item={item} chat={chat} store={context.store} />;
    case "notice":
      if (item.tone === "info" || !item.problem) {
        return (
          <div className={`cm-notice is-${item.tone}`}>
            {item.tone === "info" ? null : <Icon name="alert" className="cm-ic cm-notice-ic" />}
            <span>{item.text}</span>
          </div>
        );
      }
      return (
        <FailedLine problem={item.problem} text={item.text} offer={last && idle} session={session} context={context} />
      );
  }
});

/** A run of the agent's steps under one line that opens them. */
export const Fold = memo(
  function Fold({
    fold,
    chat,
    session,
    context,
    onToggle,
  }: {
    fold: ChatFold;
    chat: ChatSession;
    session: AssetSession | null;
    context: ItemContext;
    onToggle(): void;
  }) {
    const [open, setOpen] = useState(false);
    return (
      <div className={open ? "cm-fold is-open" : "cm-fold"}>
        <button
          type="button"
          className="cm-fold-toggle"
          aria-expanded={open}
          onClick={() => {
            onToggle();
            setOpen(!open);
          }}
        >
          <span>{foldLabel(fold)}</span>
          <Icon name="chevronRight" className="cm-ic cm-fold-chevron" />
        </button>
        {open ? <FoldedItems items={fold.items} chat={chat} session={session} context={context} /> : null}
      </div>
    );
  },
  (before, after) =>
    sameFold(before.fold, after.fold) &&
    before.chat === after.chat &&
    before.session === after.session &&
    before.context === after.context &&
    before.onToggle === after.onToggle,
);

/** The items a fold holds, as the conversation shows them. */
export function FoldedItems({
  items,
  chat,
  session,
  context,
}: {
  items: readonly ChatItem[];
  chat: ChatSession;
  session: AssetSession | null;
  context: ItemContext;
}) {
  return (
    <ol className="cm-fold-items">
      {items.map((item) => (
        <li key={item.id}>
          <Item item={item} chat={chat} session={session} last={false} idle={false} context={context} />
        </li>
      ))}
    </ol>
  );
}

/** Under a message that never reached the agent, with a way to send it again once nothing else runs. */
function Unsent({
  item,
  chat,
  offer,
}: {
  item: Extract<ChatItem, { kind: "user" }>;
  chat: ChatSession;
  offer: boolean;
}) {
  return (
    <div className="cm-unsent" role="alert">
      <p className="cm-unsent-line">
        Error sending the message
        {offer ? (
          <button type="button" className="chat-link" onClick={() => void chat.retry(item.id)}>
            Retry
          </button>
        ) : null}
      </p>
      {item.failed ? <p className="cm-unsent-why">{item.failed}</p> : null}
    </div>
  );
}

/** A reply that failed, in one line, with a way on when it is the last thing in the chat. */
function FailedLine({
  problem,
  text,
  offer,
  session,
  context,
}: {
  problem: AgentProblem;
  text: string;
  offer: boolean;
  session: AssetSession | null;
  context: ItemContext;
}) {
  const waiting = useQueuedCount(session);
  const said =
    problem.code === "network"
      ? `Lost the connection to ${context.company}.`
      : problem.code === "stopped"
        ? `${context.name} stopped unexpectedly. Arcue restarted it.`
        : text;
  return (
    <div className="chat-line" role="alert">
      <Icon name="alert" className="chat-line-ic" />
      <span className="chat-line-text">
        {said}
        {offer && problem.code === "too-long" ? (
          <button type="button" className="chat-link" onClick={context.restart}>
            New chat
          </button>
        ) : offer ? (
          <button type="button" className="chat-link" onClick={context.retry}>
            {waiting > 0 ? `Retry with ${plural(waiting, "comment")}` : "Retry"}
          </button>
        ) : null}
      </span>
    </div>
  );
}

/** How many comments wait in the model's queue; none without a model. */
export function useQueuedCount(session: AssetSession | null): number {
  const state: Readable<{ review: ReviewFile | null }> = session?.state ?? NO_MODEL;
  return useSelect(state, (view) => (view.review ? queuedComments(view.review).length : 0));
}

const NO_MODEL = new Store<{ review: ReviewFile | null }>({ review: null });

/** The line that marks where the chat moved on to a model: its file name between two hairlines. */
export function ModelLine({ name }: { name: string }) {
  return (
    <div className="cm-model">
      <Icon name="cube" className="cm-ic" />
      <span className="cm-model-name" title={name}>
        {name}
      </span>
    </div>
  );
}

/**
 * The comments a message carried, as chips from the open model it was about: the one with its key, else the chat's
 * model when the message comes after its latest line, or the model on screen for a message that names none. A model
 * that no tab shows gives their count, which opens it when the chat knows where it is.
 */
function SentComments({
  store,
  chat,
  shown,
  asset,
  chatModel,
  ids,
  round,
}: {
  store: WorkspaceStore;
  chat: ChatSession;
  shown: AssetSession | null;
  asset: string | undefined;
  chatModel: ChatModel | null;
  ids: readonly string[];
  round: number | undefined;
}) {
  const openId = useSelect(store.models, () => {
    if (asset === undefined) return null;
    const open = store.openModel(asset) ?? (chatModel ? store.openModel(chatModel.asset) : null);
    return open?.assetId ?? null;
  });
  const session = asset === undefined ? shown : openId === null ? null : store.session(openId);
  if (session) {
    return (
      <OpenComments
        session={session}
        ids={ids}
        round={round}
        onShow={session === shown ? undefined : () => store.activate(session.assetId)}
      />
    );
  }
  return asset === undefined ? (
    <span className="cm-meta">{plural(ids.length, "comment")}</span>
  ) : (
    <ClosedComments store={store} chat={chat} asset={asset} chatModel={chatModel} count={ids.length} />
  );
}

/** The comments a message carried on a model a tab shows; their count once the review holds none of them. */
function OpenComments({
  session,
  ids,
  round,
  onShow,
}: {
  session: AssetSession;
  ids: readonly string[];
  round: number | undefined;
  onShow: (() => void) | undefined;
}) {
  const review = useSelect(session.state, (state) => state.review);
  const comments = useMemo(() => {
    const byId = new Map((review?.comments ?? []).map((comment) => [comment.id, comment]));
    return ids.flatMap((id) => {
      const comment = byId.get(id);
      return comment ? [comment] : [];
    });
  }, [review, ids]);
  if (review === null) return null;
  if (comments.length === 0) return <span className="cm-meta">{plural(ids.length, "comment")}</span>;
  return (
    <ul className="cm-chips" aria-label="Comments">
      {comments.map((comment, index) => (
        <li key={comment.id}>
          <CommentChip
            session={session}
            comment={comment}
            number={index + 1}
            text={round === undefined ? currentMessage(comment) : messageForRound(comment, round)}
            onShow={onShow}
          />
        </li>
      ))}
    </ul>
  );
}

/**
 * How many comments a message carried on a model no tab shows, which opens it where the chat last saw it: by its key,
 * or as the chat's model for a message after the chat's latest line.
 */
function ClosedComments({
  store,
  chat,
  asset,
  chatModel,
  count,
}: {
  store: WorkspaceStore;
  chat: ChatSession;
  asset: string;
  chatModel: ChatModel | null;
  count: number;
}) {
  const listed = useSelect(
    store.chats.state,
    () => store.chats.summary(chat.chatId)?.models.find((model) => model.asset === asset)?.path ?? null,
  );
  const latest = useSelect(chat.state, (view) => (view.chat?.model?.asset === asset ? view.chat.model.path : null));
  const path = listed ?? latest ?? chatModel?.path ?? null;
  const label = plural(count, "comment");
  if (path === null) return <span className="cm-meta">{label}</span>;
  return (
    <button
      type="button"
      className="cm-meta cm-comments-open"
      title={`Open ${fileNameOf(path)}`}
      onClick={() => void store.openPath(path)}
    >
      {label}
    </button>
  );
}

/** A comment as a chip: its picture, its number and what it says. A click shows it on its model, after `onShow`. */
export function CommentChip({
  session,
  comment,
  number,
  text = currentMessage(comment),
  className = "cm-chip",
  onShow,
}: {
  session: AssetSession;
  comment: Comment;
  number: number;
  text?: string;
  className?: string;
  onShow?: (() => void) | undefined;
}) {
  const thumbnail = useSelect(session.thumbnails, (state) => state.urls[comment.id] ?? null);
  useEffect(() => {
    void session.loadThumbnail(comment);
  }, [session, comment]);
  return (
    <button
      type="button"
      className={className}
      aria-label={`Comment ${number}: ${text}`}
      onClick={() => {
        onShow?.();
        session.selectComment(comment.id);
      }}
    >
      {thumbnail ? (
        <img className="cm-chip-thumb" src={thumbnail} alt="" />
      ) : (
        <span className="cm-chip-thumb is-blank">
          <Icon name={comment.target ? "pin" : "clock"} />
        </span>
      )}
      <span className="cm-chip-n">{number}</span>
      <span className="cm-chip-label">{text}</span>
    </button>
  );
}

/** How long the agent has worked on the running turn, counting each second. */
export function useElapsed(startedAt: number | null): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt === null) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt]);
  const seconds = startedAt === null ? 0 : Math.max(0, Math.floor((now - startedAt) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** The agent's reply. Streamed text renders in the background, so the 3D view keeps its frames. */
function AgentText({ text }: { text: string }) {
  const shown = useDeferredValue(text);
  const rendered = useMemo(() => <Markdown text={shown} />, [shown]);
  return <div className="cm-agent">{rendered}</div>;
}

const STEP_ICONS: Record<Extract<ChatItem, { kind: "step" }>["tool"], IconName> = {
  command: "terminal",
  edit: "pencil",
  search: "search",
  tool: "link",
  image: "image",
  think: "info",
  other: "info",
};

const REQUEST_LABELS: Record<Extract<ChatItem, { kind: "request" }>["request"], string> = {
  command: "Run this command?",
  edit: "Allow these changes?",
  tool: "Allow this tool?",
  question: "Question",
};

function Request({
  item,
  chat,
  store,
}: {
  item: Extract<ChatItem, { kind: "request" }>;
  chat: ChatSession;
  store: WorkspaceStore;
}) {
  const { chatId } = chat;
  const answers = useSelect(store.answers, () => store.answersOf(chatId, item.id));
  const pending = item.state === "pending";
  useEffect(() => {
    if (!pending) store.forgetAnswers(chatId, item.id);
  }, [pending, store, chatId, item.id]);
  const typed = item.questions.some((question) => question.other || question.options.length === 0);
  const complete = item.questions.every((question) => (answers[question.id] ?? "").trim() !== "");
  const send = (sent: Readonly<Record<string, string>>) => {
    void chat.answer(item.id, { type: "answers", answers: { ...sent } }).then((taken) => {
      if (taken) store.forgetAnswers(chatId, item.id);
    });
  };
  const choose = (id: string, value: string) => {
    const next = { ...answers, [id]: value };
    store.setAnswer(chatId, item.id, id, value);
    if (!typed && item.questions.every((question) => next[question.id] !== undefined)) send(next);
  };
  return (
    <div className={`cm-request${pending ? " is-pending" : ""}`}>
      <span className="cm-request-label">{REQUEST_LABELS[item.request]}</span>
      <p className="cm-request-title">{visible(item.title)}</p>
      {item.detail ? (
        <p className={item.request === "command" ? "cm-request-detail is-code" : "cm-request-detail"}>
          {visible(item.detail)}
        </p>
      ) : null}
      {item.request === "question" ? (
        <form
          className="cm-questions"
          onSubmit={(event) => {
            event.preventDefault();
            if (pending && complete) send(answers);
          }}
        >
          {item.questions.map((question) => (
            <fieldset key={question.id} className="cm-question" disabled={!pending}>
              <legend>{visible(question.question)}</legend>
              {question.options.map((option) => (
                <button
                  key={option}
                  type="button"
                  className={answers[question.id] === option ? "cm-option is-chosen" : "cm-option"}
                  aria-pressed={answers[question.id] === option}
                  onClick={() => choose(question.id, option)}
                >
                  {visible(option)}
                </button>
              ))}
              {question.other || question.options.length === 0 ? (
                <input
                  className="cm-answer"
                  type={question.secret ? "password" : "text"}
                  autoComplete="off"
                  maxLength={10_000}
                  aria-label={question.options.length > 0 ? "Other answer" : "Answer"}
                  placeholder={question.options.length > 0 ? "Other" : "Answer"}
                  value={question.options.includes(answers[question.id] ?? "") ? "" : (answers[question.id] ?? "")}
                  onChange={(event) =>
                    store.setAnswer(chatId, item.id, question.id, event.target.value, question.secret)
                  }
                />
              ) : null}
            </fieldset>
          ))}
          {pending && typed ? (
            <div className="cm-request-actions">
              <button type="submit" className="cm-allow" disabled={!complete}>
                Answer
              </button>
            </div>
          ) : null}
        </form>
      ) : null}
      {pending && item.request !== "question" ? (
        <div className="cm-request-actions">
          <button
            type="button"
            className="cm-allow"
            onClick={() => void chat.answer(item.id, { type: "decision", decision: "accept" })}
          >
            Allow
          </button>
          {item.always ? (
            <button
              type="button"
              className="cm-secondary"
              onClick={() => void chat.answer(item.id, { type: "decision", decision: "accept-always" })}
            >
              Allow for this chat
            </button>
          ) : null}
          <button
            type="button"
            className="cm-secondary"
            onClick={() => void chat.answer(item.id, { type: "decision", decision: "decline" })}
          >
            Decline
          </button>
        </div>
      ) : null}
      {pending ? null : <span className="cm-request-state">{REQUEST_STATES[item.state]}</span>}
    </div>
  );
}

/**
 * Text an agent asks about, with characters that hide or reorder what shows written out, so a command reads as what
 * runs.
 */
function visible(text: string): string {
  let shown = "";
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    shown += hides(code) ? `\\u{${code.toString(16)}}` : character;
  }
  return shown;
}

/** Control, zero-width and direction characters, which a line of text can carry unseen. */
function hides(code: number): boolean {
  return (
    (code < 0x20 && code !== 0x09 && code !== 0x0a) ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x061c ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2069) ||
    code === 0xfeff
  );
}

const REQUEST_STATES: Record<Extract<ChatItem, { kind: "request" }>["state"], string> = {
  pending: "",
  accepted: "Allowed",
  "accepted-always": "Allowed for this chat",
  declined: "Declined",
  answered: "Answered",
  expired: "No longer needed",
};
