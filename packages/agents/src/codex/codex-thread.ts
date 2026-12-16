import type { AgentProblem, AgentUsage, ChatAnswer, ChatItem, Unsubscribe } from "@arcue/protocol";
import {
  type AgentClock,
  ChannelClosedError,
  type JsonRpcConnection,
  METHOD_NOT_FOUND,
  RpcError,
  RpcTimeoutError,
} from "../json-rpc";
import {
  type AgentInput,
  AgentProblemError,
  type AgentThread,
  type HistoryEntry,
  type ThreadAccess,
  type ThreadEvent,
  type ToolServer,
  type TurnFolders,
} from "../provider";
import {
  changedPaths,
  chatItemOf,
  clientIdOf,
  compaction,
  personText,
  type ToolTitles,
  unwrapShell,
  wrapContext,
} from "./codex-items";
import {
  agentMessageDelta,
  commandApproval,
  elicitationRequest,
  errorNotification,
  fileChangeApproval,
  itemNotification,
  type RawItem,
  rawItem,
  serverRequestResolved,
  turnCompleted,
  turnResult,
  turnStarted,
  turnsListResult,
  userInputRequest,
  warningNotification,
} from "./codex-messages";
import { problem, requestProblem, turnProblem } from "./codex-problems";

/** What a thread needs from the provider that opened it. */
export interface ThreadHost {
  rpc: JsonRpcConnection;
  clock: AgentClock;
  /** Why no turn can start now, such as a sign-in that ended, or null. */
  blocked(): AgentProblem | null;
  usage(): AgentUsage | null;
  /** A new id, unique among every thread of the provider for as long as Arcue runs. */
  nextId(): string;
  /** A turn failed because the person is signed out: the provider reads the account again. */
  signedOut(): void;
  /** Codex stopped answering, so its state is unknown: the provider ends the program, which ends its turns. */
  unresponsive(): void;
  /** Codex refused a request in a way that shows it is older or newer than Arcue knows, so it needs an update. */
  outdated(reason: AgentProblem): void;
  forget(threadId: string): void;
  /** Whether Codex may change files in the folder, which it never may in the person's settings folders. */
  mayWrite(folder: string): boolean;
  log(message: string): void;
}

/** The sandbox Codex opened a thread with, which each turn's folders build on. */
export type ThreadSandbox =
  /** Codex's own policy for changing files, as its settings make it, which a turn extends by its folders. */
  | { kind: "write"; policy: Readonly<Record<string, unknown>> }
  /** Arcue asked Codex to only read, so a turn that may write gets the policy Codex starts from. */
  | { kind: "read" }
  /** Codex keeps the thread as it opened it, whatever Arcue asks, as when its settings allow only reading. */
  | { kind: "fixed" };

type Answer = (result: unknown) => void;

type RequestItem = Extract<ChatItem, { kind: "request" }>;

interface PendingRequest {
  item: RequestItem;
  rpcId: string;
  respond: Answer;
  /** The answer Codex takes for a decision. */
  decide(decision: "accept" | "accept-always" | "decline"): unknown;
  /** What Codex is answered when the request lapses. */
  lapse: unknown;
}

interface PendingSteer {
  input: AgentInput;
  taken: boolean | null;
  settled: PromiseWithResolvers<void>;
}

interface PendingStart extends PromiseWithResolvers<void> {
  tag: string | null;
  announced?: string;
  ended?: { outcome: TurnOutcome; reason: AgentProblem | null; durationMs?: number | null };
}

/** How long Arcue waits for Codex to confirm a stop before it treats the turn as stopped. */
const INTERRUPT_GRACE_MS = 15_000;
const START_TIMEOUT_MS = 60_000;
const HISTORY_TIMEOUT_MS = 30_000;

const HISTORY_TURNS_MAX = 20;

const SANDBOX_REFUSED = "ChatGPT's settings don't allow it to work in this model's folder.";

const DECISIONS = { accept: "accept", "accept-always": "acceptForSession", decline: "decline" } as const;

/** An item's id in the chat: Codex can use an item id again in a later turn. */
function itemKey(turnId: string | null | undefined, itemId: string): string {
  return `${turnId ?? "turn"}/${itemId}`;
}

export class CodexThread implements AgentThread {
  readonly id: string;
  #access: ThreadAccess;
  readonly #sandbox: ThreadSandbox;
  readonly #host: ThreadHost;
  readonly #listeners = new Set<(event: ThreadEvent) => void>();
  readonly #pending = new Map<string, PendingRequest>();
  /** Steered inputs by tag, until Codex shows them in the turn. */
  readonly #steers = new Map<string, PendingSteer>();
  /** The files each file change in the running turn touches, by Codex's item id. */
  readonly #changes = new Map<string, string[]>();
  /** Turns Arcue ended without Codex, whose late items and end it drops. */
  readonly #abandoned = new Set<string>();
  /** The chat ids of summaries Codex started in the running turn and has not finished. */
  readonly #compacting = new Set<string>();
  /**
   * Steps shown as running only because Codex started them, with how they looked as it started them, until it completes
   * them. One it never completes, as after a retry, ends as it started rather than as a step that didn't finish.
   */
  readonly #startedOnly = new Map<string, ChatItem>();
  #turnId: string | null = null;
  /** When the running turn started, on the host's clock. */
  #turnStartedAt: number | null = null;
  readonly #titles: ToolTitles;
  readonly server: ToolServer | null;
  #toolsAvailable = true;
  /** A turn/started notification also confirms the start if the RPC reply is late or lost. */
  #starting: PendingStart | null = null;
  #stopWanted = false;
  /** The tag of the message whose start Codex answered too late, until a turn starts. */
  #late: string | null = null;
  #closed = false;
  /** Why the program ended while a turn was starting, which that start rejects with. */
  #lostWhileStarting: AgentProblem | null = null;
  #retrying = false;
  /** Whether Codex showed that it keeps the ids Arcue gives messages, which proves a steer arrived. */
  #echoesTags = false;
  #cancelInterruptTimer: (() => void) | null = null;

  #cwd: string | null;

  constructor(
    id: string,
    host: ThreadHost,
    access: ThreadAccess,
    cwd: string | null = null,
    tools: ToolServer | null = null,
    sandbox: ThreadSandbox = { kind: "fixed" },
  ) {
    this.id = id;
    this.#host = host;
    this.#access = access;
    this.#cwd = cwd;
    this.server = tools;
    this.#titles = tools?.titles ? { [tools.name]: tools.titles } : {};
    this.#sandbox = sandbox;
  }

  get tools(): ToolServer | null {
    return this.#toolsAvailable ? this.server : null;
  }

  setToolsAvailable(available: boolean): void {
    if (!this.server || this.#toolsAvailable === available) return;
    this.#toolsAvailable = available;
    this.#emit({ type: "tools-changed" });
  }

  get access(): ThreadAccess {
    return this.#access;
  }

  get running(): boolean {
    return this.#starting !== null || this.#turnId !== null;
  }

  get turn(): string | null {
    return this.#turnId;
  }

  get closed(): boolean {
    return this.#closed;
  }

  onEvent(listener: (event: ThreadEvent) => void): Unsubscribe {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  async history(turns: number): Promise<HistoryEntry[]> {
    const limit = Math.min(turns, HISTORY_TURNS_MAX);
    const raw = await this.#host.rpc
      .request(
        "thread/turns/list",
        { threadId: this.id, limit, sortDirection: "desc", itemsView: "full" },
        { timeoutMs: HISTORY_TIMEOUT_MS },
      )
      .catch((error: unknown) => {
        throw new AgentProblemError(requestProblem(error));
      });
    const entries: HistoryEntry[] = [];
    for (const turn of turnsListResult.parse(raw).data.reverse()) {
      const ended = turn.status !== "inProgress";
      for (const value of turn.items ?? []) {
        const parsed = rawItem.safeParse(value);
        if (!parsed.success) continue;
        const entry = historyEntry(parsed.data, turn.id, ended, this.#titles);
        if (entry) entries.push(entry);
      }
      const outcome = turnOutcome(turn.status);
      if (outcome) {
        entries.push({ item: turnItem(turn.id, outcome, durationOf(turn)), tag: null });
      }
      if (turn.status === "failed" && turn.error) {
        const failure = turnProblem(turn.error, null);
        entries.push({
          item: { kind: "notice", id: `failed:${turn.id}`, tone: "error", text: failure.message, problem: failure },
          tag: null,
        });
      } else if (turn.status === "interrupted" || (turn.status === "inProgress" && !this.running)) {
        const text = turn.status === "interrupted" ? "Stopped." : "Stopped before it finished.";
        entries.push({
          item: { kind: "notice", id: `stopped:${turn.id}`, tone: "info", text, problem: null },
          tag: null,
        });
      }
    }
    return entries;
  }

  async start(input: AgentInput): Promise<void> {
    if (this.#closed) throw new AgentProblemError(problem("stopped"));
    if (this.running) throw new AgentProblemError(problem("other", "Codex is still working."));
    const blocked = this.#host.blocked();
    if (blocked) throw new AgentProblemError(blocked);
    const attempt: PendingStart = { ...Promise.withResolvers<void>(), tag: input.tag };
    this.#starting = attempt;
    this.#stopWanted = false;
    if (this.#late === input.tag) this.#late = null;
    let turnId: string | undefined;
    const folders = input.folders === undefined ? null : this.#turnFolders(input.folders);
    try {
      const params = {
        threadId: this.id,
        input: userInput(input),
        ...(input.tag ? { clientUserMessageId: input.tag } : {}),
        ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.effort === undefined ? {} : { effort: input.effort }),
        ...(folders === null ? {} : { cwd: folders.cwd }),
      };
      const sandboxes = folders?.sandboxPolicy === undefined ? [null] : narrower(folders.sandboxPolicy);
      let result: unknown;
      for (const [index, sandbox] of sandboxes.entries()) {
        try {
          const reply = this.#host.rpc.request(
            "turn/start",
            sandbox === null ? params : { ...params, sandboxPolicy: sandbox },
            { timeoutMs: START_TIMEOUT_MS },
          );
          result = await Promise.race([reply, attempt.promise]);
          if (folders !== null && sandbox !== null) folders.access = accessOf(sandbox);
          break;
        } catch (error) {
          if (sandbox === null || !refusedSandbox(error)) throw error;
          this.#host.log(`Codex refused the turn's sandbox: ${String(error)}`);
          if (index === sandboxes.length - 1) throw new AgentProblemError(problem("other", SANDBOX_REFUSED));
        }
      }
      if (this.#starting === attempt) turnId = turnResult.parse(result).turn.id;
    } catch (error) {
      const current = this.#starting === attempt;
      if (current) {
        if (attempt.announced && this.#late !== null && error instanceof RpcError)
          this.#began(attempt.announced, this.#late);
        this.#starting = null;
        this.#stopWanted = false;
      }
      if (error instanceof RpcTimeoutError) {
        if (current) this.#late = input.tag;
        this.#host.unresponsive();
      }
      const reason = requestProblem(error);
      if (reason.code === "signed-out") this.#host.signedOut();
      if (reason.code === "outdated" || reason.code === "incompatible") this.#host.outdated(reason);
      throw new AgentProblemError(reason, { deliveryUnknown: current && error instanceof RpcTimeoutError });
    }
    if (this.#lostWhileStarting) throw new AgentProblemError(this.#lostWhileStarting);
    if (folders !== null) {
      this.#cwd = folders.cwd;
      this.#access = folders.access;
    }
    if (turnId !== undefined) this.#began(turnId);
  }

  /**
   * The folder and sandbox a turn asks Codex for: to change files in the folder and the writable ones, besides what
   * Codex's own policy lets it change, or only to read where the turn may not change files. A thread Codex keeps to
   * reading takes only the folder; one Codex keeps to its own policy is asked only to read where the turn may not
   * change files.
   */
  #turnFolders(folders: TurnFolders): { cwd: string; sandboxPolicy?: Record<string, unknown>; access: ThreadAccess } {
    const { cwd } = folders;
    const sandbox = this.#sandbox;
    const writes = folders.access === "workspace-write" && this.#host.mayWrite(cwd);
    if (sandbox.kind === "fixed") {
      if (writes || this.#access === "read-only") return { cwd, access: this.#access };
      return { cwd, sandboxPolicy: { type: "readOnly", networkAccess: false }, access: "read-only" };
    }
    const base = sandbox.kind === "write" ? sandbox.policy : {};
    const networkAccess = base.networkAccess === true;
    if (!writes) return { cwd, sandboxPolicy: { type: "readOnly", networkAccess }, access: "read-only" };
    const kept = Array.isArray(base.writableRoots)
      ? base.writableRoots.filter((root): root is string => typeof root === "string")
      : [];
    const more = (folders.writable ?? []).filter((root) => this.#host.mayWrite(root));
    const writableRoots = [...new Set([...kept, ...more])];
    return {
      cwd,
      sandboxPolicy: {
        type: "workspaceWrite",
        writableRoots,
        networkAccess,
        excludeTmpdirEnvVar: base.excludeTmpdirEnvVar === true,
        excludeSlashTmp: base.excludeSlashTmp === true,
      },
      access: "workspace-write",
    };
  }

  async steer(input: AgentInput): Promise<boolean> {
    const turnId = this.#turnId;
    if (this.#closed || turnId === null) return false;
    const steer: PendingSteer = { input, taken: null, settled: Promise.withResolvers<void>() };
    if (input.tag !== null) this.#steers.set(input.tag, steer);
    try {
      const reply = this.#host.rpc.request("turn/steer", {
        threadId: this.id,
        expectedTurnId: turnId,
        input: userInput(input),
        ...(input.tag ? { clientUserMessageId: input.tag } : {}),
      });
      await Promise.race([reply, steer.settled.promise]);
      return steer.taken ?? true;
    } catch (error) {
      if (steer.taken !== null) return steer.taken;
      if (input.tag !== null) this.#steers.delete(input.tag);
      if (error instanceof RpcTimeoutError || error instanceof ChannelClosedError) {
        throw new AgentProblemError(requestProblem(error), { deliveryUnknown: true });
      }
      this.#host.log(`Codex did not take a message into its turn: ${String(error)}`);
      return false;
    }
  }

  async interrupt(): Promise<void> {
    const turnId = this.#turnId;
    if (turnId === null) {
      if (this.#starting !== null) this.#stopWanted = true;
      return;
    }
    if (this.#cancelInterruptTimer) return;
    let acknowledged = false;
    this.#cancelInterruptTimer = this.#host.clock.setTimer(INTERRUPT_GRACE_MS, () => {
      this.#cancelInterruptTimer = null;
      if (this.#turnId !== turnId) return;
      this.#host.log("Codex did not finish a stopped turn in time, so Arcue ends it here.");
      if (!acknowledged) this.#host.unresponsive();
      this.#abandoned.add(turnId);
      this.#ended("interrupted", null);
    });
    await this.#host.rpc.request("turn/interrupt", { threadId: this.id, turnId }).then(
      () => {
        acknowledged = true;
      },
      (error: unknown) => {
        this.#host.log(`Codex did not take a stop: ${String(error)}`);
        if (error instanceof RpcError && this.#turnId === turnId) {
          this.#abandoned.add(turnId);
          this.#ended("interrupted", null);
        }
      },
    );
  }

  answer(itemId: string, answer: ChatAnswer): boolean {
    const pending = this.#pending.get(itemId);
    if (!pending) return false;
    const { item } = pending;
    if (answer.type === "decision" && item.request !== "question") {
      if (answer.decision === "accept-always" && !item.always) return false;
      const state =
        answer.decision === "accept" ? "accepted" : answer.decision === "decline" ? "declined" : "accepted-always";
      this.#settle(itemId, state, pending.decide(answer.decision));
      return true;
    }
    if (answer.type === "answers" && item.request === "question") {
      const answers: Record<string, { answers: string[] }> = {};
      for (const [id, value] of Object.entries(answer.answers)) answers[id] = { answers: [value] };
      this.#settle(itemId, "answered", { answers });
      return true;
    }
    throw new AgentProblemError(problem("other", "That answer doesn't fit what Codex asked."));
  }

  close(): void {
    if (this.#closed) return;
    if (this.running) void this.interrupt();
    this.#closed = true;
    this.#expireRequests();
    this.#cancelInterruptTimer?.();
    this.#cancelInterruptTimer = null;
    this.#listeners.clear();
    this.#host.forget(this.id);
    void this.#host.rpc.request("thread/unsubscribe", { threadId: this.id }).catch((error: unknown) => {
      this.#host.log(`Codex did not let go of a conversation: ${String(error)}`);
    });
  }

  /** The program ended: a running turn fails and the thread takes nothing more. A turn still starting rejects instead. */
  lost(reason: AgentProblem): void {
    if (this.#closed) return;
    if (this.#turnId !== null) this.#ended("failed", reason);
    if (this.#starting !== null) {
      this.#starting = null;
      this.#stopWanted = false;
      this.#lostWhileStarting = reason;
    }
    this.#closed = true;
    this.#expireRequests();
    this.#cancelInterruptTimer?.();
    this.#cancelInterruptTimer = null;
    this.#listeners.clear();
  }

  handleNotification(method: string, params: unknown): void {
    if (this.#closed) return;
    switch (method) {
      case "turn/started": {
        const parsed = turnStarted.safeParse(params);
        if (!parsed.success || this.#abandoned.has(parsed.data.turn.id)) return;
        const { id } = parsed.data.turn;
        if (this.#turnId === id) return;
        if (this.#starting && this.#late !== null) this.#starting.announced = id;
        else this.#began(id);
        return;
      }
      case "turn/completed": {
        const parsed = turnCompleted.safeParse(params);
        if (!parsed.success) {
          this.#unreadable(method, parsed.error);
          const turnId = turnIdOf(params);
          if (turnId !== null && this.#abandoned.delete(turnId)) return;
          if (this.running && (turnId === null || this.#turnId === null || turnId === this.#turnId)) {
            this.#ended("failed", problem("incompatible", "Arcue couldn't read how Codex ended this turn."));
          }
          return;
        }
        const { turn } = parsed.data;
        if (this.#abandoned.delete(turn.id)) return;
        const active = this.#turnId ?? this.#starting?.announced;
        if (!this.running || (active !== undefined && active !== turn.id)) return;
        const duration = turn.durationMs ?? null;
        if (turn.status === "completed") this.#ended("completed", null, duration);
        else if (turn.status === "interrupted") this.#ended("interrupted", null, duration);
        else {
          const reason = turnProblem(turn.error, this.#host.usage());
          if (reason.code === "signed-out") this.#host.signedOut();
          this.#ended("failed", reason, duration);
        }
        return;
      }
      case "item/started":
      case "item/completed": {
        const parsed = itemNotification.safeParse(params);
        if (!parsed.success) {
          this.#unreadable(method, parsed.error);
          return;
        }
        const { turnId, item: raw } = parsed.data;
        if (!this.#current(turnId)) return;
        this.#clearRetry();
        if (raw.type === "userMessage") {
          this.#received(raw, turnId);
          return;
        }
        const id = itemKey(turnId ?? this.#turnId, raw.id);
        if (raw.type === "contextCompaction") {
          const done = method === "item/completed";
          if (done) this.#compacting.delete(id);
          else this.#compacting.add(id);
          this.#emit({ type: "item", item: compaction(id, done ? "done" : "running") });
          if (done) this.#emit({ type: "compacted" });
          return;
        }
        if (raw.type === "fileChange") this.#changes.set(raw.id, changedPaths(raw));
        const item = chatItemOf(raw, this.#titles);
        if (!item) return;
        const shown = { ...item, id };
        this.#startedOnly.delete(id);
        if (method === "item/started" && shown.kind === "step" && shown.state === "done") {
          this.#startedOnly.set(id, shown);
          this.#emit({ type: "item", item: { ...shown, state: "running" } });
          return;
        }
        this.#emit({ type: "item", item: shown });
        return;
      }
      case "item/agentMessage/delta": {
        const parsed = agentMessageDelta.safeParse(params);
        if (!parsed.success) {
          this.#unreadable(method, parsed.error);
          return;
        }
        const { turnId, itemId, delta } = parsed.data;
        if (!this.#current(turnId)) return;
        this.#clearRetry();
        this.#emit({ type: "append", itemId: itemKey(turnId ?? this.#turnId, itemId), text: delta });
        return;
      }
      case "error": {
        const parsed = errorNotification.safeParse(params);
        if (!parsed.success) {
          this.#unreadable(method, parsed.error);
          return;
        }
        if (parsed.data.willRetry) {
          this.#retrying = true;
          this.#emit({ type: "retrying", message: parsed.data.error.message ?? "Reconnecting…" });
        }
        return;
      }
      case "warning":
      case "guardianWarning": {
        const parsed = warningNotification.safeParse(params);
        if (parsed.success) this.#notice("warning", parsed.data.message);
        return;
      }
      case "serverRequest/resolved": {
        const parsed = serverRequestResolved.safeParse(params);
        if (!parsed.success) return;
        for (const [itemId, pending] of this.#pending) {
          if (pending.rpcId !== parsed.data.requestId) continue;
          this.#pending.delete(itemId);
          this.#emit({ type: "item", item: { ...pending.item, state: "expired" } });
        }
        return;
      }
      default:
        return;
    }
  }

  /** Answers a request Codex sends about this thread. Resolves when the person answers or the turn ends. */
  handleRequest(method: string, params: unknown, rpcId: string): Promise<unknown> {
    const id = `request:${this.#host.nextId()}`;
    const decision = (choice: "accept" | "accept-always" | "decline") => ({ decision: DECISIONS[choice] });
    const declined = { decision: "cancel" };
    switch (method) {
      case "item/commandExecution/requestApproval": {
        const { command, cwd, reason } = commandApproval.parse(params);
        const shown = command?.trim() ? unwrapShell(command.trim()) : null;
        const elsewhere = cwd && cwd !== this.#cwd ? `In ${cwd}` : null;
        const detail = [shown, elsewhere].filter(Boolean).join("\n");
        return this.#ask(
          rpcId,
          { id, request: "command", title: reason?.trim() || "Codex wants to run a command.", detail: detail || null },
          decision,
          declined,
        );
      }
      case "item/fileChange/requestApproval": {
        const { itemId, reason, grantRoot } = fileChangeApproval.parse(params);
        const paths = itemId ? (this.#changes.get(itemId) ?? []) : [];
        const title = grantRoot
          ? `Change files in ${grantRoot}`
          : paths.length === 1
            ? `Change ${paths[0]}`
            : paths.length > 1
              ? `Change ${paths.length} files`
              : "Change files";
        const detail = [paths.length > 1 ? paths.join("\n") : null, reason].filter(Boolean).join("\n");
        return this.#ask(rpcId, { id, request: "edit", title, detail: detail || null }, decision, declined);
      }
      case "item/tool/requestUserInput": {
        const { questions } = userInputRequest.parse(params);
        return this.#ask(
          rpcId,
          {
            id,
            request: "question",
            title: questions[0]?.header?.trim() || "Codex has a question",
            detail: null,
            always: false,
            questions: questions.map((question) => ({
              id: question.id,
              question: question.question,
              options: (question.options ?? []).map((option) => option.label),
              other: question.isOther === true || (question.options ?? []).length === 0,
              secret: question.isSecret === true,
            })),
          },
          () => ({ answers: {} }),
          { answers: {} },
        );
      }
      case "mcpServer/elicitation/request": {
        const request = elicitationRequest.parse(params);
        if (!isToolApproval(request)) {
          this.#notice("warning", "A tool asked for input that Arcue can't show yet, so Arcue declined it.");
          return Promise.resolve({ action: "decline", content: null, _meta: null });
        }
        const cancel = { action: "cancel", content: null, _meta: { codex_approval_cancellation_reason: "user" } };
        return this.#ask(
          rpcId,
          {
            id,
            request: "tool",
            title: request.message?.trim() || `Use ${request.serverName ?? "a tool"}`,
            detail: request.serverName ? `From ${request.serverName}` : null,
            always: persistsForSession(request._meta),
          },
          (choice) =>
            choice === "decline"
              ? cancel
              : { action: "accept", content: null, _meta: choice === "accept-always" ? { persist: "session" } : null },
          { action: "cancel", content: null, _meta: null },
        );
      }
      case "item/permissions/requestApproval":
        this.#notice("warning", "Codex asked for more access, which Arcue can't grant yet.");
        return Promise.resolve({ permissions: {}, scope: "turn" });
      default:
        return Promise.reject(new RpcError(METHOD_NOT_FOUND, `Arcue does not handle "${method}".`));
    }
  }

  #ask(
    rpcId: string,
    fields: Pick<RequestItem, "id" | "request" | "title" | "detail"> &
      Partial<Pick<RequestItem, "always" | "questions">>,
    decide: PendingRequest["decide"],
    lapse: unknown,
  ): Promise<unknown> {
    if (this.#closed || !this.running) return Promise.resolve(lapse);
    const item: RequestItem = { kind: "request", always: true, questions: [], state: "pending", ...fields };
    return new Promise((respond) => {
      this.#pending.set(item.id, { item, rpcId, respond, decide, lapse });
      this.#emit({ type: "item", item });
    });
  }

  #settle(itemId: string, state: Extract<ChatItem, { kind: "request" }>["state"], result: unknown): void {
    const pending = this.#pending.get(itemId);
    if (!pending) return;
    this.#pending.delete(itemId);
    pending.respond(result);
    this.#emit({ type: "item", item: { ...pending.item, state } });
  }

  #expireRequests(): void {
    for (const [itemId, pending] of [...this.#pending]) this.#settle(itemId, "expired", pending.lapse);
  }

  /** Codex shows a message Arcue sent; a steered one has arrived. */
  #received(item: RawItem, turnId: string | null | undefined): void {
    const tag = clientIdOf(item);
    if (tag === null) return;
    this.#echoesTags = true;
    if (this.#starting && this.#late !== null && !this.#turnId) {
      const turn = turnId ?? this.#starting.announced;
      if (turn && tag === this.#late) this.#began(turn, tag);
      else if (turn && tag === this.#starting.tag) this.#began(turn);
    }
    const steer = this.#steers.get(tag);
    if (!steer) return;
    steer.taken = true;
    steer.settled.resolve();
    this.#steers.delete(tag);
  }

  /** Whether an item belongs to the running turn. Codex can send a few after an interrupt; those are dropped. */
  #current(turnId: string | null | undefined): boolean {
    if (!this.running || (turnId != null && this.#abandoned.has(turnId))) return false;
    return turnId == null || this.#turnId === null || this.#turnId === turnId;
  }

  /**
   * A turn runs. One Codex starts on its own after a start that timed out is the turn for that message. Codex adds a
   * message to a turn that still runs, even one Arcue stopped waiting for, so that turn counts again.
   */
  #began(turnId: string, late = this.#starting === null ? this.#late : null): void {
    const ended = this.#starting?.announced === turnId ? this.#starting.ended : undefined;
    if (late === null) {
      this.#starting?.resolve();
      this.#starting = null;
    }
    this.#late = null;
    this.#abandoned.delete(turnId);
    this.#turnId = turnId;
    this.#turnStartedAt = this.#host.clock.monotonicMs();
    this.#emit(late === null ? { type: "turn-started", turn: turnId } : { type: "turn-started", turn: turnId, late });
    if (ended) this.#ended(ended.outcome, ended.reason, ended.durationMs);
    else if (this.#stopWanted) {
      this.#stopWanted = false;
      void this.interrupt();
    }
  }

  #ended(
    outcome: "completed" | "interrupted" | "failed",
    reason: AgentProblem | null,
    durationMs?: number | null,
  ): void {
    const turnId = this.#turnId;
    if (turnId === null && this.#starting?.announced && this.#late !== null) {
      this.#starting.ended = { outcome, reason, durationMs };
      return;
    }
    const measured = this.#turnStartedAt === null ? null : this.#host.clock.monotonicMs() - this.#turnStartedAt;
    if (turnId === null) this.#starting = null;
    this.#stopWanted = false;
    this.#turnId = null;
    this.#turnStartedAt = null;
    this.#cancelInterruptTimer?.();
    this.#cancelInterruptTimer = null;
    this.#expireRequests();
    this.#clearRetry();
    this.#changes.clear();
    for (const id of this.#compacting) {
      this.#emit({ type: "item", item: compaction(id, outcome === "completed" ? "done" : "stopped") });
    }
    if (this.#compacting.size > 0) this.#emit({ type: "compacted" });
    this.#compacting.clear();
    for (const item of this.#startedOnly.values()) this.#emit({ type: "item", item });
    this.#startedOnly.clear();
    const unsent: AgentInput[] = [];
    if (this.#echoesTags) {
      for (const steer of this.#steers.values()) {
        steer.taken = false;
        steer.settled.resolve();
        unsent.push(steer.input);
      }
    }
    this.#steers.clear();
    if (turnId !== null) this.#emit({ type: "item", item: turnItem(turnId, outcome, durationMs ?? measured) });
    this.#emit({ type: "turn-ended", outcome, problem: reason, unsent });
  }

  #clearRetry(): void {
    if (!this.#retrying) return;
    this.#retrying = false;
    this.#emit({ type: "retrying", message: null });
  }

  #notice(tone: "info" | "warning" | "error", text: string): void {
    this.#emit({
      type: "item",
      item: { kind: "notice", id: `notice:${this.#host.nextId()}`, tone, text, problem: null },
    });
  }

  #unreadable(method: string, error: unknown): void {
    this.#host.log(`Arcue could not read Codex's "${method}": ${String(error)}`);
  }

  #emit(event: ThreadEvent): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener(event);
      } catch (error) {
        this.#host.log(`A chat listener failed: ${String(error)}`);
      }
    }
  }
}

/** Whether Codex refused a turn for the sandbox it asked for, as its managed settings can. */
function refusedSandbox(error: unknown): boolean {
  return error instanceof RpcError && /sandbox|writableRoots|managed requirements do not allow/i.test(error.message);
}

/**
 * The sandbox a turn asks for, then each narrower one to ask for when Codex refuses it, as its managed settings may:
 * without network access and the other folders, then only reading. Never a wider one, and never none, which would
 * keep a wider sandbox from an earlier turn in another folder.
 */
function narrower(policy: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>>[] {
  const readOnly = { type: "readOnly", networkAccess: false };
  if (policy.type !== "workspaceWrite") return policy.networkAccess === false ? [policy] : [policy, readOnly];
  const folderOnly = { ...policy, writableRoots: [], networkAccess: false };
  const same =
    policy.networkAccess === false && Array.isArray(policy.writableRoots) && policy.writableRoots.length === 0;
  return same ? [policy, readOnly] : [policy, folderOnly, readOnly];
}

function accessOf(policy: Readonly<Record<string, unknown>>): ThreadAccess {
  return policy.type === "workspaceWrite" ? "workspace-write" : "read-only";
}

/** The turn id of a notification Arcue couldn't otherwise read, so a turn it can't read still ends. */
function turnIdOf(params: unknown): string | null {
  if (typeof params !== "object" || params === null) return null;
  const turn = (params as { turn?: unknown }).turn;
  if (typeof turn !== "object" || turn === null) return null;
  const id = (turn as { id?: unknown }).id;
  return typeof id === "string" ? id : null;
}

type TurnOutcome = Extract<ChatItem, { kind: "turn" }>["outcome"];

/** The item that marks where a turn ended, with an id kept across restarts so reading it back replaces it. */
function turnItem(turnId: string, outcome: TurnOutcome, durationMs: number | null): ChatItem {
  return {
    kind: "turn",
    id: itemKey(turnId, "turn"),
    outcome,
    durationMs: durationMs === null ? null : Math.max(0, durationMs),
  };
}

function turnOutcome(status: string | null | undefined): TurnOutcome | null {
  return status === "completed" || status === "interrupted" || status === "failed" ? status : null;
}

/** How long a turn Codex read back took: its own measure, or the time between its start and end. */
function durationOf(turn: {
  durationMs?: number | null;
  startedAt?: number | null;
  completedAt?: number | null;
}): number | null {
  if (typeof turn.durationMs === "number") return turn.durationMs;
  if (typeof turn.startedAt === "number" && typeof turn.completedAt === "number") {
    return (turn.completedAt - turn.startedAt) * 1000;
  }
  return null;
}

function historyEntry(item: RawItem, turnId: string, ended: boolean, tools: ToolTitles): HistoryEntry | null {
  const id = itemKey(turnId, item.id);
  if (item.type === "userMessage") {
    return {
      item: { kind: "user", id, text: personText(item), comments: [], delivery: "turn" },
      tag: clientIdOf(item),
    };
  }
  const chatItem = chatItemOf(item, tools);
  if (!chatItem) return null;
  if (ended && chatItem.kind === "step" && chatItem.state === "running") {
    return { item: { ...chatItem, id, state: "stopped" }, tag: null };
  }
  return { item: { ...chatItem, id }, tag: null };
}

/** An MCP elicitation that only asks whether a tool may run, as Codex sends for tool calls that need approval. */
function isToolApproval(request: { mode?: string | null; requestedSchema?: unknown; _meta?: unknown }): boolean {
  const meta = request._meta;
  if (typeof meta !== "object" || meta === null) return false;
  if ((meta as { codex_approval_kind?: unknown }).codex_approval_kind !== "mcp_tool_call") return false;
  if (request.mode && request.mode !== "form") return false;
  const schema = request.requestedSchema;
  if (schema === undefined || schema === null) return true;
  const properties = (schema as { properties?: unknown }).properties;
  return typeof properties === "object" && properties !== null && Object.keys(properties).length === 0;
}

function persistsForSession(meta: unknown): boolean {
  const persist = typeof meta === "object" && meta !== null ? (meta as { persist?: unknown }).persist : undefined;
  return Array.isArray(persist) ? persist.includes("session") : persist === "session";
}

function userInput(input: AgentInput): unknown[] {
  const parts: unknown[] = [];
  if (input.text.trim() !== "") parts.push({ type: "text", text: input.text, text_elements: [] });
  if (input.context) parts.push({ type: "text", text: wrapContext(input.context), text_elements: [] });
  for (const path of input.images) parts.push({ type: "localImage", path });
  return parts;
}
