import type { Unsubscribe } from "@arcue/protocol";

/** Time for the agents package. Hosts pass the core's clock, so tests can replace it. */
export interface AgentClock {
  now(): number;
  monotonicMs(): number;
  setTimer(delayMs: number, callback: () => void): () => void;
}

/** Why a channel to an agent's program closed. */
export interface ChannelClosed {
  /** The program's exit code, or null when it ended by a signal or never started. */
  code: number | null;
  /** The last lines the program wrote to stderr, for the log. */
  stderr: string;
}

/** One newline-delimited JSON stream in each direction, such as a child process's stdin and stdout. */
export interface LineChannel {
  send(line: string): void;
  onLine(listener: (line: string) => void): Unsubscribe;
  /**
   * Lines longer than `MAX_LINE_CHARS`, which the channel drops, with their first few thousand characters, so the
   * connection can tell which request or message it lost.
   */
  onOversized?(listener: (head: string) => void): Unsubscribe;
  onClose(listener: (closed: ChannelClosed) => void): Unsubscribe;
  close(): void;
}

/** A JSON-RPC error the other side sent, or one this side answers a request with. */
export class RpcError extends Error {
  override readonly name = "RpcError";
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

/** The other side did not answer in time. */
export class RpcTimeoutError extends Error {
  override readonly name = "RpcTimeoutError";
}

/** The request failed because the channel closed before an answer came. */
export class ChannelClosedError extends Error {
  override readonly name = "ChannelClosedError";
}

export const METHOD_NOT_FOUND = -32601;

export type NotificationListener = (method: string, params: unknown) => void;
export type RequestHandler = (method: string, params: unknown, id: string | number) => Promise<unknown>;

interface Pending {
  method: string;
  resolve(result: unknown): void;
  reject(error: Error): void;
  cancelTimer: () => void;
}

/** The longest line read from an agent. Replies with large diffs or images can pass 16 MB. */
export const MAX_LINE_CHARS = 128 * 1024 * 1024;

/** How much of a dropped line a channel keeps to tell what it was. */
export const OVERSIZED_HEAD_CHARS = 4096;

/**
 * JSON-RPC 2.0 over a line channel, as Codex's app-server speaks it: requests with ids both ways, notifications
 * without. Lines that are not JSON, or are not messages, are reported to `onMalformed` and skipped, so one bad line
 * never stops the stream. A line too long to read fails the request it answers at once, answers the request it
 * carries with an error, and reports the notification it carries to `onLostNotification`.
 */
export class JsonRpcConnection {
  readonly #channel: LineChannel;
  readonly #clock: AgentClock;
  readonly #pending = new Map<string | number, Pending>();
  readonly #notificationListeners = new Set<NotificationListener>();
  readonly #onMalformed: (line: string, reason: string) => void;
  readonly #onLostNotification: (method: string) => void;
  #requestHandler: RequestHandler | null = null;
  #nextId = 1;
  #closed: ChannelClosed | null = null;
  readonly #closeListeners = new Set<(closed: ChannelClosed) => void>();

  constructor(
    channel: LineChannel,
    clock: AgentClock,
    options: {
      onMalformed?: (line: string, reason: string) => void;
      onLostNotification?: (method: string) => void;
    } = {},
  ) {
    this.#channel = channel;
    this.#clock = clock;
    this.#onMalformed = options.onMalformed ?? (() => undefined);
    this.#onLostNotification = options.onLostNotification ?? (() => undefined);
    channel.onLine((line) => this.#receive(line));
    channel.onOversized?.((head) => this.#oversized(head));
    channel.onClose((closed) => this.#close(closed));
  }

  get closed(): boolean {
    return this.#closed !== null;
  }

  /**
   * Sends a request and resolves with its result. Rejects with `RpcError`, on timeout, or with `ChannelClosedError` when
   * the channel closes or the request can't be written to it.
   */
  request(method: string, params?: unknown, options: { timeoutMs?: number } = {}): Promise<unknown> {
    if (this.#closed) return Promise.reject(new ChannelClosedError(`The agent stopped before "${method}".`));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timeoutMs = options.timeoutMs ?? 30_000;
      const cancelTimer = this.#clock.setTimer(timeoutMs, () => {
        if (!this.#pending.delete(id)) return;
        reject(new RpcTimeoutError(`The agent did not answer "${method}" within ${Math.round(timeoutMs / 1000)} s.`));
      });
      this.#pending.set(id, { method, resolve, reject, cancelTimer });
      const unwritten = this.#write(params === undefined ? { id, method } : { id, method, params });
      if (unwritten === null || !this.#pending.delete(id)) return;
      cancelTimer();
      reject(new ChannelClosedError(`Arcue could not send "${method}" to the agent: ${unwritten}`));
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.#closed) return;
    this.#write(params === undefined ? { method } : { method, params });
  }

  onNotification(listener: NotificationListener): Unsubscribe {
    this.#notificationListeners.add(listener);
    return () => {
      this.#notificationListeners.delete(listener);
    };
  }

  /** Answers the other side's requests. Without a handler, or when it throws `RpcError`, the answer is an error. */
  handleRequests(handler: RequestHandler): void {
    this.#requestHandler = handler;
  }

  onClose(listener: (closed: ChannelClosed) => void): Unsubscribe {
    if (this.#closed) {
      listener(this.#closed);
      return () => undefined;
    }
    this.#closeListeners.add(listener);
    return () => {
      this.#closeListeners.delete(listener);
    };
  }

  close(): void {
    this.#channel.close();
  }

  /** Writes a message, and returns why it couldn't, or null once it did. */
  #write(message: Record<string, unknown>): string | null {
    try {
      this.#channel.send(JSON.stringify(message));
      return null;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.#onMalformed("", `Could not write to the agent: ${reason}`);
      return reason;
    }
  }

  #oversized(head: string): void {
    const { id, method } = topLevelFields(head);
    this.#onMalformed(head.slice(0, 200), "a line too long to read");
    if (method !== null && id !== null) {
      this.#write({ id, error: { code: -32000, message: `Arcue could not read a "${method}" this large.` } });
    } else if (id !== null) {
      const pending = this.#pending.get(id);
      if (!pending) return;
      this.#pending.delete(id);
      pending.cancelTimer();
      pending.reject(new RpcError(-32000, `The agent's answer to "${pending.method}" was too large to read.`));
    } else if (method !== null) this.#onLostNotification(method);
  }

  #receive(line: string): void {
    if (line.trim() === "") return;
    if (line.length > MAX_LINE_CHARS) {
      this.#oversized(line.slice(0, OVERSIZED_HEAD_CHARS));
      return;
    }
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.#onMalformed(line.slice(0, 200), "not JSON");
      return;
    }
    if (typeof message !== "object" || message === null || Array.isArray(message)) {
      this.#onMalformed(line.slice(0, 200), "not a JSON-RPC message");
      return;
    }
    const record = message as Record<string, unknown>;
    const id = record.id;
    const hasId = typeof id === "string" || typeof id === "number";
    if (typeof record.method === "string") {
      if (hasId) void this.#answer(id, record.method, record.params);
      else this.#notifyListeners(record.method, record.params);
      return;
    }
    if (!hasId) {
      this.#onMalformed(line.slice(0, 200), "a reply without an id");
      return;
    }
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    pending.cancelTimer();
    const error = record.error;
    if (error !== undefined && error !== null) {
      const { code, message: text, data } = (typeof error === "object" ? error : {}) as Record<string, unknown>;
      pending.reject(
        new RpcError(
          typeof code === "number" ? code : -32000,
          typeof text === "string" ? text : `"${pending.method}" failed.`,
          data,
        ),
      );
    } else pending.resolve(record.result);
  }

  #notifyListeners(method: string, params: unknown): void {
    for (const listener of [...this.#notificationListeners]) {
      try {
        listener(method, params);
      } catch (error) {
        this.#onMalformed(method, `a listener failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  async #answer(id: string | number, method: string, params: unknown): Promise<void> {
    const handler = this.#requestHandler;
    if (!handler) {
      this.#write({ id, error: { code: METHOD_NOT_FOUND, message: `Arcue does not handle "${method}".` } });
      return;
    }
    try {
      const result = await handler(method, params, id);
      this.#write({ id, result: result ?? null });
    } catch (error) {
      const code = error instanceof RpcError ? error.code : -32000;
      const message = error instanceof Error ? error.message : String(error);
      this.#write({ id, error: { code, message } });
    }
  }

  #close(closed: ChannelClosed): void {
    if (this.#closed) return;
    this.#closed = closed;
    for (const [id, pending] of this.#pending) {
      this.#pending.delete(id);
      pending.cancelTimer();
      pending.reject(new ChannelClosedError(`The agent stopped while Arcue waited for "${pending.method}".`));
    }
    for (const listener of [...this.#closeListeners]) listener(closed);
    this.#closeListeners.clear();
  }
}

/** The top-level "id" and "method" of a JSON object, read from its first characters as far as they show. */
function topLevelFields(head: string): { id: string | number | null; method: string | null } {
  const fields: { id: string | number | null; method: string | null } = { id: null, method: null };
  let depth = 0;
  let key: string | null = null;
  let value = false;
  for (const [token] of head.matchAll(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}[\]:,]/g)) {
    if (token === "{" || token === "[") {
      if (depth === 1) value = false;
      depth++;
    } else if (token === "}" || token === "]") depth--;
    else if (depth !== 1) continue;
    else if (token === ":") value = key !== null;
    else if (token === ",") {
      key = null;
      value = false;
    } else if (value) {
      const parsed: unknown = JSON.parse(token);
      if (key === "id" && (typeof parsed === "string" || Number.isSafeInteger(parsed)))
        fields.id = parsed as string | number;
      if (key === "method" && typeof parsed === "string") fields.method = parsed;
      key = null;
      value = false;
    } else if (token.startsWith('"')) key = JSON.parse(token) as string;
  }
  return fields;
}
