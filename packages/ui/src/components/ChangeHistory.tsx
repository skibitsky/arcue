import type { AgentProviderId, ChangeEntry } from "@arcue/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatWhen, plural } from "../format";
import type { AssetSession } from "../store/asset-session";
import { changeTitle } from "../store/compare";
import type { ChangeHistoryEntry, HistoryItem, HistoryRound } from "../store/history";
import { changeHistory, roundSummaryText } from "../store/history";
import { useSelect } from "../store/observable";
import { HistoryRow } from "./CommentsPanel";
import { Icon } from "./Icon";

const NO_VERSIONS: readonly string[] = [];

/**
 * The model's changes, newest first, each named after the message that asked for it, with the comments it carried and a
 * button that compares the version on screen with the one it made. Older changes load as the list scrolls to them.
 */
export function ChangeHistory({
  session,
  now,
  agentName,
}: {
  session: AssetSession;
  now: () => Date;
  /** The agent's name for people, such as "ChatGPT". */
  agentName: (provider: AgentProviderId) => string;
}) {
  const { entries, earlier, loaded, loading, failed } = useSelect(session.changes.state, (state) => state);
  const review = useSelect(session.state, (state) => state.review);
  const shown = useSelect(session.state, (state) => state.version);
  useEffect(() => {
    void session.changes.load();
  }, [session]);
  const rows = useMemo(
    () => changeHistory(entries, review, loaded && earlier === null),
    [entries, review, loaded, earlier],
  );
  const current = useMemo(() => entries.find((entry) => entry.to === shown)?.id ?? null, [entries, shown]);
  const [open, setOpen] = useOpenRows(rows);

  if (!loaded) {
    if (failed !== null) {
      return (
        <ol className="changes" aria-label="Changes">
          <MoreRow session={session} failed={failed} first />
        </ol>
      );
    }
    return <HistorySkeleton />;
  }
  if (rows.length === 0) return <p className="history-none">Changes to the model show here.</p>;
  return (
    <ol className="changes" aria-label="Changes">
      {rows.map((row) =>
        row.kind === "change" ? (
          <ChangeRow
            key={row.change.id}
            session={session}
            change={row.change}
            items={row.items}
            current={row.change.id === current}
            open={open.has(row.change.id)}
            onToggle={(isOpen) => setOpen(row.change.id, isOpen)}
            now={now}
            agentName={agentName}
          />
        ) : (
          <RoundRow
            key={`round-${row.round.number}`}
            session={session}
            round={row.round}
            open={open.has(`round-${row.round.number}`)}
            onToggle={(isOpen) => setOpen(`round-${row.round.number}`, isOpen)}
            now={now}
          />
        ),
      )}
      {earlier !== null ? <MoreRow session={session} failed={loading ? null : failed} /> : null}
    </ol>
  );
}

/** A change's name, cut short enough to say in a button's name. */
function shortTitle(title: string): string {
  return title.length > 40 ? `${title.slice(0, 39).trimEnd()}…` : title;
}

function rowKey(row: ChangeHistoryEntry): string {
  return row.kind === "change" ? row.change.id : `round-${row.round.number}`;
}

/** Which rows show their comments: the newest row with comments opens on its own, the rest as people open them. */
function useOpenRows(
  rows: readonly ChangeHistoryEntry[],
): [ReadonlySet<string>, (key: string, isOpen: boolean) => void] {
  const newest = useMemo(() => {
    const row = rows.find(
      (candidate) => (candidate.kind === "change" ? candidate.items : candidate.round.items).length > 0,
    );
    return row ? rowKey(row) : null;
  }, [rows]);
  const [open, setOpenRows] = useState<ReadonlySet<string>>(() => new Set(newest === null ? [] : [newest]));
  const seenNewest = useRef(newest);
  useEffect(() => {
    if (newest !== null && newest !== seenNewest.current) {
      seenNewest.current = newest;
      setOpenRows((previous) => new Set([...previous, newest]));
    }
  }, [newest]);
  const setOpen = (key: string, isOpen: boolean) =>
    setOpenRows((previous) => {
      if (previous.has(key) === isOpen) return previous;
      const next = new Set(previous);
      if (isOpen) next.add(key);
      else next.delete(key);
      return next;
    });
  return [open, setOpen];
}

function ChangeRow({
  session,
  change,
  items,
  current,
  open,
  onToggle,
  now,
  agentName,
}: {
  session: AssetSession;
  change: ChangeEntry;
  items: readonly HistoryItem[];
  current: boolean;
  open: boolean;
  onToggle: (open: boolean) => void;
  now: () => Date;
  agentName: (provider: AgentProviderId) => string;
}) {
  const shown = useSelect(session.state, (state) => state.version);
  const compared = useSelect(
    session.state,
    (state) => state.compare?.version === change.to || state.comparing === change.to,
  );
  const held = useSelect(session.state, (state) => state.summary.earlierVersions ?? NO_VERSIONS);
  const ready = useSelect(session.state, (state) => state.viewportReady);
  const title = changeTitle(change.cause);
  const kept = change.shows.to || held.includes(change.to);
  const who = change.cause.kind === "chat" ? agentName(change.cause.provider) : null;
  const classes = ["ch", current ? "is-current" : "", compared ? "is-compared" : ""].filter(Boolean).join(" ");
  return (
    <li className={classes}>
      <span className="ch-dot" aria-hidden="true" />
      <div className="ch-body">
        <div className="ch-head">
          <span className="ch-title" title={title}>
            {title}
          </span>
          {current ? (
            <span className="ch-now">Now</span>
          ) : change.to === shown ? null : kept || compared ? (
            <button
              type="button"
              className="ch-compare"
              aria-pressed={compared}
              aria-label={`Compare with ${shortTitle(title)}`}
              disabled={!ready}
              onClick={() => session.chooseCompare(compared ? null : change.to)}
            >
              {compared ? "Comparing" : "Compare"}
            </button>
          ) : (
            <span className="ch-gone">Not kept</span>
          )}
        </div>
        <div className="ch-meta">
          {who ? `${who} · ` : ""}
          {formatWhen(change.at, now())}
        </div>
        {items.length > 0 ? (
          <CommentList
            session={session}
            label={plural(items.length, "comment")}
            items={items}
            open={open}
            onToggle={onToggle}
          />
        ) : null}
      </div>
    </li>
  );
}

/** Comments that were sent and that no change came of. */
function RoundRow({
  session,
  round,
  open,
  onToggle,
  now,
}: {
  session: AssetSession;
  round: HistoryRound;
  open: boolean;
  onToggle: (open: boolean) => void;
  now: () => Date;
}) {
  const title = `Sent ${plural(round.items.length, "comment")}`;
  return (
    <li className="ch is-sent">
      <span className="ch-dot" aria-hidden="true" />
      <div className="ch-body">
        <div className="ch-head">
          <span className="ch-title">{title}</span>
        </div>
        <div className="ch-meta">{formatWhen(round.createdAt, now())}</div>
        <CommentList
          session={session}
          label={roundSummaryText(round.counts)}
          items={round.items}
          open={open}
          onToggle={onToggle}
          round={round.number}
        />
      </div>
    </li>
  );
}

function CommentList({
  session,
  label,
  items,
  open,
  onToggle,
  round,
}: {
  session: AssetSession;
  label: string;
  items: readonly HistoryItem[];
  open: boolean;
  onToggle: (open: boolean) => void;
  round?: number;
}) {
  return (
    <details
      className="round ch-comments"
      open={open}
      onToggle={(event) => {
        if (event.currentTarget.open !== open) onToggle(event.currentTarget.open);
      }}
    >
      <summary>
        <Icon name="chevronRight" className="round-chevron" />
        <span>{label}</span>
      </summary>
      <ul className="hlist">
        {items.map((item) => (
          <HistoryRow key={item.comment.id} session={session} item={item} round={round} />
        ))}
      </ul>
    </details>
  );
}

/** Stands for the older changes below: reads them once it scrolls into view, or offers to try again. */
function MoreRow({
  session,
  failed,
  first = false,
}: {
  session: AssetSession;
  failed: string | null;
  first?: boolean;
}) {
  const ref = useRef<HTMLLIElement>(null);
  const cursor = useSelect(session.changes.state, (state) => state.earlier);
  useEffect(() => {
    const row = ref.current;
    if (!row || failed !== null || cursor === null || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (seen) => {
        if (seen.some((entry) => entry.isIntersecting)) void session.changes.more();
      },
      { root: row.closest(".chat-history"), rootMargin: "0px 0px 320px 0px" },
    );
    observer.observe(row);
    return () => observer.disconnect();
  }, [session, failed, cursor]);
  return (
    <li ref={ref} className="ch-more">
      {failed !== null ? (
        <span className="ch-failed">
          {first ? "Couldn’t load the changes." : "Couldn’t load older changes."}{" "}
          <button type="button" className="ch-retry" onClick={() => void session.changes.retry()}>
            Try again
          </button>
        </span>
      ) : (
        <HistorySkeleton earlier />
      )}
    </li>
  );
}

function HistorySkeleton({ earlier = false }: { earlier?: boolean }) {
  return (
    <div
      className={earlier ? "ch-skeleton is-earlier" : "ch-skeleton"}
      role="status"
      aria-label={earlier ? "Loading older changes" : "Loading changes"}
    >
      <span className="chat-skel is-short" />
      <span className="chat-skel" />
      {earlier ? null : (
        <>
          <span className="chat-skel is-short" />
          <span className="chat-skel" />
        </>
      )}
    </div>
  );
}
