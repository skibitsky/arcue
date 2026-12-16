import type { ChangeEntry, Comment, FollowUp, ReviewFile } from "@arcue/protocol";

export type HistoryStatus = "sent" | "resolved" | "reopened";

export type HistoryAction = "resolve" | "reopen";

export interface HistoryItem {
  comment: Comment;
  status: HistoryStatus;
  /** The message sent in this round: the comment's text, or the follow-up it was reopened with. */
  text: string;
  actions: readonly HistoryAction[];
}

const actionsByStatus: Record<HistoryStatus, readonly HistoryAction[]> = {
  sent: ["resolve", "reopen"],
  resolved: ["reopen"],
  reopened: [],
};

export interface HistoryRound {
  number: number;
  createdAt: string;
  items: HistoryItem[];
  counts: Record<HistoryStatus, number>;
}

/** The follow-up a reopened draft waits to send, or null for a draft that was never sent. */
export function pendingFollowUp(comment: Comment): FollowUp | null {
  if (comment.reopenedFrom === null) return null;
  return comment.followUps[comment.followUps.length - 1] ?? null;
}

/** What the comment says now: its latest follow-up when reopened, otherwise its text. */
export function currentMessage(comment: Comment): string {
  const followUp = pendingFollowUp(comment);
  if (followUp) return followUp.text;
  return messageForRound(comment, comment.rounds[comment.rounds.length - 1] ?? 0);
}

export function messageForRound(comment: Comment, round: number): string {
  const index = comment.rounds.indexOf(round);
  if (index <= 0) return comment.text;
  return comment.followUps[index - 1]?.text ?? comment.text;
}

export function statusInRound(comment: Comment, round: number): HistoryStatus {
  const index = comment.rounds.indexOf(round);
  if (index < comment.rounds.length - 1 || comment.status === "draft") return "reopened";
  return comment.status === "resolved" ? "resolved" : "sent";
}

export function queuedComments(review: ReviewFile): Comment[] {
  const byId = new Map(review.comments.map((comment) => [comment.id, comment]));
  return review.queue.flatMap((id) => {
    const comment = byId.get(id);
    return comment ? [comment] : [];
  });
}

/** Rounds newest first, each with its comments in prompt order. */
export function historyRounds(review: ReviewFile): HistoryRound[] {
  const byId = new Map(review.comments.map((comment) => [comment.id, comment]));
  return [...review.rounds]
    .sort((a, b) => b.number - a.number)
    .map((round) => {
      const counts: Record<HistoryStatus, number> = { sent: 0, resolved: 0, reopened: 0 };
      const items = round.comments.flatMap((id): HistoryItem[] => {
        const comment = byId.get(id);
        if (!comment) return [];
        const status = statusInRound(comment, round.number);
        counts[status] += 1;
        return [{ comment, status, text: messageForRound(comment, round.number), actions: actionsByStatus[status] }];
      });
      return { number: round.number, createdAt: round.createdAt, items, counts };
    });
}

export function roundSummaryText(counts: Record<HistoryStatus, number>): string {
  return (["sent", "resolved", "reopened"] as const)
    .filter((status) => counts[status] > 0)
    .map((status) => `${counts[status]} ${status}`)
    .join(" · ");
}

export function lastRound(comment: Comment): number | null {
  return comment.rounds[comment.rounds.length - 1] ?? null;
}

export type ChangeHistoryEntry =
  | { kind: "change"; change: ChangeEntry; items: HistoryItem[] }
  | { kind: "round"; round: HistoryRound };

function carriedItem(comment: Comment, round: number | undefined): HistoryItem {
  if (round !== undefined) {
    const status = statusInRound(comment, round);
    return { comment, status, text: messageForRound(comment, round), actions: actionsByStatus[status] };
  }
  const status: HistoryStatus =
    comment.status === "resolved" ? "resolved" : comment.status === "draft" ? "reopened" : "sent";
  return { comment, status, text: comment.text, actions: actionsByStatus[status] };
}

/**
 * The model's history, newest first: each change read so far, with the comments its message carried, and between them
 * the rounds no change came of, once the changes read so far reach back to when they were sent.
 */
export function changeHistory(
  entries: readonly ChangeEntry[],
  review: ReviewFile | null,
  complete: boolean,
): ChangeHistoryEntry[] {
  const byId = new Map(review?.comments.map((comment) => [comment.id, comment]) ?? []);
  const carried = new Set<number>();
  const changes = entries.map((change): ChangeHistoryEntry => {
    if (change.cause.kind !== "chat") return { kind: "change", change, items: [] };
    const { comments, round } = change.cause;
    if (round !== undefined) carried.add(round);
    const items = comments.flatMap((id) => {
      const comment = byId.get(id);
      return comment ? [carriedItem(comment, round)] : [];
    });
    return { kind: "change", change, items };
  });
  const oldest = entries.at(-1)?.at;
  const since = oldest === undefined ? Number.POSITIVE_INFINITY : Date.parse(oldest);
  const rounds = review
    ? historyRounds(review).filter(
        (round) =>
          !carried.has(round.number) && round.items.length > 0 && (complete || Date.parse(round.createdAt) >= since),
      )
    : [];
  const merged: ChangeHistoryEntry[] = [];
  let at = 0;
  for (const change of changes) {
    const when = change.kind === "change" ? Date.parse(change.change.at) : 0;
    while (at < rounds.length && Date.parse(rounds[at]?.createdAt ?? "") > when) {
      const round = rounds[at++];
      if (round) merged.push({ kind: "round", round });
    }
    merged.push(change);
  }
  for (const round of rounds.slice(at)) merged.push({ kind: "round", round });
  return merged;
}
