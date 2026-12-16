import type { ChatItem } from "@arcue/protocol";
import type { Clock } from "./platform";

/** What the trace says about one chat event, as one line of JSON after `chat-trace `. */
export type TraceRecord =
  | {
      event: "sent";
      mode: "turn" | "steer";
      chars: number;
      comments: number;
      /** The screenshots it carried, once known: a message shows before its round is saved. */
      images?: number;
      /** The agent's id for the conversation, which finds its own record of it. */
      thread: string | null;
    }
  | { event: "started"; afterMs: number }
  | { event: "first-text"; afterMs: number }
  | {
      event: "step";
      state: "done" | "failed" | "stopped";
      ms: number;
      title: string;
      detail?: string;
    }
  | { event: "request"; request: string; state: string; waitedMs: number | null; title: string }
  | {
      event: "turn";
      outcome: string;
      ms: number;
      agentMs: number | null;
      steps: number;
      failed: number;
      stopped: number;
    }
  | { event: "notice"; tone: string; text: string }
  | { event: "retrying"; text: string | null };

/** The prefix of every line the trace writes, which a report looks for in the core's log. */
export const TRACE_PREFIX = "chat-trace ";

const DETAIL_CHARS = 400;

interface TurnTrace {
  sentAt: number;
  startedAt: number | null;
  firstText: boolean;
  steps: number;
  failed: number;
  stopped: number;
}

/**
 * Writes what happens in a chat to the log, with how long each part took: when a message went, when the agent
 * started and first said something, each step with its duration and outcome, each request and how long it waited,
 * and each turn's total. Lines are JSON, so a report can find hangs, failures and slow steps after a test.
 */
export class ChatTrace {
  readonly #clock: Clock;
  readonly #log: (line: string) => void;
  readonly #turns = new Map<string, TurnTrace>();
  readonly #started = new Map<string, number>();
  readonly #finished = new Set<string>();

  constructor(clock: Clock, log: (line: string) => void) {
    this.#clock = clock;
    this.#log = log;
  }

  sent(chat: string, asset: string, record: Extract<TraceRecord, { event: "sent" }>): void {
    if (record.mode === "turn") {
      this.#turns.set(chat, {
        sentAt: this.#clock.now(),
        startedAt: null,
        firstText: false,
        steps: 0,
        failed: 0,
        stopped: 0,
      });
    }
    this.#write(asset, record);
  }

  started(chat: string, asset: string): void {
    const turn = this.#turns.get(chat);
    if (!turn || turn.startedAt !== null) return;
    turn.startedAt = this.#clock.now();
    this.#write(asset, { event: "started", afterMs: turn.startedAt - turn.sentAt });
  }

  text(chat: string, asset: string): void {
    const turn = this.#turns.get(chat);
    if (!turn || turn.firstText) return;
    turn.firstText = true;
    this.#write(asset, { event: "first-text", afterMs: this.#clock.now() - turn.sentAt });
  }

  item(chat: string, asset: string, item: ChatItem): void {
    const key = `${chat}\n${item.id}`;
    const now = this.#clock.now();
    switch (item.kind) {
      case "agent":
        if (item.text !== "") this.text(chat, asset);
        return;
      case "step": {
        if (this.#finished.has(key)) return;
        if (item.state === "running") {
          if (!this.#started.has(key)) this.#started.set(key, now);
          return;
        }
        this.#finished.add(key);
        const since = this.#started.get(key) ?? now;
        this.#started.delete(key);
        const turn = this.#turns.get(chat);
        if (turn) {
          turn.steps++;
          if (item.state === "failed") turn.failed++;
          if (item.state === "stopped") turn.stopped++;
        }
        this.#write(asset, {
          event: "step",
          state: item.state,
          ms: now - since,
          title: item.title,
          ...(item.detail ? { detail: item.detail.slice(0, DETAIL_CHARS) } : {}),
        });
        return;
      }
      case "request": {
        if (item.state === "pending") {
          if (this.#started.has(key)) return;
          this.#started.set(key, now);
          this.#write(asset, {
            event: "request",
            request: item.request,
            state: "pending",
            waitedMs: null,
            title: item.title,
          });
          return;
        }
        const since = this.#started.get(key);
        this.#started.delete(key);
        this.#write(asset, {
          event: "request",
          request: item.request,
          state: item.state,
          waitedMs: since === undefined ? null : now - since,
          title: item.title,
        });
        return;
      }
      case "turn": {
        const turn = this.#turns.get(chat);
        this.#turns.delete(chat);
        this.#forgetFinished(chat);
        this.#write(asset, {
          event: "turn",
          outcome: item.outcome,
          ms: turn ? now - turn.sentAt : (item.durationMs ?? 0),
          agentMs: item.durationMs,
          steps: turn?.steps ?? 0,
          failed: turn?.failed ?? 0,
          stopped: turn?.stopped ?? 0,
        });
        return;
      }
      case "notice":
        this.notice(asset, item.tone, item.text);
        return;
      case "user":
        return;
    }
  }

  notice(asset: string, tone: string, text: string): void {
    this.#write(asset, { event: "notice", tone, text });
  }

  retrying(asset: string, text: string | null): void {
    this.#write(asset, { event: "retrying", text });
  }

  /** Forgets a chat whose model closed. */
  close(chat: string): void {
    this.#turns.delete(chat);
    for (const key of this.#started.keys()) if (key.startsWith(`${chat}\n`)) this.#started.delete(key);
    this.#forgetFinished(chat);
  }

  #forgetFinished(chat: string): void {
    for (const key of this.#finished) if (key.startsWith(`${chat}\n`)) this.#finished.delete(key);
  }

  #write(asset: string, record: TraceRecord): void {
    this.#log(`${TRACE_PREFIX}${JSON.stringify({ asset, ...record })}`);
  }
}
