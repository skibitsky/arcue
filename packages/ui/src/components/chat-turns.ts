import type { ChatItem } from "@arcue/protocol";

type TurnItem = Extract<ChatItem, { kind: "turn" }>;

/** A run of the agent's steps between the messages around it, folded under one line. */
export interface ChatFold {
  kind: "fold";
  /** The id of its first step, so a fold the person opened stays open while it grows. */
  id: string;
  items: ChatItem[];
  /** How many of them are steps, how many of those failed, and how many never finished in a turn that completed. */
  steps: number;
  failed: number;
  stopped: number;
}

export type ChatEntry = { kind: "item"; item: ChatItem } | ChatFold;

/**
 * The conversation as the chat shows it, in the order it happened: the agent's words, the person's messages, Arcue's
 * notices and what waits for the person show where they came, and each run of steps between them folds under one
 * line. A turn that had steps ends with its own line, which says how long the agent worked. The agent's messages that
 * have no words yet, or never got any, show nothing.
 */
export function foldTurns(items: readonly ChatItem[]): ChatEntry[] {
  const entries: ChatEntry[] = [];
  let run: ChatItem[] = [];
  let folds: ChatFold[] = [];
  const close = () => {
    const steps = run.filter((item) => item.kind === "step");
    const [first] = steps;
    if (first === undefined) {
      for (const item of run) entries.push({ kind: "item", item });
    } else {
      const fold: ChatFold = {
        kind: "fold",
        id: `fold:${first.id}`,
        items: run,
        steps: steps.length,
        failed: steps.filter((step) => step.state === "failed").length,
        stopped: steps.filter((step) => step.state === "stopped").length,
      };
      folds.push(fold);
      entries.push(fold);
    }
    run = [];
  };
  const end = (turn: TurnItem | null) => {
    close();
    if (turn?.outcome !== "completed") for (const fold of folds) fold.stopped = 0;
    if (turn && turn.durationMs !== null && folds.length > 0) entries.push({ kind: "item", item: turn });
    folds = [];
  };
  for (const item of items) {
    if (item.kind === "agent" && item.text.trim() === "") continue;
    if (item.kind === "user" && item.delivery === "turn") end(null);
    if (item.kind === "turn") {
      end(item);
    } else if (stays(item)) {
      close();
      entries.push({ kind: "item", item });
    } else {
      run.push(item);
    }
  }
  end(null);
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

/** Whether two folds show the same: the same items, so a fold that did not change need not render again. */
export function sameFold(a: ChatFold, b: ChatFold): boolean {
  return (
    a.id === b.id &&
    a.stopped === b.stopped &&
    a.items.length === b.items.length &&
    a.items.every((item, index) => item === b.items[index])
  );
}

/**
 * Whether an item shows outside the folds: what the agent and the person said, what waits for them, notices, and where
 * the chat moved on to another model.
 */
function stays(item: ChatItem): boolean {
  switch (item.kind) {
    case "user":
    case "agent":
    case "notice":
    case "model":
      return true;
    case "request":
      return item.state === "pending";
    default:
      return false;
  }
}

/** "6 steps · 1 failed", and the steps that never finished in a turn that completed, such as a tool it gave up on. */
export function foldLabel(fold: ChatFold): string {
  return [
    fold.steps === 1 ? "1 step" : `${fold.steps} steps`,
    fold.failed > 0 ? `${fold.failed} failed` : null,
    fold.stopped > 0 ? `${fold.stopped} didn't finish` : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");
}

/** "48s", "1m 48s", "1h 2m". */
export function duration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
