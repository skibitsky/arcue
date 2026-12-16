import type { ChatItem } from "@arcue/protocol";
import { Ulids } from "./comment-ids";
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
  | { event: "started"; thread: string; afterMs: number }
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
  id: string;
  sentAt: number;
  started: Map<string, number>;
  finished: Set<string>;
  startedAt: number | null;
  unconfirmed?: { asset: string; at: number };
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
  readonly #ids = new Ulids("trace_");
  readonly #turns = new Map<string, TurnTrace>();
  /** One newer start can be waiting when the preceding, timed-out turn is finally confirmed. */
  readonly #pending = new Map<string, TurnTrace>();

  constructor(clock: Clock, log: (line: string) => void) {
    this.#clock = clock;
    this.#log = log;
  }

  sent(chat: string, asset: string, record: Extract<TraceRecord, { event: "sent" }>): void {
    if (record.mode === "turn") {
      const turn: TurnTrace = {
        id: this.#ids.next(this.#clock.now()),
        sentAt: this.#clock.monotonicMs(),
        started: new Map(),
        finished: new Set(),
        startedAt: null,
        firstText: false,
        steps: 0,
        failed: 0,
        stopped: 0,
      };
      if (this.#turns.get(chat)?.unconfirmed) this.#pending.set(chat, turn);
      else this.#turns.set(chat, turn);
      this.#write(chat, asset, record, turn);
      return;
    }
    this.#write(chat, asset, record);
  }

  started(chat: string, asset: string, thread: string, late = false): void {
    if (!late) this.#promote(chat);
    const turn = this.#turns.get(chat);
    if (!turn || turn.startedAt !== null) return;
    delete turn.unconfirmed;
    turn.startedAt = this.#clock.monotonicMs();
    this.#write(chat, asset, { event: "started", thread, afterMs: turn.startedAt - turn.sentAt });
  }

  text(chat: string, asset: string): void {
    const turn = this.#turns.get(chat);
    if (!turn || turn.firstText) return;
    turn.firstText = true;
    this.#write(chat, asset, { event: "first-text", afterMs: this.#clock.monotonicMs() - turn.sentAt });
  }

  item(chat: string, asset: string, item: ChatItem): void {
    const turn = this.#turns.get(chat);
    const now = this.#clock.monotonicMs();
    switch (item.kind) {
      case "agent":
        if (item.text !== "") this.text(chat, asset);
        return;
      case "step": {
        if (!turn || turn.finished.has(item.id)) return;
        if (item.state === "running") {
          if (!turn.started.has(item.id)) turn.started.set(item.id, now);
          return;
        }
        turn.finished.add(item.id);
        const since = turn.started.get(item.id) ?? now;
        turn.started.delete(item.id);
        turn.steps++;
        if (item.state === "failed") turn.failed++;
        if (item.state === "stopped") turn.stopped++;
        this.#write(chat, asset, {
          event: "step",
          state: item.state,
          ms: now - since,
          title: item.title,
          ...(item.detail ? { detail: item.detail.slice(0, DETAIL_CHARS) } : {}),
        });
        return;
      }
      case "request": {
        if (!turn) return;
        if (item.state === "pending") {
          if (turn.started.has(item.id)) return;
          turn.started.set(item.id, now);
          this.#write(chat, asset, {
            event: "request",
            request: item.request,
            state: "pending",
            waitedMs: null,
            title: item.title,
          });
          return;
        }
        const since = turn.started.get(item.id);
        turn.started.delete(item.id);
        this.#write(chat, asset, {
          event: "request",
          request: item.request,
          state: item.state,
          waitedMs: since === undefined ? null : now - since,
          title: item.title,
        });
        return;
      }
      case "turn":
        this.#finish(chat, asset, item.outcome, item.durationMs);
        return;
      case "notice":
        this.notice(chat, asset, item.tone, item.text);
        return;
      case "user":
      case "model":
        return;
    }
  }

  startFailed(chat: string, asset: string, reason: string, deliveryUnknown: boolean): void {
    const pending = this.#pending.get(chat);
    if (pending && (!deliveryUnknown || this.#turns.get(chat)?.startedAt != null)) {
      this.#write(chat, asset, { event: "notice", tone: "error", text: reason }, pending);
      this.#finish(chat, asset, deliveryUnknown ? "unconfirmed" : "not sent", null, pending);
      return;
    }
    this.#promote(chat);
    const turn = this.#turns.get(chat);
    if (deliveryUnknown && turn) {
      turn.unconfirmed = { asset, at: this.#clock.monotonicMs() };
      this.notice(chat, asset, "warning", reason);
      return;
    }
    this.notice(chat, asset, "error", `Not sent: ${reason}`);
    this.#finish(chat, asset, "not sent", null);
  }

  #finish(
    chat: string,
    asset: string,
    outcome: "completed" | "interrupted" | "failed" | "not sent" | "unconfirmed",
    agentMs: number | null,
    turn = this.#turns.get(chat),
  ): void {
    if (!turn) return;
    this.#write(
      chat,
      asset,
      {
        event: "turn",
        outcome,
        ms: (turn.unconfirmed?.at ?? this.#clock.monotonicMs()) - turn.sentAt,
        agentMs,
        steps: turn.steps,
        failed: turn.failed,
        stopped: turn.stopped,
      },
      turn,
    );
    if (turn === this.#pending.get(chat)) this.#pending.delete(chat);
    else this.#turns.delete(chat);
  }

  notice(chat: string, asset: string, tone: string, text: string): void {
    this.#write(chat, asset, { event: "notice", tone, text });
  }

  retrying(chat: string, asset: string, text: string | null): void {
    this.#write(chat, asset, { event: "retrying", text });
  }

  close(chat: string): void {
    const waiting = this.#turns.get(chat)?.unconfirmed;
    if (waiting) this.#finish(chat, waiting.asset, "unconfirmed", null);
    else this.#turns.delete(chat);
    this.#pending.delete(chat);
  }

  #promote(chat: string): void {
    const pending = this.#pending.get(chat);
    if (!pending) return;
    this.close(chat);
    this.#turns.set(chat, pending);
  }

  #write(chatId: string, asset: string, record: TraceRecord, turn = this.#turns.get(chatId)): void {
    const traceId = turn?.id ?? null;
    this.#log(`${TRACE_PREFIX}${JSON.stringify({ chatId, traceId, asset, ...record })}`);
  }
}
