import type { ChatItem } from "@arcue/protocol";

type TurnItem = Extract<ChatItem, { kind: "turn" }>;

/** The steps of a turn, folded under one line. */
export interface ChatFold {
  kind: "fold";
  /** The same while the turn runs and once it ended, so a fold the person opened stays open. */
  id: string;
  items: ChatItem[];
  /** How many of them are steps, how many of those failed, and how many never finished. */
  steps: number;
  failed: number;
  stopped: number;
  /** How the turn ended and how long it took; null while it runs or when the agent didn't say. */
  turn: TurnItem | null;
  running: boolean;
}

export type ChatEntry = { kind: "item"; item: ChatItem } | ChatFold;

/**
 * The conversation as the chat shows it: in each turn, the agent's steps and the replies before its latest fold under
 * one line, as in the Codex and Claude apps, while the turn runs and after it ended; the person's messages, Arcue's
 * notices and what waits for the person stay. A turn without steps shows as it is.
 */
export function foldTurns(items: readonly ChatItem[], running: boolean): ChatEntry[] {
  const turns: ChatItem[][] = [];
  for (const item of items) {
    const starts = item.kind === "user" && item.delivery === "turn";
    if (starts || turns.length === 0) turns.push([]);
    turns.at(-1)?.push(item);
  }
  const entries: ChatEntry[] = [];
  turns.forEach((turn, index) => {
    const marker = turn.findLast((item): item is TurnItem => item.kind === "turn") ?? null;
    const runs = running && index === turns.length - 1 && marker === null;
    const reply = turn.findLast((item) => item.kind === "agent");
    const folded = turn.filter((item) => item.kind !== "turn" && item !== reply && !stays(item));
    const steps = folded.filter((entry) => entry.kind === "step");
    const inFold = new Set(steps.length > 0 ? folded : []);
    let placed = false;
    for (const item of turn) {
      if (item.kind === "turn") continue;
      if (!inFold.has(item)) {
        entries.push({ kind: "item", item });
        continue;
      }
      if (placed) continue;
      placed = true;
      entries.push({
        kind: "fold",
        id: `fold:${turn[0]?.id ?? item.id}`,
        items: folded,
        steps: steps.length,
        failed: steps.filter((step) => step.kind === "step" && step.state === "failed").length,
        stopped: steps.filter((step) => step.kind === "step" && step.state === "stopped").length,
        turn: marker,
        running: runs,
      });
    }
  });
  return entries;
}

/**
 * The conversation without the model lines on the same model as the line before them, which say nothing new, as when a
 * failed message between them went or moved: the same items when it has none.
 */
export function withoutRepeatedLines(items: readonly ChatItem[]): readonly ChatItem[] {
  let on: string | null = null;
  let repeated = false;
  const shown = items.filter((item) => {
    if (item.kind !== "model") return true;
    const same = item.asset === on;
    on = item.asset;
    repeated ||= same;
    return !same;
  });
  return repeated ? shown : items;
}

/**
 * Whether an item shows outside the fold: the person's words, what waits for them, what Arcue tells them, and where the
 * chat moved on to another model.
 */
function stays(item: ChatItem): boolean {
  switch (item.kind) {
    case "user":
    case "notice":
    case "model":
      return true;
    case "request":
      return item.state === "pending";
    default:
      return false;
  }
}

/**
 * "Worked for 1m 48s · 6 steps · 1 failed", or "Stopped after 20s" for a turn the person stopped. Steps that never
 * finished in a turn that completed, such as a tool the agent gave up waiting on, are counted apart.
 */
export function foldLabel(fold: ChatFold): string {
  const time = fold.turn?.durationMs != null ? duration(fold.turn.durationMs) : null;
  const head =
    time === null ? null : fold.turn?.outcome === "interrupted" ? `Stopped after ${time}` : `Worked for ${time}`;
  const parts = [
    head,
    fold.steps > 0 || head === null ? (fold.steps === 1 ? "1 step" : `${fold.steps} steps`) : null,
    fold.failed > 0 ? `${fold.failed} failed` : null,
    fold.stopped > 0 && fold.turn?.outcome === "completed" ? `${fold.stopped} didn't finish` : null,
  ];
  return parts.filter((part) => part !== null).join(" · ");
}

/** "48s", "1m 48s", "1h 2m". */
export function duration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
