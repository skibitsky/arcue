import type { Unsubscribe } from "@arcue/protocol";
import type { AgentClock, ChannelClosed, LineChannel } from "../json-rpc";

/** A clock with separate controls for elapsed time and the wall clock. */
export class TestClock implements AgentClock {
  #epoch = 1_800_000_000_000;
  #elapsed = 0;
  #timers: { at: number; callback: () => void; cancelled: boolean }[] = [];

  now(): number {
    return this.#epoch + this.#elapsed;
  }

  monotonicMs(): number {
    return this.#elapsed;
  }

  jump(ms: number): void {
    this.#epoch += ms;
  }

  setTimer(delayMs: number, callback: () => void): () => void {
    const timer = { at: this.#elapsed + delayMs, callback, cancelled: false };
    this.#timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  }

  advance(ms: number): void {
    this.#elapsed += ms;
    const due = this.#timers.filter((timer) => !timer.cancelled && timer.at <= this.#elapsed);
    this.#timers = this.#timers.filter((timer) => !due.includes(timer));
    for (const timer of due) timer.callback();
  }
}

type Json = Record<string, unknown>;

export class FakeRpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** What a scripted turn can do while it runs. */
export interface TurnScript {
  readonly threadId: string;
  readonly turnId: string;
  readonly input: unknown[];
  /** Exactly the configuration given when this thread started or resumed, including its own MCP servers. */
  readonly config: unknown;
  item(item: Json, phase?: "started" | "completed"): void;
  delta(itemId: string, delta: string): void;
  notify(method: string, params: Json): void;
  request(method: string, params: Json): Promise<unknown>;
  complete(status?: "completed" | "interrupted" | "failed", error?: Json | null): void;
}

/** What Codex keeps on disk, which every Codex process of a test may share, as two Arcues' Codexes do. */
export interface CodexHome {
  threads: Map<string, StoredTurn[]>;
  /** The last number a thread, turn or item id took. */
  ids: number;
}

export interface StoredTurn {
  id: string;
  status: string;
  items: Json[];
  error: Json | null;
  durationMs?: number;
}

/** The folder and sandbox a turn ran with, as the thread's settings and the turn's overrides made them. */
export interface TurnSettings {
  threadId: string;
  turnId: string;
  cwd: string | null;
  sandbox: Json | null;
}

/**
 * Codex's app-server as far as Arcue uses it, speaking the same newline-delimited JSON-RPC, with messages shaped like
 * the ones version 0.177.4 sends. Tests script turns with `onTurn` and override methods with `handle`.
 */
export class FakeCodex {
  signedIn = false;
  version = "0.177.4";
  /** The system Codex says it runs on, as `initialize` reports it. */
  platformOs: "linux" | "macos" | "windows" = "linux";
  /** What `windowsSandbox/readiness` answers; setup that succeeds makes it "ready". */
  windowsSandbox: "ready" | "notConfigured" | "updateRequired" = "notConfigured";
  /** How `windowsSandbox/setupStart` ends, as `windowsSandbox/setupCompleted` reports it; null leaves it running. */
  windowsSetup: { success: boolean; error: string | null } | null = { success: true, error: null };
  /** Whether a steered message shows in the turn, as Codex shows one once it takes it. */
  steerArrives = true;
  /** The model and effort set in the person's own Codex settings, which `config/read` reports. */
  settings: { model: string | null; model_reasoning_effort: string | null } = {
    model: null,
    model_reasoning_effort: null,
  };
  /** An error `turn/start` answers with instead of starting the turn, by its params; null starts it. */
  refuseTurn: (params: Json) => FakeRpcError | null = () => null;
  /** Runs before each request is answered, which waits for a promise it returns. */
  beforeAnswer: (method: string, params: Json) => Promise<void> | undefined = () => undefined;
  readonly sent: Json[] = [];
  /** The skill folders Arcue added, which Codex lists beside the person's own; null takes no such request. */
  skillFolders: string[] | null = [];
  /** Requests this Codex sent Arcue, by id. */
  readonly asked: { id: number; method: string }[] = [];
  /** The folders the person's own Codex settings let a workspace-write sandbox change besides its folder. */
  writableRoots: string[] = [];
  /** Whether the person's own Codex settings let a sandbox reach the network. */
  networkAccess = false;
  /** The sandbox a thread applies instead of the one Arcue asks for, as the person's Codex settings may force. */
  appliedSandbox: Json | null = null;
  /** The folder and sandbox each turn in a kept thread ran with, in the order the turns started. */
  readonly turns: TurnSettings[] = [];
  /** The folder and sandbox of each thread, which `turn/start` changes for that turn and the ones after it. */
  readonly #threadSettings = new Map<string, { cwd: string | null; sandbox: Json | null; config: unknown }>();
  readonly #home: CodexHome;
  readonly archived = new Set<string>();
  onTurn: (turn: TurnScript) => void | Promise<void> = (turn) => {
    turn.item({ type: "agentMessage", id: `${turn.turnId}-reply`, text: "" }, "started");
    turn.delta(`${turn.turnId}-reply`, "Hello");
    turn.delta(`${turn.turnId}-reply`, " there");
    turn.item({ type: "agentMessage", id: `${turn.turnId}-reply`, text: "Hello there" });
    turn.complete();
  };
  /**
   * Scripts turns in threads Codex doesn't keep, such as a chat's naming, which run beside the others and keep their
   * own ids. Replies "Hello there" unless a test says otherwise.
   */
  onEphemeralTurn: (turn: TurnScript) => void | Promise<void> = (turn) => {
    turn.item({ type: "agentMessage", id: `${turn.turnId}-reply`, text: "Hello there" });
    turn.complete();
  };
  readonly #overrides = new Map<string, (params: Json) => unknown>();
  readonly #lineListeners = new Set<(line: string) => void>();
  readonly #closeListeners = new Set<(closed: ChannelClosed) => void>();
  readonly #answers = new Map<number, (result: unknown) => void>();
  /** The running turn of each thread, by thread id, as Codex runs one turn in each thread at a time. */
  readonly #active = new Map<string, string>();
  readonly #ephemeral = new Set<string>();
  #ephemeralIds = 0;
  #requestIds = 1000;
  #closed = false;

  constructor(home: CodexHome = { threads: new Map(), ids: 0 }) {
    this.#home = home;
  }

  get threads(): Map<string, StoredTurn[]> {
    return this.#home.threads;
  }

  /** Answers `method` with what `handler` returns, or an error when it throws `FakeRpcError`. */
  handle(method: string, handler: (params: Json) => unknown): void {
    this.#overrides.set(method, handler);
  }

  readonly channel: LineChannel = {
    send: (line) => {
      if (this.#closed) throw new Error("closed");
      const message = JSON.parse(line) as Json;
      this.sent.push(message);
      later(() => void this.#receive(message));
    },
    onLine: (listener): Unsubscribe => {
      this.#lineListeners.add(listener);
      return () => this.#lineListeners.delete(listener);
    },
    onClose: (listener): Unsubscribe => {
      this.#closeListeners.add(listener);
      return () => this.#closeListeners.delete(listener);
    },
    close: () => this.crash(0, ""),
  };

  /** Ends a Windows sandbox setup as Codex does, with `windowsSandbox/setupCompleted`. */
  finishWindowsSetup(success: boolean, error: string | null = null): void {
    if (success) this.windowsSandbox = "ready";
    this.notify("windowsSandbox/setupCompleted", { mode: "elevated", success, error });
  }

  /** The turn that started last of those running. */
  get activeTurn(): { threadId: string; turnId: string } | null {
    const last = [...this.#active].at(-1);
    return last ? { threadId: last[0], turnId: last[1] } : null;
  }

  /** Messages Arcue sent with this method in threads Codex keeps, leaving out ephemeral ones such as a chat's naming. */
  keptCalls(method: string): Json[] {
    return this.calls(method).filter(
      (message) =>
        (message.params as Json | undefined)?.ephemeral !== true &&
        !this.#ephemeral.has(String((message.params as Json | undefined)?.threadId)),
    );
  }

  /** Messages Arcue sent with this method. */
  calls(method: string): Json[] {
    return this.sent.filter((message) => message.method === method);
  }

  notify(method: string, params: Json): void {
    this.#write({ method, params, emittedAtMs: 1 });
  }

  writeRaw(line: string): void {
    for (const listener of [...this.#lineListeners]) listener(line);
  }

  crash(code: number | null, stderr: string): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#active.clear();
    later(() => {
      for (const listener of [...this.#closeListeners]) listener({ code, stderr });
    });
  }

  #write(message: Json): void {
    if (this.#closed) return;
    const line = JSON.stringify(message);
    later(() => this.writeRaw(line));
  }

  async #receive(message: Json): Promise<void> {
    const { id, method } = message;
    const params = (message.params ?? {}) as Json;
    if (typeof method !== "string") {
      if (typeof id === "number") this.#answers.get(id)?.(message.error ? { error: message.error } : message.result);
      return;
    }
    if (id === undefined) return;
    try {
      const before = this.beforeAnswer(method, params);
      if (before) await before;
      const override = this.#overrides.get(method);
      const result = override ? await override(params) : await this.#default(method, params);
      this.#write({ id, result: result ?? {} });
      if (method === "turn/start" && !override)
        void this.#runTurn(params, (result as { turn: { id: string } }).turn.id);
    } catch (error) {
      const code = error instanceof FakeRpcError ? error.code : -32603;
      this.#write({ id, error: { code, message: error instanceof Error ? error.message : String(error) } });
    }
  }

  #default(method: string, params: Json): unknown {
    switch (method) {
      case "initialize":
        return {
          userAgent: `arcue/${this.version} (Test 1.0; x86_64) test (arcue; 0.0.0)`,
          codexHome: "/home/test/.codex",
          platformFamily: this.platformOs === "windows" ? "windows" : "unix",
          platformOs: this.platformOs,
        };
      case "windowsSandbox/readiness":
        return { status: this.windowsSandbox };
      case "windowsSandbox/setupStart": {
        const ending = this.windowsSetup;
        if (ending) later(() => this.finishWindowsSetup(ending.success, ending.error));
        return { started: true };
      }
      case "account/read":
        return {
          account: this.signedIn
            ? { type: "chatgpt", email: "artist@example.com", planType: "plus", workspaceName: null }
            : null,
          userId: null,
          requiresOpenaiAuth: true,
        };
      case "account/rateLimits/read":
        if (!this.signedIn) throw new FakeRpcError(-32600, "codex account authentication required to read rate limits");
        return {
          rateLimits: {
            limitId: "codex",
            primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1_800_003_600 },
            secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1_800_500_000 },
          },
          rateLimitsByLimitId: null,
        };
      case "config/read":
        return { config: { ...this.settings, sandbox_mode: null }, origins: {}, layers: null };
      case "model/list":
        return {
          data: [
            {
              id: "gpt-5.5",
              model: "gpt-5.5",
              displayName: "GPT-5.5",
              hidden: false,
              isDefault: true,
              supportedReasoningEfforts: [
                { reasoningEffort: "low", description: "Fast responses with lighter reasoning" },
                { reasoningEffort: "medium", description: "Balances speed and reasoning depth for everyday tasks" },
                { reasoningEffort: "high", description: "Greater reasoning depth for complex problems" },
                { reasoningEffort: "xhigh", description: "Extra high reasoning depth for complex problems" },
              ],
              defaultReasoningEffort: "medium",
              inputModalities: ["text", "image"],
            },
            {
              id: "gpt-5.5-mini",
              model: "gpt-5.5-mini",
              displayName: "GPT-5.5 mini",
              hidden: false,
              isDefault: false,
              supportedReasoningEfforts: [
                { reasoningEffort: "low", description: "Fast responses with lighter reasoning" },
                { reasoningEffort: "medium", description: "Balances speed and reasoning depth for everyday tasks" },
              ],
              defaultReasoningEffort: "low",
              inputModalities: ["text", "image"],
            },
            {
              id: "codex-auto-review",
              model: "codex-auto-review",
              displayName: "Review",
              hidden: true,
              isDefault: false,
            },
          ],
          nextCursor: null,
        };
      case "account/login/start":
        return { type: "chatgpt", loginId: "login-1", authUrl: "https://auth.openai.com/oauth/authorize?state=1" };
      case "account/login/cancel":
        return { status: "canceled" };
      case "account/logout":
        this.signedIn = false;
        return {};
      case "thread/start":
      case "thread/resume": {
        const threadId =
          method === "thread/resume"
            ? String(params.threadId)
            : params.ephemeral === true
              ? `ephemeral-${++this.#ephemeralIds}`
              : `thread-${++this.#home.ids}`;
        if (params.ephemeral === true) this.#ephemeral.add(threadId);
        if (method === "thread/resume" && !this.threads.has(threadId)) {
          throw new FakeRpcError(-32600, `no rollout found for thread id ${threadId}`);
        }
        if (this.archived.has(threadId)) throw new FakeRpcError(-32600, `thread ${threadId} is archived`);
        if (!this.threads.has(threadId)) this.threads.set(threadId, []);
        const sandbox =
          this.appliedSandbox ??
          (params.sandbox === "read-only"
            ? { type: "readOnly", networkAccess: this.networkAccess }
            : {
                type: "workspaceWrite",
                writableRoots: [...this.writableRoots],
                networkAccess: this.networkAccess,
                excludeTmpdirEnvVar: false,
                excludeSlashTmp: false,
              });
        const cwd = typeof params.cwd === "string" ? params.cwd : null;
        this.#threadSettings.set(threadId, { cwd, sandbox, config: params.config });
        return { thread: { id: threadId, turns: [], status: { type: "idle" } }, model: "gpt-5.5", cwd, sandbox };
      }
      case "thread/unarchive":
        this.archived.delete(String(params.threadId));
        return { thread: { id: params.threadId, turns: [], status: { type: "notLoaded" } } };
      case "thread/unsubscribe":
        return { status: "unsubscribed" };
      case "turn/start": {
        if (this.#ephemeral.has(String(params.threadId))) {
          return { turn: { id: `${params.threadId}-turn-${++this.#ephemeralIds}`, status: "inProgress", items: [] } };
        }
        if (this.#active.has(String(params.threadId))) throw new FakeRpcError(-32600, "a turn is already running");
        const refused = this.refuseTurn(params);
        if (refused) throw refused;
        const turnId = `turn-${++this.#home.ids}`;
        this.#active.set(String(params.threadId), turnId);
        const threadId = String(params.threadId);
        const settings = this.#threadSettings.get(threadId) ?? { cwd: null, sandbox: null, config: undefined };
        if (typeof params.cwd === "string") settings.cwd = params.cwd;
        if (typeof params.sandboxPolicy === "object" && params.sandboxPolicy !== null) {
          settings.sandbox = params.sandboxPolicy as Json;
        }
        this.#threadSettings.set(threadId, settings);
        this.turns.push({ threadId, turnId, cwd: settings.cwd, sandbox: settings.sandbox });
        return { turn: { id: turnId, status: "inProgress", items: [], error: null } };
      }
      case "turn/steer": {
        const threadId = String(params.threadId);
        const turnId = this.#active.get(threadId);
        if (turnId === undefined || turnId !== params.expectedTurnId) {
          throw new FakeRpcError(-32600, `expected active turn id ${String(params.expectedTurnId)}`);
        }
        const active = { threadId, turnId };
        if (this.steerArrives) {
          const user = {
            type: "userMessage",
            id: `${active.turnId}-steer-${++this.#home.ids}`,
            clientId: params.clientUserMessageId ?? null,
            content: params.input,
          };
          this.notify("item/completed", {
            threadId: active.threadId,
            turnId: active.turnId,
            item: user,
            completedAtMs: 1,
          });
        }
        return { turnId: active.turnId };
      }
      case "turn/interrupt":
        if (this.#active.get(String(params.threadId)) === params.turnId) {
          this.#finish(String(params.threadId), "interrupted", null);
        }
        return {};
      case "thread/turns/list": {
        const turns = [...(this.threads.get(String(params.threadId)) ?? [])].reverse();
        return { data: turns.map((turn) => ({ ...turn, itemsView: "full" })), nextCursor: null };
      }
      case "skills/extraRoots/set":
        if (this.skillFolders === null)
          throw new FakeRpcError(-32600, `Invalid request: unknown variant \`${method}\``);
        this.skillFolders = (params.extraRoots as string[] | undefined) ?? [];
        return {};
      default:
        throw new FakeRpcError(-32600, `Invalid request: unknown variant \`${method}\``);
    }
  }

  async #runTurn(params: Json, turnId: string): Promise<void> {
    const threadId = String(params.threadId);
    const ephemeral = this.#ephemeral.has(threadId);
    if (!ephemeral && this.#active.get(threadId) !== turnId) return;
    const stored: StoredTurn = { id: turnId, status: "inProgress", items: [], error: null };
    this.threads.get(threadId)?.push(stored);
    const input = Array.isArray(params.input) ? params.input : [];
    const user = {
      type: "userMessage",
      id: `${turnId}-user`,
      clientId: params.clientUserMessageId ?? null,
      content: input,
    };
    stored.items.push(user);
    this.notify("turn/started", { threadId, turn: { id: turnId, status: "inProgress", items: [] } });
    this.notify("item/started", { threadId, turnId, item: user, startedAtMs: 1 });
    this.notify("item/completed", { threadId, turnId, item: user, completedAtMs: 1 });
    const script: TurnScript = {
      threadId,
      turnId,
      input,
      config: this.#threadSettings.get(threadId)?.config,
      item: (item, phase = "completed") => {
        if (phase === "completed") {
          const index = stored.items.findIndex((entry) => entry.id === item.id);
          if (index >= 0) stored.items[index] = item;
          else stored.items.push(item);
        }
        this.notify(`item/${phase}`, { threadId, turnId, item });
      },
      delta: (itemId, delta) => this.notify("item/agentMessage/delta", { threadId, turnId, itemId, delta }),
      notify: (method, extra) => this.notify(method, { threadId, turnId, ...extra }),
      request: (method, extra) => {
        const id = ++this.#requestIds;
        this.asked.push({ id, method });
        this.#write({ id, method, params: { threadId, turnId, ...extra } });
        return new Promise((resolve) => this.#answers.set(id, resolve));
      },
      complete: (status = "completed", error = null) => {
        if (ephemeral) this.#completed(threadId, turnId, status, error);
        else if (this.#active.get(threadId) === turnId) this.#finish(threadId, status, error);
      },
    };
    await (ephemeral ? this.onEphemeralTurn(script) : this.onTurn(script));
  }

  #finish(threadId: string, status: string, error: Json | null): void {
    const turnId = this.#active.get(threadId);
    if (turnId === undefined) return;
    this.#active.delete(threadId);
    const stored = this.threads.get(threadId)?.find((turn) => turn.id === turnId);
    if (stored) {
      stored.status = status;
      stored.error = error;
      stored.durationMs = 1000;
    }
    this.#completed(threadId, turnId, status, error);
  }

  #completed(threadId: string, turnId: string, status: string, error: Json | null): void {
    this.notify("turn/completed", {
      threadId,
      turn: { id: turnId, status, error, items: [], startedAt: 1, completedAt: 2, durationMs: 1000 },
    });
  }
}

function later(callback: () => void): void {
  void Promise.resolve().then(callback);
}
