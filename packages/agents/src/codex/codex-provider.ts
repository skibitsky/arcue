import type { AgentModel, AgentStatus, AgentUsage, Unsubscribe } from "@arcue/protocol";
import {
  type AgentClock,
  type ChannelClosed,
  JsonRpcConnection,
  METHOD_NOT_FOUND,
  RpcError,
  RpcTimeoutError,
} from "../json-rpc";
import {
  AgentInstallError,
  type AgentInstaller,
  AgentProblemError,
  type AgentProcess,
  type AgentProvider,
  AgentStartError,
  type AgentThread,
  type StartAgentProcess,
  type ThreadAccess,
  type ThreadOptions,
  type ToolServer,
} from "../provider";
import {
  accountReadResult,
  type CodexSettings,
  configReadResult,
  initializeResult,
  loginCompleted,
  loginStartResult,
  modelListResult,
  type RateLimitSnapshot,
  rateLimitSnapshot,
  rateLimitsResult,
  threadResult,
  threadScoped,
  toolsStatus,
  windowsSandboxReadiness,
  windowsSandboxSetupCompleted,
  windowsSandboxSetupStarted,
} from "./codex-messages";
import { problem, requestProblem } from "./codex-problems";
import { CodexThread, type ThreadHost, type ThreadSandbox } from "./codex-thread";

export interface CodexProviderOptions {
  /** Starts `codex app-server`. */
  start: StartAgentProcess;
  /** Downloads the Codex Arcue supports. Without it the person installs Codex themselves. */
  install?: AgentInstaller;
  clock: AgentClock;
  /** Arcue's version, which Codex adds to its requests. */
  clientVersion: string;
  /**
   * Folders where Codex only reads, even when a chat asks for more, such as the home folder and drive roots: write
   * access there would reach the person's settings and keys. A folder that holds one of them counts too.
   */
  readOnlyFolders?: readonly string[];
  /**
   * A folder's real path, through links, where it exists, and the path as written elsewhere. Arcue compares real paths
   * with `readOnlyFolders`, as Codex's sandbox does, so a link to the home folder is the home folder.
   */
  realPath?: (path: string) => string;
  /** True where the file system ignores letter case in names, as on macOS and Windows. */
  ignoresCase?: boolean;
  /**
   * Folders of Agent Skills that Codex lists in every chat beside the person's own, such as Arcue's guide. Codex keeps
   * them only while it runs, so the person's Codex settings never change.
   */
  skillFolders?: readonly string[];
  log?: (message: string) => void;
}

interface Session {
  rpc: JsonRpcConnection;
  threads: Map<string, CodexThread>;
  startingTools: Set<{ name: string; available: boolean; scoped: Map<string, boolean> }>;
  /** Conversations being continued, by id, so callers that continue one at the same time share its thread. */
  resuming: Map<string, Promise<CodexThread>>;
  closed: ChannelClosed | null;
  /** When Arcue last heard from or asked Codex. */
  active: number;
  cancelIdleCheck: () => void;
  /** The read of the models whose answer counts, once they were asked for; another account clears it. */
  modelsRead?: symbol | null;
  /** True while Arcue checks whether Codex still answers. */
  probing?: boolean;
  /** True when Codex runs on Windows, where its sandbox needs Windows to allow it once. */
  windows?: boolean;
  /** True from asking Codex to set up its Windows sandbox until it says how that ended. */
  windowsSetup?: boolean;
  /** True once Codex said it set up its Windows sandbox, which it may report as ready only once it starts again. */
  windowsSetUp?: boolean;
}

interface ThreadSettings {
  cwd: string;
  approvalPolicy: string;
  approvalsReviewer: string;
  sandbox: string;
  developerInstructions: string;
  config?: Record<string, unknown>;
}

/** Codex stopping this often within the window makes the provider give up until `restart`. */
const CRASH_LIMIT = 3;
const CRASH_WINDOW_MS = 120_000;
const INITIALIZE_TIMEOUT_MS = 20_000;
/** More models than any plan offers, so one page lists them all. */
const MODEL_LIMIT = 100;
const EFFORT_NAMES: Readonly<Record<string, string>> = { xhigh: "Extra high" };
const THREAD_TIMEOUT_MS = 30_000;
const SIGN_IN_HOSTS = ["openai.com", "chatgpt.com"];
/** How long Codex has to answer a request it answers at once, before Arcue treats it as stuck. */
const PROBE_TIMEOUT_MS = 10_000;
/** Codex stops after this long with no turn running and nothing said, and starts again when needed. */
const IDLE_STOP_MS = 10 * 60_000;
const IDLE_CHECK_MS = 60_000;
/** How long Codex waits for a tools server to start, and for one of its tools to answer, such as a screenshot. */
const TOOLS_START_SECONDS = 20;
const TOOL_CALL_SECONDS = 150;
/** How often a launch is tried again when Codex fails to open its state database, as when another Codex starts. */
const STARTUP_RETRIES = 2;

/** The oldest Codex whose app-server has every method and field Arcue uses. */
export const MINIMUM_CODEX_VERSION = "0.177.0";

/** Lines Codex prints when it is older than the app-server Arcue needs. */
const TOO_OLD = /unrecognized subcommand|unexpected argument|unknown command/i;
const STATE_RACE = /failed to initialize sqlite state runtime/i;

/** Notifications Arcue does not read, which Codex then does not send: they stream fast. */
const UNREAD_NOTIFICATIONS = [
  "item/commandExecution/outputDelta",
  "item/fileChange/outputDelta",
  "item/fileChange/patchUpdated",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/summaryPartAdded",
  "item/reasoning/textDelta",
  "item/plan/delta",
  "turn/diff/updated",
  "command/exec/outputDelta",
  "process/outputDelta",
  "thread/sample/textDelta",
];

const ACCOUNT_LABELS: Record<string, string> = {
  apiKey: "API key",
  amazonBedrock: "Amazon Bedrock",
  gcp: "Google Cloud",
};

/**
 * Codex through its app-server, one program for every chat and workflow. The program starts on the first call that
 * needs it and again after it ends; when it ends three times within two minutes the provider gives up until `restart`.
 */
export class CodexProvider implements AgentProvider {
  readonly id = "codex" as const;
  readonly name = "ChatGPT";
  readonly #options: CodexProviderOptions;
  readonly #listeners = new Set<(status: AgentStatus) => void>();
  /** Starts the ids the provider gives, so that they differ from those of an earlier launch of Arcue. */
  readonly #idPrefix = [...crypto.getRandomValues(new Uint8Array(4))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  #ids = 0;
  #status: AgentStatus = {
    provider: "codex",
    name: "ChatGPT",
    state: "stopped",
    version: null,
    account: null,
    usage: null,
    problem: null,
    installable: false,
    progress: null,
    bundled: false,
    ownSignIn: false,
    windowsSandbox: null,
    models: [],
  };
  #session: Session | null = null;
  #installing: Promise<AgentStatus> | null = null;
  #downloading: Promise<void> | null = null;
  /** Stops the download running now, as when the person cancels it or the provider is disposed. */
  #stopDownload: AbortController | null = null;
  #starting: Promise<Session> | null = null;
  #crashes: number[] = [];
  #gaveUp = false;
  #disposed = false;
  #signingIn = false;
  /** The account signed in when a sign-in started, which stays until the new one completes. */
  #signingInOver: string | null = null;
  #loginId: string | null = null;
  #requiresAuth = true;
  /** Account reads sent, and the latest whose answer counts: an earlier read Codex answers after it tells nothing new. */
  #accountReads = 0;
  #accountAnswered = 0;
  #limits: RateLimitSnapshot | null = null;
  #ownSignIn = false;
  /** True once the person chose to go on without the Windows sandbox, until Arcue starts again. */
  #windowsSkipped = false;

  constructor(options: CodexProviderOptions) {
    this.#options = options;
    this.#status = { ...this.#status, installable: options.install !== undefined };
  }

  get status(): AgentStatus {
    return this.#status;
  }

  onStatus(listener: (status: AgentStatus) => void): Unsubscribe {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  async check(): Promise<AgentStatus> {
    try {
      const session = await this.#ensure();
      await this.#readAccount(session);
      await this.#readWindowsSandbox(session);
    } catch (error) {
      if (!(error instanceof AgentProblemError)) this.#log(`Codex check failed: ${String(error)}`);
    }
    return this.#status;
  }

  async useOwnSignIn(own: boolean): Promise<void> {
    if (this.#starting) await this.#starting.catch(() => undefined);
    if (own === this.#ownSignIn) return;
    this.#ownSignIn = own;
    this.#limits = null;
    this.#signingInOver = null;
    const running = this.#session;
    if (running) this.#end(running, null);
    this.#update({ ownSignIn: own, account: null, usage: null, models: [] });
    if (running) await this.check();
  }

  async signIn(): Promise<string> {
    const session = await this.#ensure();
    if (this.#signingIn) await this.cancelSignIn();
    let url: string;
    try {
      const result = loginStartResult.parse(await session.rpc.request("account/login/start", { type: "chatgpt" }));
      url = result.authUrl ?? "";
      this.#loginId = result.loginId ?? null;
    } catch (error) {
      throw new AgentProblemError(requestProblem(error));
    }
    if (!isSignInUrl(url)) {
      const loginId = this.#loginId;
      this.#loginId = null;
      if (loginId !== null) void session.rpc.request("account/login/cancel", { loginId }).catch(() => undefined);
      throw new AgentProblemError(problem("incompatible", "Codex gave a sign-in page Arcue doesn't trust."));
    }
    this.#signingIn = true;
    this.#signingInOver = this.#status.account?.label ?? null;
    this.#update({ state: "signing-in", problem: null });
    return url;
  }

  async cancelSignIn(): Promise<void> {
    const session = this.#session;
    const loginId = this.#loginId;
    this.#signingIn = false;
    this.#loginId = null;
    if (!session) return;
    if (loginId !== null) {
      await session.rpc.request("account/login/cancel", { loginId }).catch((error: unknown) => {
        this.#log(`Codex did not cancel its sign-in: ${String(error)}`);
      });
    }
    await this.#readAccount(session).catch(() => undefined);
  }

  async signOut(): Promise<void> {
    const session = await this.#ensure();
    try {
      await session.rpc.request("account/logout");
    } catch (error) {
      throw new AgentProblemError(requestProblem(error));
    }
    this.#limits = null;
    this.#update({ usage: null });
    await this.#readAccount(session).catch(() => undefined);
  }

  async setUpWindowsSandbox(): Promise<void> {
    const session = await this.#ensure();
    if (!session.windows || session.windowsSetup) return;
    this.#windowsSkipped = false;
    session.windowsSetup = true;
    session.active = this.#options.clock.monotonicMs();
    this.#update({ windowsSandbox: "running" });
    try {
      if ((await this.#windowsReadiness(session)) === "ready") {
        session.windowsSetup = false;
        if (this.#session === session) this.#update({ windowsSandbox: null });
        return;
      }
      const settings = await this.#readCodexSettings(session);
      const mode = settings?.windows?.sandbox === "unelevated" ? "unelevated" : "elevated";
      const result = windowsSandboxSetupStarted.parse(
        await session.rpc.request("windowsSandbox/setupStart", { mode }, { timeoutMs: PROBE_TIMEOUT_MS }),
      );
      if (!result.started) throw new Error(`${this.#status.name} couldn't start the Windows setup.`);
    } catch (error) {
      session.windowsSetup = false;
      this.#log(`Codex didn't start its Windows sandbox setup: ${String(error)}`);
      if (this.#session === session) this.#update({ windowsSandbox: this.#windowsSkipped ? null : "failed" });
      throw new AgentProblemError(requestProblem(error));
    }
  }

  skipWindowsSandbox(): void {
    this.#windowsSkipped = true;
    this.#update({ windowsSandbox: null });
  }

  async restart(): Promise<AgentStatus> {
    if (this.#starting) await this.#starting.catch(() => undefined);
    this.#gaveUp = false;
    this.#crashes = [];
    if (this.#session) this.#end(this.#session, null);
    return this.check();
  }

  install(): Promise<AgentStatus> {
    this.#installing ??= this.#install().finally(() => {
      this.#installing = null;
    });
    return this.#installing;
  }

  async #install(): Promise<AgentStatus> {
    const download = this.#options.install;
    if (!download || this.#disposed) {
      throw new AgentProblemError(problem("other", "Arcue can't download ChatGPT on this computer."));
    }
    const stop = new AbortController();
    this.#stopDownload = stop;
    try {
      if (this.#starting) await this.#starting.catch(() => undefined);
      if (stop.signal.aborted) return this.#status;
      const before = { state: this.#status.state, problem: this.#status.problem };
      this.#update({ state: "installing", progress: null, problem: null });
      this.#downloading = download({
        progress: (fraction, bytes) => {
          if (this.#status.state !== "installing") return;
          this.#update({ progress: fraction, ...(bytes === undefined ? {} : { downloadBytes: bytes }) });
        },
        signal: stop.signal,
      });
      try {
        await this.#downloading;
      } catch (error) {
        if (stop.signal.aborted && !this.#disposed) {
          this.#log("Codex download stopped");
          this.#update({ ...before, progress: null, downloadBytes: undefined });
          return this.#status;
        }
        this.#log(`Codex download failed: ${String(error)}`);
        const reason =
          error instanceof AgentInstallError && error.reason === "other"
            ? problem("other", error.message)
            : problem("network", "Arcue couldn't download ChatGPT. Check your connection and try again.");
        this.#update({ state: before.state, progress: null, downloadBytes: undefined, problem: reason });
        throw new AgentProblemError(reason);
      } finally {
        this.#downloading = null;
      }
    } finally {
      if (this.#stopDownload === stop) this.#stopDownload = null;
    }
    this.#update({ progress: null, downloadBytes: undefined });
    return this.restart();
  }

  cancelInstall(): void {
    this.#stopDownload?.abort();
  }

  async openThread(options: ThreadOptions): Promise<AgentThread> {
    const session = await this.#ensure();
    session.active = this.#options.clock.monotonicMs();
    const { resume } = options;
    if (resume === null) return this.#open(session, options);
    const open = session.threads.get(resume);
    if (open && !open.closed) return open;
    const resuming = session.resuming.get(resume);
    if (resuming) return resuming;
    const opening = this.#open(session, options).finally(() => {
      session.resuming.delete(resume);
    });
    session.resuming.set(resume, opening);
    return opening;
  }

  async #open(session: Session, options: ThreadOptions): Promise<CodexThread> {
    const access = this.#mayWrite(options.cwd) ? options.access : "read-only";
    const settings: ThreadSettings = {
      cwd: options.cwd,
      approvalPolicy: options.approvals === "never" ? "never" : "on-request",
      approvalsReviewer: options.approvals === "auto" ? "auto_review" : "user",
      sandbox: access,
      developerInstructions: options.instructions(options.tools ?? null),
      ...(options.tools ? { config: toolsConfig(options.tools, options.cwd) } : {}),
    };
    let opened: ReturnType<typeof threadResult.parse>;
    const startup = options.tools
      ? { name: options.tools.name, available: true, scoped: new Map<string, boolean>() }
      : null;
    if (startup) session.startingTools.add(startup);
    try {
      const resumed = options.resume === null ? null : await this.#resume(session, options.resume, settings);
      opened = resumed ?? (await this.#start(session, settings, options.ephemeral ?? false));
    } catch (error) {
      if (error instanceof RpcTimeoutError) this.#unresponsive(session);
      if (options.tools && error instanceof RpcError && error.message.includes("mcp_servers")) {
        this.#log(`Codex refused Arcue's tools, so the conversation goes on without them: ${error.message}`);
        const { tools: _refused, ...withoutTools } = options;
        return this.#open(session, withoutTools);
      }
      if (error instanceof AgentProblemError) throw error;
      throw new AgentProblemError(requestProblem(error));
    } finally {
      if (startup) session.startingTools.delete(startup);
    }
    if (this.#session !== session) throw new AgentProblemError(problem("stopped"));
    const applied = opened.sandbox?.type === "readOnly" ? "read-only" : access;
    const thread = new CodexThread(
      opened.thread.id,
      this.#threadHost(session),
      applied,
      options.cwd,
      options.tools ?? null,
      sandboxOf(access, opened.sandbox ?? null),
    );
    if (startup) thread.setToolsAvailable(startup.scoped.get(thread.id) ?? startup.available);
    session.threads.set(thread.id, thread);
    return thread;
  }

  async #start(
    session: Session,
    settings: ThreadSettings,
    ephemeral: boolean,
  ): Promise<ReturnType<typeof threadResult.parse>> {
    const result = await session.rpc.request(
      "thread/start",
      { ...settings, ...(ephemeral ? { ephemeral: true } : {}) },
      { timeoutMs: THREAD_TIMEOUT_MS },
    );
    return threadResult.parse(result);
  }

  /**
   * Continues a conversation Codex keeps. Resolves null when Codex no longer has it, so a new one starts; an archived
   * one is brought back first. Any other failure rejects, so the chat keeps the conversation for a later try.
   */
  async #resume(
    session: Session,
    threadId: string,
    settings: ThreadSettings,
  ): Promise<ReturnType<typeof threadResult.parse> | null> {
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await session.rpc.request(
          "thread/resume",
          { threadId, ...settings, excludeTurns: true },
          { timeoutMs: THREAD_TIMEOUT_MS },
        );
        return threadResult.parse(result);
      } catch (error) {
        const message = error instanceof RpcError ? error.message : "";
        if (message.endsWith(`no rollout found for thread id ${threadId}`)) {
          this.#log(`Codex no longer has conversation ${threadId}, so a new one starts.`);
          return null;
        }
        if (attempt === 0 && /\b(?:session|thread)\s+\S+\s+is archived\b/i.test(message)) {
          await session.rpc.request("thread/unarchive", { threadId }).catch(() => undefined);
          continue;
        }
        if (attempt === 0 && /\bis closing\b/i.test(message)) {
          await new Promise<void>((resolve) => this.#options.clock.setTimer(1000, resolve));
          continue;
        }
        if (/\balready has an active writer\b/i.test(message)) {
          throw new AgentProblemError(
            problem("other", "This conversation is open in another Codex. Close it there to continue here."),
          );
        }
        throw error;
      }
    }
  }

  #mayWrite(path: string): boolean {
    const folder = this.#comparable(path);
    return !(this.#options.readOnlyFolders ?? []).some((risky) => {
      const other = this.#comparable(risky);
      return other === folder || other.startsWith(`${folder}/`);
    });
  }

  #comparable(path: string): string {
    const real = comparable(this.#options.realPath?.(path) ?? path);
    return this.#options.ignoresCase ? real.toLowerCase() : real;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#stopDownload?.abort();
    if (this.#session) this.#end(this.#session, null);
    this.#listeners.clear();
  }

  #threadHost(session: Session): ThreadHost {
    return {
      rpc: session.rpc,
      clock: this.#options.clock,
      blocked: () => {
        const { state } = this.#status;
        if (state === "signed-out" || state === "signing-in")
          return problem("signed-out", "Sign in to ChatGPT to chat.");
        if (state === "outdated") return problem("outdated");
        return null;
      },
      usage: () => this.#status.usage,
      nextId: () => `${this.#idPrefix}-${++this.#ids}`,
      signedOut: () => void this.#refresh(session, true),
      unresponsive: () => this.#unresponsive(session),
      outdated: (reason) => {
        if (this.#session === session) this.#update({ state: "outdated", problem: reason });
      },
      forget: (threadId) => {
        session.threads.delete(threadId);
      },
      mayWrite: (folder) => this.#mayWrite(folder),
      log: (message) => this.#log(message),
    };
  }

  /**
   * A request to Codex timed out. Codex runs every chat, so Arcue ends it only when it also misses a request it answers
   * at once; a slow conversation alone leaves it running.
   */
  #unresponsive(session: Session): void {
    if (this.#session !== session || session.probing) return;
    session.probing = true;
    session.rpc
      .request("thread/loaded/list", { limit: 1 }, { timeoutMs: PROBE_TIMEOUT_MS })
      .then(
        () => this.#log("Codex was slow to answer but still runs."),
        (error: unknown) => {
          if (!(error instanceof RpcTimeoutError) || this.#session !== session) return;
          this.#end(session, problem("stopped", "ChatGPT stopped answering, so Arcue started it again."));
        },
      )
      .finally(() => {
        session.probing = false;
      });
  }

  #ensure(): Promise<Session> {
    if (this.#disposed) return Promise.reject(new AgentProblemError(problem("stopped")));
    const downloading = this.#downloading;
    if (downloading) {
      return downloading.then(
        () => this.#ensure(),
        () => this.#ensure(),
      );
    }
    if (this.#session) return Promise.resolve(this.#session);
    if (this.#gaveUp) return Promise.reject(new AgentProblemError(this.#status.problem ?? problem("stopped")));
    this.#starting ??= this.#launch().finally(() => {
      this.#starting = null;
    });
    return this.#starting;
  }

  async #launch(): Promise<Session> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#launchOnce();
      } catch (error) {
        if (!(error instanceof StateRaceError) || attempt >= STARTUP_RETRIES) {
          throw error instanceof StateRaceError ? error.cause : error;
        }
        this.#log("Codex could not open its state, as when another Codex starts; Arcue tries again.");
      }
    }
  }

  async #launchOnce(): Promise<Session> {
    this.#update({ state: "starting", problem: null });
    let process: AgentProcess;
    try {
      process = await this.#options.start({ ownSignIn: this.#ownSignIn });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof AgentStartError && error.reason === "missing") {
        this.#update({ state: "missing", version: null, problem: null });
        throw new AgentProblemError(problem("other", message));
      }
      const reason = problem("other", message);
      this.#update({ state: "failed", problem: reason });
      throw new AgentProblemError(reason);
    }
    const clock = this.#options.clock;
    const session: Session = {
      rpc: new JsonRpcConnection(process.channel, clock, {
        onMalformed: (line, reason) => this.#log(`Codex wrote ${reason}: ${line}`),
        onLostNotification: (method) => this.#lost(session, method),
      }),
      threads: new Map(),
      startingTools: new Set(),
      resuming: new Map(),
      closed: null,
      active: clock.monotonicMs(),
      cancelIdleCheck: () => undefined,
    };
    session.rpc.onNotification((method, params) => this.#onNotification(session, method, params));
    session.rpc.handleRequests((method, params, id) => this.#onRequest(session, method, params, String(id)));
    session.rpc.onClose((closed) => this.#onClose(session, closed));
    if (this.#disposed) {
      session.rpc.close();
      throw new AgentProblemError(problem("stopped"));
    }
    try {
      const result = await session.rpc.request(
        "initialize",
        {
          clientInfo: { name: "arcue", title: "Arcue", version: this.#options.clientVersion },
          capabilities: { experimentalApi: false, optOutNotificationMethods: UNREAD_NOTIFICATIONS },
        },
        { timeoutMs: INITIALIZE_TIMEOUT_MS },
      );
      const initialized = initializeResult.parse(result);
      const version = versionOf(initialized.userAgent);
      session.windows = initialized.platformOs === "windows";
      if (version !== null && olderThan(version, MINIMUM_CODEX_VERSION)) {
        throw new AgentProblemError(
          problem("outdated", `Arcue needs Codex ${MINIMUM_CODEX_VERSION} or later. Update Codex to chat.`),
        );
      }
      session.rpc.notify("initialized");
      await this.#addSkills(session);
      if (this.#disposed) throw new AgentProblemError(problem("stopped"));
      this.#session = session;
      this.#update({ version, bundled: process.bundled ?? false });
      await this.#readAccount(session);
      if (this.#disposed) throw new AgentProblemError(problem("stopped"));
    } catch (error) {
      if (this.#session === session) this.#session = null;
      session.rpc.close();
      if (this.#disposed) {
        this.#update({ state: "stopped", problem: null });
        throw new AgentProblemError(problem("stopped"));
      }
      const stderr = session.closed?.stderr ?? (await settled(session.rpc)) ?? "";
      if (STATE_RACE.test(stderr)) throw new StateRaceError(error);
      const reason = TOO_OLD.test(stderr) ? problem("outdated") : requestProblem(error);
      const outdated = reason.code === "outdated" || reason.code === "incompatible";
      this.#update({ state: outdated ? "outdated" : "failed", problem: reason });
      throw new AgentProblemError(reason);
    }
    this.#watchIdle(session);
    if (this.#status.state === "ready") void this.#readLimits(session);
    void this.#readWindowsSandbox(session);
    return session;
  }

  /**
   * Asks Codex whether its Windows sandbox needs setting up, on Windows only: when it is off or needs Windows to allow
   * it. A Codex that can't say needs nothing from the person.
   */
  async #readWindowsSandbox(session: Session): Promise<void> {
    if (!session.windows || session.windowsSetup || session.windowsSetUp) return;
    const status = await this.#windowsReadiness(session);
    if (status === null || this.#session !== session || session.windowsSetup) return;
    const needed = (status === "updateRequired" || status === "notConfigured") && !this.#windowsSkipped;
    this.#update({ windowsSandbox: needed ? "needed" : null });
  }

  async #windowsReadiness(session: Session): Promise<string | null> {
    try {
      const { status } = windowsSandboxReadiness.parse(
        await session.rpc.request("windowsSandbox/readiness", undefined, { timeoutMs: PROBE_TIMEOUT_MS }),
      );
      this.#log(`Codex's Windows sandbox: ${status}`);
      return status;
    } catch (error) {
      this.#log(`Codex didn't say whether its Windows sandbox is ready: ${String(error)}`);
      return null;
    }
  }

  /** Gives Codex Arcue's skill folders. A Codex that doesn't take them still chats, only without them. */
  async #addSkills(session: Session): Promise<void> {
    const folders = this.#options.skillFolders ?? [];
    if (folders.length === 0) return;
    try {
      await session.rpc.request("skills/extraRoots/set", { extraRoots: folders }, { timeoutMs: PROBE_TIMEOUT_MS });
    } catch (error) {
      this.#log(`Codex didn't take Arcue's skills: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Ends Codex once no turn ran and nothing was said for `IDLE_STOP_MS`; the next call starts it again. */
  #watchIdle(session: Session): void {
    const check = () => {
      if (this.#session !== session) return;
      const busy =
        this.#signingIn ||
        session.windowsSetup === true ||
        [...session.threads.values()].some((thread) => thread.running);
      const now = this.#options.clock.monotonicMs();
      if (busy) session.active = now;
      if (now - session.active >= IDLE_STOP_MS) {
        this.#log("Codex was idle, so Arcue stops it until it is needed.");
        this.#end(session, null);
        return;
      }
      session.cancelIdleCheck = this.#options.clock.setTimer(IDLE_CHECK_MS, check);
    };
    session.cancelIdleCheck = this.#options.clock.setTimer(IDLE_CHECK_MS, check);
  }

  /** A notification too long to read: one that ends or starts a turn leaves its state unknown, so Codex restarts. */
  #lost(session: Session, method: string): void {
    this.#log(`Codex sent a "${method}" too long to read.`);
    if (method.startsWith("turn/") && this.#session === session) {
      this.#end(session, problem("stopped", "Codex sent more than Arcue could read, so Arcue started it again."));
    }
  }

  /**
   * Reads who is signed in, and the models once Codex is ready: another account or plan can offer other models, so they
   * are read again for it. `refreshToken` makes Codex check the sign-in with OpenAI, as after a refused request.
   */
  async #readAccount(session: Session, refreshToken = false): Promise<void> {
    const read = ++this.#accountReads;
    let result: ReturnType<typeof accountReadResult.parse>;
    try {
      result = accountReadResult.parse(await session.rpc.request("account/read", { refreshToken }));
    } catch (error) {
      throw new AgentProblemError(requestProblem(error));
    }
    if (this.#session !== session || read < this.#accountAnswered) return;
    this.#accountAnswered = read;
    const before = this.#status.account;
    this.#requiresAuth = result.requiresOpenaiAuth !== false;
    const { account } = result;
    const label = account ? (account.email ?? ACCOUNT_LABELS[account.type] ?? null) : null;
    if (account && this.#signingIn && label === this.#signingInOver) {
      this.#update({ state: "signing-in", account: { label, plan: account.planType ?? null } });
    } else if (account) {
      this.#signingIn = false;
      this.#signingInOver = null;
      this.#loginId = null;
      this.#update({
        state: "ready",
        account: { label, plan: account.planType ?? null },
        problem: null,
      });
    } else if (!this.#requiresAuth) {
      this.#update({ state: "ready", account: null, problem: null });
    } else {
      this.#update({ state: this.#signingIn ? "signing-in" : "signed-out", account: null, usage: null });
    }
    const after = this.#status.account;
    if (before?.label !== after?.label || before?.plan !== after?.plan) {
      session.modelsRead = null;
      this.#update({ models: [] });
    }
    if (this.#status.state === "ready") void this.#readModels(session);
  }

  async #readLimits(session: Session): Promise<void> {
    try {
      const result = rateLimitsResult.parse(await session.rpc.request("account/rateLimits/read"));
      if (this.#session !== session) return;
      const limits = result.rateLimitsByLimitId?.codex ?? result.rateLimits;
      this.#limits = limits;
      this.#update({ usage: usageOf(limits) });
    } catch (error) {
      this.#log(`Codex did not report its usage: ${String(error)}`);
    }
  }

  /**
   * Reads the models Codex offers, once per program and account; an empty list leaves the choice to Codex. A model and
   * effort the person set in Codex's own settings are the defaults, as in Codex's other apps.
   */
  async #readModels(session: Session): Promise<void> {
    if (session.modelsRead) return;
    const read = Symbol("models");
    session.modelsRead = read;
    try {
      const [listed, settings] = await Promise.all([
        session.rpc.request("model/list", { limit: MODEL_LIMIT }),
        this.#readCodexSettings(session),
      ]);
      const result = modelListResult.parse(listed);
      if (this.#session !== session || session.modelsRead !== read) return;
      const ownDefault = settings?.model ?? null;
      const models: AgentModel[] = result.data
        .filter((model) => model.hidden !== true || model.model === ownDefault)
        .map((model) => {
          const efforts = model.supportedReasoningEfforts.map((effort) => ({
            id: effort.reasoningEffort,
            name: effortName(effort.reasoningEffort),
          }));
          const effort = settings?.model_reasoning_effort;
          return {
            id: model.model,
            name: model.displayName ?? model.model,
            isDefault: ownDefault === null ? model.isDefault === true : model.model === ownDefault,
            efforts,
            defaultEffort: efforts.some((offered) => offered.id === effort)
              ? (effort ?? null)
              : (model.defaultReasoningEffort ?? null),
            ...(model.inputModalities ? { images: model.inputModalities.includes("image") } : {}),
          };
        });
      if (ownDefault !== null && !models.some((model) => model.id === ownDefault)) {
        models.unshift({ id: ownDefault, name: ownDefault, isDefault: true, efforts: [], defaultEffort: null });
      }
      this.#update({ models });
    } catch (error) {
      if (session.modelsRead === read) session.modelsRead = null;
      this.#log(`Codex did not list its models: ${String(error)}`);
    }
  }

  /** The model and effort in Codex's own settings, or null when Codex can't say. */
  async #readCodexSettings(session: Session): Promise<CodexSettings | null> {
    try {
      return configReadResult.parse(await session.rpc.request("config/read", {})).config;
    } catch (error) {
      this.#log(`Codex did not read its settings: ${String(error)}`);
      return null;
    }
  }

  #onNotification(session: Session, method: string, params: unknown): void {
    if (this.#session !== session) return;
    session.active = this.#options.clock.monotonicMs();
    switch (method) {
      case "account/login/completed": {
        const parsed = loginCompleted.safeParse(params);
        if (!parsed.success) {
          this.#log(`Arcue could not read "${method}": ${parsed.error.message}`);
          return;
        }
        const { loginId, success, error } = parsed.data;
        const current = this.#signingIn && (!loginId || !this.#loginId || loginId === this.#loginId);
        if (!current) {
          void this.#refresh(session);
          return;
        }
        this.#signingIn = false;
        this.#loginId = null;
        if (!success) this.#update({ problem: error ? problem("signed-out", error) : null });
        void this.#refresh(session);
        return;
      }
      case "account/updated":
        void this.#refresh(session);
        return;
      case "account/rateLimits/updated": {
        const parsed = rateLimitSnapshot.safeParse((params as { rateLimits?: unknown } | null)?.rateLimits);
        if (!parsed.success) return;
        const limitId = parsed.data.limitId;
        if (limitId !== null && limitId !== undefined && limitId !== "codex") return;
        const limits: RateLimitSnapshot = {
          ...this.#limits,
          ...parsed.data,
          primary: parsed.data.primary ?? this.#limits?.primary ?? null,
          secondary: parsed.data.secondary ?? this.#limits?.secondary ?? null,
        };
        this.#limits = limits;
        this.#update({ usage: usageOf(limits) });
        return;
      }
      case "thread/closed":
      case "thread/archived":
      case "thread/deleted": {
        const scoped = threadScoped.safeParse(params);
        const thread = scoped.success ? session.threads.get(scoped.data.threadId) : undefined;
        if (!thread) return;
        session.threads.delete(thread.id);
        thread.lost(problem("stopped", "Codex closed this conversation."));
        return;
      }
      case "windowsSandbox/setupCompleted": {
        const parsed = windowsSandboxSetupCompleted.safeParse(params);
        const succeeded = parsed.success && parsed.data.success;
        this.#log(
          succeeded
            ? "Codex set up its Windows sandbox."
            : `Codex's Windows sandbox setup failed: ${parsed.success ? (parsed.data.error ?? "no reason given") : "unreadable"}`,
        );
        session.windowsSetup = false;
        if (succeeded) {
          session.windowsSetUp = true;
          this.#update({ windowsSandbox: null });
        } else {
          this.#update({ windowsSandbox: this.#windowsSkipped ? null : "failed" });
        }
        return;
      }
      case "deprecationNotice":
      case "configWarning":
        this.#log(`Codex: ${method} ${JSON.stringify(params).slice(0, 1000)}`);
        return;
      case "mcpServer/startupStatus/updated": {
        const parsed = toolsStatus.safeParse(params);
        if (!parsed.success) return;
        const { name, status, error, threadId } = parsed.data;
        if (status !== "failed" && status !== "ready") return;
        const available = status === "ready";
        if (!available) this.#log(`Codex could not start the tools "${name}": ${error ?? "no reason given"}`);
        const starting = [...session.startingTools].filter((start) => start.name === name);
        if (threadId) {
          const thread = session.threads.get(threadId);
          if (thread?.server?.name === name) thread.setToolsAvailable(available);
          else for (const entry of starting) entry.scoped.set(threadId, available);
          return;
        }
        const matching = [...session.threads.values()].filter((thread) => thread.server?.name === name);
        if (starting.length + matching.length !== 1) return;
        if (starting[0]) starting[0].available = available;
        else matching[0]?.setToolsAvailable(available);
        return;
      }
      default: {
        const scoped = threadScoped.safeParse(params);
        if (scoped.success) session.threads.get(scoped.data.threadId)?.handleNotification(method, params);
      }
    }
  }

  async #refresh(session: Session, refreshToken = false): Promise<void> {
    try {
      await this.#readAccount(session, refreshToken);
      if (this.#status.state === "ready") await this.#readLimits(session);
    } catch (error) {
      this.#log(`Codex did not report its account: ${String(error)}`);
    }
  }

  async #onRequest(session: Session, method: string, params: unknown, id: string): Promise<unknown> {
    session.active = this.#options.clock.monotonicMs();
    const scoped = threadScoped.safeParse(params);
    const thread = scoped.success ? session.threads.get(scoped.data.threadId) : undefined;
    if (thread) return thread.handleRequest(method, params, id);
    if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
      return { decision: "cancel" };
    }
    this.#log(`Codex asked "${method}", which Arcue does not answer.`);
    throw new RpcError(METHOD_NOT_FOUND, `Arcue does not handle "${method}".`);
  }

  #onClose(session: Session, closed: ChannelClosed): void {
    session.closed = closed;
    if (closed.stderr.trim()) this.#log(`Codex ended with code ${closed.code}: ${closed.stderr.trim()}`);
    if (this.#session !== session) return;
    const now = this.#options.clock.monotonicMs();
    this.#crashes = [...this.#crashes.filter((at) => now - at < CRASH_WINDOW_MS), now];
    this.#gaveUp = this.#crashes.length >= CRASH_LIMIT;
    this.#end(
      session,
      this.#gaveUp
        ? problem("stopped", "Codex stopped several times in a row. Restart it to try again.")
        : problem("stopped", "Codex stopped. Arcue starts it again when you send a message."),
    );
  }

  /** Forgets the program: its threads fail, and the next call starts it again. `reason` null when Arcue ended it. */
  #end(session: Session, reason: AgentStatus["problem"]): void {
    session.cancelIdleCheck();
    if (this.#session === session) this.#session = null;
    this.#signingIn = false;
    this.#loginId = null;
    const lost = reason ?? problem("stopped");
    for (const thread of [...session.threads.values()]) thread.lost(lost);
    session.threads.clear();
    session.rpc.close();
    const unfinished = session.windowsSetup === true;
    session.windowsSetup = false;
    this.#update({
      state: this.#gaveUp ? "failed" : "stopped",
      problem: reason,
      ...(unfinished ? { windowsSandbox: this.#windowsSkipped ? null : "needed" } : {}),
    });
  }

  #update(patch: Partial<AgentStatus>): void {
    const next = { ...this.#status, ...patch };
    if (JSON.stringify(next) === JSON.stringify(this.#status)) return;
    this.#status = next;
    for (const listener of [...this.#listeners]) {
      try {
        listener(next);
      } catch (error) {
        this.#log(`An agent status listener failed: ${String(error)}`);
      }
    }
  }

  #log(message: string): void {
    this.#options.log?.(message);
  }
}

/** A launch that failed because Codex could not open its state database, which another starting Codex can hold. */
class StateRaceError extends Error {
  override readonly name = "StateRaceError";
  override readonly cause: unknown;
  constructor(cause: unknown) {
    super("Codex could not open its state.");
    this.cause = cause;
  }
}

/**
 * What a thread's turns build their sandbox on: the policy Codex applied when Arcue asked to change files, or none when
 * Arcue asked to only read. Codex keeps a thread it applied less or more to as it is.
 */
function sandboxOf(asked: ThreadAccess, applied: Readonly<Record<string, unknown>> | null): ThreadSandbox {
  if (asked === "read-only") return { kind: "read" };
  if (applied === null) return { kind: "write", policy: {} };
  return applied.type === "workspaceWrite" ? { kind: "write", policy: applied } : { kind: "fixed" };
}

/** The stderr of a program that is ending, once its channel reports it, or null after a short wait. */
/** An effort's name for people: Codex's own for those it names in its apps, else its id in sentence case. */
function effortName(id: string): string {
  const name = EFFORT_NAMES[id];
  if (name) return name;
  const words = id.replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function settled(rpc: JsonRpcConnection): Promise<string | null> {
  return new Promise((resolve) => {
    let done = false;
    rpc.onClose((closed) => {
      done = true;
      resolve(closed.stderr);
    });
    if (!done) void Promise.resolve().then(() => resolve(null));
  });
}

/**
 * The tools as a thread's config: the server's tools need no approval, since the server only reaches Arcue, and Codex
 * starts it outside the sandbox, where it can reach the running Arcue.
 */
function toolsConfig(tools: ToolServer, cwd: string): Record<string, unknown> {
  return {
    mcp_servers: {
      [tools.name]: {
        command: tools.command,
        args: [...tools.args],
        env: { ...tools.env },
        cwd,
        startup_timeout_sec: TOOLS_START_SECONDS,
        tool_timeout_sec: TOOL_CALL_SECONDS,
        default_tools_approval_mode: "approve",
        ...(tools.hidden.length > 0 ? { disabled_tools: [...tools.hidden] } : {}),
      },
    },
  };
}

function olderThan(version: string, minimum: string): boolean {
  const parts = (text: string) =>
    text
      .split(/[.+-]/)
      .slice(0, 3)
      .map((part) => Number.parseInt(part, 10) || 0);
  const [a, b] = [parts(version), parts(minimum)];
  for (let index = 0; index < 3; index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference < 0;
  }
  return false;
}

/** A folder path in one form for comparing: forward slashes, no `.` or `..` or trailing slash, lower case on Windows. */
function comparable(path: string): string {
  const windows = /^[a-z]:[\\/]/i.test(path) || path.includes("\\");
  const slashed = path.replaceAll("\\", "/");
  const root = /^(?:[a-z]:)?\/?/i.exec(slashed)?.[0] ?? "";
  const segments: string[] = [];
  for (const segment of slashed.slice(root.length).split("/")) {
    if (segment === "..") segments.pop();
    else if (segment !== "" && segment !== ".") segments.push(segment);
  }
  const normalized = `${root}${segments.join("/")}`.replace(/\/$/, "") || "/";
  return windows ? normalized.toLowerCase() : normalized;
}

/** "0.177.4" from a user agent such as "arcue/0.177.4 (Ubuntu 24.4.0; x86_64) linux (arcue; 0.2.0)". */
function versionOf(userAgent: string | null | undefined): string | null {
  return /^[^/\s]+\/(\d+\.\d+\.\d+[\w.+-]*)/.exec(userAgent ?? "")?.[1] ?? null;
}

/** Codex gives reset times in seconds since the epoch; Arcue uses milliseconds. */
function milliseconds(time: number | null | undefined): number | null {
  if (time === null || time === undefined) return null;
  return time < 1e12 ? time * 1000 : time;
}

function usageOf(limits: RateLimitSnapshot): AgentUsage | null {
  const windows = [limits.primary, limits.secondary]
    .filter((window) => window !== null && window !== undefined)
    .map((window) => ({
      minutes: window.windowDurationMins ?? null,
      usedPercent: window.usedPercent,
      resetsAt: milliseconds(window.resetsAt),
    }))
    .sort((a, b) => (a.minutes ?? Number.POSITIVE_INFINITY) - (b.minutes ?? Number.POSITIVE_INFINITY));
  return windows.length > 0 ? { windows } : null;
}

/** Whether a sign-in page Codex gives is OpenAI's own, over https, so Arcue may open it. */
function isSignInUrl(text: string): boolean {
  const host = /^https:\/\/([^/?#\s]+)(?:[/?#]\S*)?$/i.exec(text)?.[1]?.toLowerCase();
  if (!host || /[@:\\%]/.test(host)) return false;
  return SIGN_IN_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}
