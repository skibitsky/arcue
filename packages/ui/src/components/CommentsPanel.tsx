import type { Comment } from "@arcue/protocol";
import type { KeyboardEvent } from "react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { clipDisplayName, formatWhen, modShortcut, targetLabel, timeLabel } from "../format";
import { isSubmitKey } from "../shortcuts";
import type { AssetSession } from "../store/asset-session";
import type { HistoryItem } from "../store/history";
import { currentMessage, historyRounds, pendingFollowUp, queuedComments, roundSummaryText } from "../store/history";
import { useSelect } from "../store/observable";
import { viewChip } from "../store/outline";
import { Chip, fitHeight, IconButton, Tip } from "./controls";
import { Icon } from "./Icon";

export function CommentsPanel({ session, now }: { session: AssetSession; now: () => Date }) {
  const review = useSelect(session.state, (state) => state.review);
  const queue = useMemo(() => (review ? queuedComments(review) : []), [review]);
  const rounds = useMemo(() => (review ? historyRounds(review) : []), [review]);
  const [listed, setListed] = useState(false);
  useEffect(() => {
    if (review) setListed(true);
  }, [review]);
  return (
    <aside className="panel" aria-label="Comments">
      <div className="panel-head">
        <span className="panel-title">Comments</span>
      </div>
      <div className="panel-body">
        {queue.length > 0 ? (
          <ol className="queue" aria-label="Drafts">
            {queue.map((comment, index) => (
              <QueueItem key={comment.id} session={session} comment={comment} number={index + 1} arrives={listed} />
            ))}
          </ol>
        ) : null}
        {rounds.length > 0 ? (
          <>
            <div className="sec-label">History</div>
            <HistoryList session={session} rounds={rounds} now={now} />
          </>
        ) : null}
      </div>
      <div className="panel-foot">
        <NoteField session={session} />
        <CopyPromptButton session={session} count={queue.length} />
      </div>
    </aside>
  );
}

/** The rounds sent so far, newest first, for marking comments resolved or following up on them. */
export function RoundHistory({ session, now }: { session: AssetSession; now: () => Date }) {
  const review = useSelect(session.state, (state) => state.review);
  const rounds = useMemo(() => (review ? historyRounds(review) : []), [review]);
  if (rounds.length === 0) return <p className="history-none">Comments you send show here.</p>;
  return <HistoryList session={session} rounds={rounds} now={now} />;
}

function CommentChips({ session, comment }: { session: AssetSession; comment: Comment }) {
  const scene = useSelect(session.state, (state) => state.scene);
  const time = timeLabel(comment.time, (clip) => clipDisplayName(scene, clip)) ?? "Rest pose";
  const followUp = pendingFollowUp(comment);
  return (
    <span className="qi-chips">
      <Chip small label={time} />
      {comment.target ? (
        <Chip small label={targetLabel(comment.target, comment.context.bones[0]?.name ?? null)} />
      ) : null}
      {followUp ? <Chip small label={`Follow-up · round ${followUp.afterRound}`} /> : null}
      <ViewChip session={session} comment={comment} />
      <AnchorStateChip comment={comment} />
    </span>
  );
}

/** The parts the comment was made with, when they differ from the default view. */
function ViewChip({ session, comment }: { session: AssetSession; comment: Comment }) {
  const scene = useSelect(session.state, (state) => state.scene);
  const chip = useMemo(() => viewChip(scene, comment.parts), [scene, comment.parts]);
  return chip ? <Chip small icon="layers" label={chip.label} tip={chip.tip || undefined} /> : null;
}

function AnchorStateChip({ comment }: { comment: Comment }) {
  if (comment.anchorState === "exact") return null;
  return <Chip small tone="alert" label={comment.anchorState === "moved" ? "Moved" : "Detached"} />;
}

function QueueItem({
  session,
  comment,
  number,
  arrives,
}: {
  session: AssetSession;
  comment: Comment;
  number: number;
  /** Whether it joined a queue already on screen, so it opens its room instead of being there from the start. */
  arrives: boolean;
}) {
  const [entering, setEntering] = useState(arrives);
  const selected = useSelect(session.state, (state) => state.selection === comment.id);
  const added = useSelect(session.state, (state) => state.added === comment.id);
  const thumbnail = useSelect(session.thumbnails, (state) => state.urls[comment.id] ?? null);
  const itemRef = useRef<HTMLLIElement>(null);
  useEffect(() => {
    void session.loadThumbnail(comment);
  }, [session, comment]);
  useEffect(() => {
    if (selected) itemRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  const classes = ["qi", selected ? "is-selected" : "", added ? "is-added" : "", entering ? "is-entering" : ""]
    .filter(Boolean)
    .join(" ");
  const text = currentMessage(comment);
  return (
    <li
      className={classes}
      ref={itemRef}
      onAnimationEnd={(event) => {
        if (event.target === event.currentTarget && event.animationName === "qi-in") setEntering(false);
      }}
    >
      <button
        type="button"
        className="qi-main"
        aria-label={`Comment ${number}: ${text}`}
        aria-current={selected ? "true" : undefined}
        onClick={() => session.selectComment(comment.id)}
      >
        <span className="qi-n">{number}</span>
        {thumbnail ? (
          <img className="qi-thumb" src={thumbnail} alt="" />
        ) : (
          <span className={comment.warning ? "qi-thumb is-blank is-alert" : "qi-thumb is-blank"}>
            <Icon name={comment.warning ? "alert" : comment.target ? "pin" : "clock"} />
          </span>
        )}
        <span className="qi-body">
          <span className="qi-text">{text}</span>
          <CommentChips session={session} comment={comment} />
        </span>
      </button>
      <IconButton
        small
        icon="trash"
        className="qi-del"
        label={`Delete comment ${number}`}
        shortcut={modShortcut("⌫")}
        onClick={() => void session.deleteDraft(comment.id)}
      />
    </li>
  );
}

const statusIcons = { sent: "sent", resolved: "check", reopened: "reopen" } as const;
const statusNames = { sent: "Sent", resolved: "Resolved", reopened: "Reopened" } as const;
const statusNotes = { sent: "", resolved: "", reopened: "Reopened" } as const;

function HistoryList({
  session,
  rounds,
  now,
}: {
  session: AssetSession;
  rounds: ReturnType<typeof historyRounds>;
  now: () => Date;
}) {
  const newest = rounds[0]?.number ?? null;
  const [open, setOpen] = useState<ReadonlySet<number>>(() => new Set(newest === null ? [] : [newest]));
  const seenNewest = useRef(newest);
  useEffect(() => {
    if (newest !== null && newest !== seenNewest.current) {
      seenNewest.current = newest;
      setOpen((previous) => new Set([...previous, newest]));
    }
  }, [newest]);
  return (
    <div className="history">
      {rounds.map((round) => (
        <details
          key={round.number}
          className="round"
          open={open.has(round.number)}
          onToggle={(event) => {
            const isOpen = event.currentTarget.open;
            setOpen((previous) => {
              if (previous.has(round.number) === isOpen) return previous;
              const next = new Set(previous);
              if (isOpen) next.add(round.number);
              else next.delete(round.number);
              return next;
            });
          }}
        >
          <summary>
            <Icon name="chevronRight" className="round-chevron" />
            <span className="round-name">Round {round.number}</span>
            <span className="round-when">{formatWhen(round.createdAt, now())}</span>
            <span className="round-stat">{roundSummaryText(round.counts)}</span>
          </summary>
          <ul className="hlist">
            {round.items.map((item) => (
              <HistoryRow key={item.comment.id} session={session} item={item} round={round.number} />
            ))}
          </ul>
        </details>
      ))}
    </div>
  );
}

function HistoryRow({ session, item, round }: { session: AssetSession; item: HistoryItem; round: number }) {
  const selected = useSelect(session.state, (state) => state.selection === item.comment.id);
  const reopenRef = useRef<HTMLButtonElement>(null);
  const note = statusNotes[item.status];
  return (
    <li className={`hi is-${item.status}${selected ? " is-selected" : ""}`}>
      <span className="hi-ic" role="img" aria-label={statusNames[item.status]}>
        <Icon name={statusIcons[item.status]} />
      </span>
      <button
        type="button"
        className="hi-text"
        aria-label={`Round ${round}: ${item.text}`}
        aria-current={selected ? "true" : undefined}
        onClick={() => session.selectComment(item.comment.id)}
      >
        {item.text}
        {note || item.comment.anchorState !== "exact" ? (
          <span className="hi-note">
            {note}
            {item.comment.anchorState !== "exact" ? (
              <span className="hi-alert">
                {note ? " · " : ""}
                {item.comment.anchorState === "moved" ? "Moved" : "Detached"}
              </span>
            ) : null}
          </span>
        ) : null}
      </button>
      <span className="hi-actions">
        {item.actions.map((action) =>
          action === "resolve" ? (
            <IconButton
              key={action}
              small
              icon="check"
              label="Mark resolved"
              onClick={(event) => {
                if (event.detail === 0) reopenRef.current?.focus();
                void session.resolve(item.comment.id);
              }}
            />
          ) : (
            <IconButton
              key={action}
              ref={reopenRef}
              small
              icon="reopen"
              label="Reopen with a follow-up"
              onClick={() => session.reopen(item.comment.id)}
            />
          ),
        )}
      </span>
    </li>
  );
}

function NoteField({ session }: { session: AssetSession }) {
  const text = useSelect(session.state, (state) => state.note);
  const [busy, setBusy] = useState(false);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const field = fieldRef.current;
    if (field?.value === text) fitHeight(field, 110);
  }, [text]);
  const scene = useSelect(session.state, (state) => state.scene);
  useSelect(session.state, (state) => state.clip);
  useSelect(session.state, (state) => state.range);
  useSelect(session.time, () => session.currentFrame());
  const label = timeLabel(session.currentTime(), (clip) => clipDisplayName(scene, clip));
  const placeholder = label ? `Comment on ${label}` : "Comment on the model";

  const submit = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    const added = await session.addTextComment(text);
    setBusy(false);
    if (added && session.state.get().note === text) session.setNoteText("");
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isSubmitKey(event.nativeEvent)) {
      event.preventDefault();
      void submit();
    } else if (event.key === "Escape") {
      event.currentTarget.blur();
    }
  };
  return (
    <form
      className="note"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <textarea
        ref={fieldRef}
        rows={1}
        value={text}
        readOnly={busy}
        placeholder={placeholder}
        aria-label="Comment without a pin"
        onChange={(event) => session.setNoteText(event.target.value)}
        onKeyDown={onKeyDown}
      />
      <Tip label="Add to queue" shortcut="↵">
        <button type="submit" className="cbox-send" aria-label="Add to queue" disabled={!text.trim() || busy}>
          <Icon name="send" />
        </button>
      </Tip>
    </form>
  );
}

function CopyPromptButton({ session, count }: { session: AssetSession; count: number }) {
  const label = session.sendLabel ?? "Copy prompt";
  return (
    <Tip label={label} shortcut={modShortcut("↵")}>
      <button type="button" className="primary" disabled={count === 0} onClick={() => void session.copyPrompt()}>
        <Icon name={session.sendLabel ? "sent" : "copy"} />
        <span>{label}</span>
        {count > 0 ? <span className="badge">{count}</span> : null}
      </button>
    </Tip>
  );
}
