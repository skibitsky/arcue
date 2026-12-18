import type { AgentProblem, AgentProviderId, AgentStatus, ChatAnswer, ChatItem, Unsubscribe } from "@arcue/protocol";
import type { LineChannel } from "./json-rpc";

/** A running agent program, as a host starts it. Closing the channel ends the program. */
export interface AgentProcess {
  channel: LineChannel;
  /** True when the program is the copy Arcue downloaded, not one installed on the computer. */
  bundled?: boolean;
}

/**
 * Starts an agent's program. With `ownSignIn` it keeps its sign-in in Arcue's data folder, apart from the one its other
 * apps on this computer share. Rejects with `AgentStartError` when it cannot.
 */
export type StartAgentProcess = (options: { ownSignIn: boolean }) => Promise<AgentProcess>;

/**
 * Downloads an agent's program, after which `StartAgentProcess` runs it. Reports the share downloaded, or null while
 * the size is unknown, with the download's size in bytes once known. Rejects with `AgentInstallError`, and stops when
 * the signal aborts.
 */
export type AgentInstaller = (options: {
  progress: (fraction: number | null, bytes?: number) => void;
  signal: AbortSignal;
}) => Promise<void>;

/** The host could not start the agent's program: "missing" when it is not installed. */
export class AgentStartError extends Error {
  override readonly name = "AgentStartError";
  readonly reason: "missing" | "failed";
  constructor(reason: "missing" | "failed", message: string) {
    super(message);
    this.reason = reason;
  }
}

/** Getting an agent's program failed: "network" when it could not be downloaded, "other" for anything else. */
export class AgentInstallError extends Error {
  override readonly name = "AgentInstallError";
  readonly reason: "network" | "other";
  constructor(reason: "network" | "other", message: string) {
    super(message);
    this.reason = reason;
  }
}

/** Something an agent refused or could not do, with words for the person. */
export class AgentProblemError extends Error {
  override readonly name = "AgentProblemError";
  readonly problem: AgentProblem;
  /** A turn may still start for this message after the provider stopped waiting. */
  readonly deliveryUnknown: boolean;
  constructor(problem: AgentProblem, options: { deliveryUnknown?: boolean } = {}) {
    super(problem.message);
    this.problem = problem;
    this.deliveryUnknown = options.deliveryUnknown ?? false;
  }
}

/** What a message gives the agent: text, and images as absolute paths on this computer. */
export interface AgentInput {
  text: string;
  /** Text Arcue adds after the person's own, such as a round's prompt; the chat shows only the person's text. */
  context: string | null;
  images: string[];
  /** An id the agent keeps with the message, so the chat can tell which round it carried when read back. */
  tag: string | null;
  /** A JSON Schema the agent's last message must follow, for workflows that read it. */
  outputSchema?: unknown;
  /** The model for this turn and the ones after it, by an id from `AgentStatus.models`; the agent's own when left out. */
  model?: string;
  /** How hard the model thinks in this turn and the ones after it, by an id from its `efforts`; as before when left out. */
  effort?: string;
  /** Where the agent works from this turn on; where it worked before when left out. `steer` ignores it. */
  folders?: TurnFolders;
}

/** The folder a turn works in, and the folders it may change. */
export interface TurnFolders {
  cwd: string;
  /**
   * "workspace-write" lets the agent change files in `cwd` and `writable`, besides what its own settings let it
   * change, unless the folder is one the agent only reads in; "read-only" changes nothing.
   */
  access: ThreadAccess;
  writable?: readonly string[];
}

/**
 * What happens in a thread. An item replaces the earlier item with its id, so a provider keeps ids unique within the
 * thread across turns and restarts of its program.
 */
export type ThreadEvent =
  | { type: "item"; item: ChatItem }
  | { type: "tools-changed" }
  | { type: "append"; itemId: string; text: string }
  /**
   * A turn started, with the agent's id for it. `late` names the message, by its tag, whose start the agent answered too
   * late: this turn is the one it started for it after all.
   */
  | { type: "turn-started"; turn: string; late?: string }
  /** The agent retries something, such as reconnecting to its service; null once it goes on. */
  | { type: "retrying"; message: string | null }
  /** The agent summarized the conversation to make room, so it may no longer have what it was told before. */
  | { type: "compacted" }
  | {
      type: "turn-ended";
      outcome: "completed" | "interrupted" | "failed";
      problem: AgentProblem | null;
      /** Inputs given to the turn with `steer` that the agent never took, to send again as a turn of their own. */
      unsent: AgentInput[];
    };

/** A message read back from the agent, with the tag Arcue gave it. */
export interface HistoryEntry {
  item: ChatItem;
  tag: string | null;
}

/** One conversation with an agent. */
export interface AgentThread {
  readonly tools: ToolServer | null;
  readonly id: string;
  /** True while a turn runs. */
  readonly running: boolean;
  /** The agent's id for the running turn, once it started, or null. */
  readonly turn: string | null;
  /** True once the thread takes nothing more, after `close` or when the agent's program ended. */
  readonly closed: boolean;
  /**
   * What the agent may change in its folder, as the agent applied it to the latest turn, or to the thread before its
   * first turn, which can be less than asked.
   */
  readonly access: ThreadAccess;
  /** The conversation so far, oldest first, up to the last `turns` turns. */
  history(turns: number): Promise<HistoryEntry[]>;
  /** Starts a turn. Rejects with `AgentProblemError` when the agent refuses, or while a turn runs. */
  start(input: AgentInput): Promise<void>;
  /** Adds the input to the running turn. Resolves false when no turn runs or the turn takes no input. */
  steer(input: AgentInput): Promise<boolean>;
  /** Asks the running turn to stop, also one still starting; it ends with "interrupted". */
  interrupt(): Promise<void>;
  /** Answers a pending request item. Returns false when the item asks nothing anymore. */
  answer(itemId: string, answer: ChatAnswer): boolean;
  onEvent(listener: (event: ThreadEvent) => void): Unsubscribe;
  /** Stops listening. A running turn is interrupted. */
  close(): void;
}

/** An MCP server on stdin and stdout whose tools the agent uses without asking, such as Arcue's own. */
export interface ToolServer {
  /** The name the agent knows the server's tools by. */
  name: string;
  command: string;
  args: readonly string[];
  /** What the server's environment holds besides what the agent gives every server. */
  env: Readonly<Record<string, string>>;
  /** Tools the agent doesn't get. */
  hidden: readonly string[];
  /** What each tool did, in words for people, such as "Took a screenshot", by tool name. */
  titles?: Readonly<Record<string, string>>;
  /** The skill the agent has that says how to work with these tools, by name, such as "arcue-app". */
  guide?: string;
}

/** "workspace-write" lets the agent change files in its folder; "read-only" changes nothing. */
export type ThreadAccess = "read-only" | "workspace-write";

export interface ThreadOptions {
  /** The folder the agent works in. */
  cwd: string;
  access: ThreadAccess;
  /**
   * What happens when the agent wants to do more than `access` allows: "auto" lets the agent's own reviewer decide,
   * "ask" asks the person, and "never" refuses it.
   */
  approvals: "auto" | "ask" | "never";
  /** Instructions for the configuration the agent is actually being given, including retries without tools. */
  instructions(tools: ToolServer | null): string;
  /** A conversation to continue, by the id an earlier `AgentThread` had; a new one starts when it is gone. */
  resume: string | null;
  /** A conversation the agent does not keep, such as a workflow's. */
  ephemeral?: boolean;
  /** Tools the agent gets for this conversation. */
  tools?: ToolServer;
}

/**
 * One kind of agent, such as Codex. The core keeps one per kind and shares it between chats and workflows. A provider
 * starts its program when first needed, starts it again after it ends, and reports every change through `onStatus`.
 */
export interface AgentProvider {
  readonly id: AgentProviderId;
  /** The agent's name for people, such as "ChatGPT". */
  readonly name: string;
  readonly status: AgentStatus;
  onStatus(listener: (status: AgentStatus) => void): Unsubscribe;
  /** Starts the program when it is not running and resolves with where it stands. Never rejects. */
  check(): Promise<AgentStatus>;
  /**
   * Chooses the sign-in the agent uses: Arcue's own, or the one its other apps on this computer share. Ends the running
   * program when the choice changes; the next call starts it with the other sign-in.
   */
  useOwnSignIn(own: boolean): Promise<void>;
  /** Starts a sign-in with the person's plan and resolves with the address to open in a browser. */
  signIn(): Promise<string>;
  cancelSignIn(): Promise<void>;
  signOut(): Promise<void>;
  /**
   * Starts the agent's one-time Windows sandbox setup, in which Windows asks the person to allow it; `status` follows it.
   * Rejects with `AgentProblemError` when the agent could not start it.
   */
  setUpWindowsSandbox(): Promise<void>;
  /** Goes on without the Windows sandbox until Arcue starts again, as when Windows doesn't allow it. */
  skipWindowsSandbox(): void;
  /** Ends the program and starts it again, also after repeated crashes made the provider give up. */
  restart(): Promise<AgentStatus>;
  /**
   * Downloads the program version Arcue supports, as when it is missing or outdated, then starts it. Rejects with
   * `AgentProblemError` when the download fails or the agent cannot be installed here; see `status.installable`.
   */
  install(): Promise<AgentStatus>;
  /** Stops the download `install` started, which then resolves with the agent as it was before, without a problem. */
  cancelInstall(): void;
  /** Rejects with `AgentProblemError` when the agent cannot hold a conversation now. */
  openThread(options: ThreadOptions): Promise<AgentThread>;
  dispose(): void;
}

/**
 * Asks an agent one thing in a conversation it does not keep and resolves with its last message. For work outside
 * chats, such as a workflow that names meshes. The agent only reads unless `access` says otherwise and is never let
 * to ask the person; what it asks is declined. When `until` settles first, the turn stops and the call rejects.
 */
/** Names of an agent's small, quick models, such as GPT Luna or mini models and Claude Haiku. */
const QUICK_MODEL = /\b(luna|mini|nano|haiku|flash|lite)\b/i;

/**
 * The model and effort for a small background ask, such as naming a chat: the agent's quickest model with low effort,
 * else its default model with low effort, as far as the agent offers them. Empty leaves both to the agent. With
 * `images`, only a model that may look at images, and null when the agent offers none.
 */
export function quickChoice(status: AgentStatus): { model?: string; effort?: string };
export function quickChoice(status: AgentStatus, needs: { images: true }): { model?: string; effort?: string } | null;
export function quickChoice(
  status: AgentStatus,
  needs: { images?: boolean } = {},
): { model?: string; effort?: string } | null {
  const models = needs.images ? status.models.filter((candidate) => candidate.images !== false) : status.models;
  if (models.length === 0 && status.models.length > 0) return null;
  const model =
    models.find((candidate) => QUICK_MODEL.test(candidate.id.replaceAll(/[-_.]/g, " "))) ??
    models.find((candidate) => candidate.isDefault) ??
    (needs.images ? models[0] : undefined);
  if (!model) return {};
  const effort = ["low", "minimal"].find((id) => model.efforts.some((offered) => offered.id === id));
  return { model: model.id, ...(effort ? { effort } : {}) };
}

export async function askOnce(
  provider: AgentProvider,
  options: {
    cwd: string;
    instructions: string;
    prompt: string;
    access?: ThreadAccess;
    outputSchema?: unknown;
    until?: Promise<unknown>;
    /** The model and effort to ask with, such as `quickChoice` gives; the agent's own when left out. */
    model?: string;
    effort?: string;
    /** Images the agent looks at with the prompt, as absolute paths on this computer. */
    images?: readonly string[];
  },
): Promise<string> {
  const cancelled = options.until?.then(
    () => "cancelled" as const,
    () => "cancelled" as const,
  );
  const unlessCancelled = <T>(work: Promise<T>): Promise<T | "cancelled"> =>
    cancelled ? Promise.race([cancelled, work]) : work;
  const stopped = () => new AgentProblemError({ code: "stopped", message: "The agent was stopped.", resetsAt: null });
  const opening = provider.openThread({
    cwd: options.cwd,
    access: options.access ?? "read-only",
    approvals: "never",
    instructions: () => options.instructions,
    resume: null,
    ephemeral: true,
  });
  const thread = await unlessCancelled(opening);
  if (thread === "cancelled") {
    void opening.then(
      (opened) => opened.close(),
      () => undefined,
    );
    throw stopped();
  }
  try {
    const texts = new Map<string, string>();
    let last: string | null = null;
    const ended = new Promise<Extract<ThreadEvent, { type: "turn-ended" }>>((resolve) => {
      thread.onEvent((event) => {
        if (event.type === "item" && event.item.kind === "agent") {
          texts.set(event.item.id, event.item.text);
          last = event.item.id;
        } else if (event.type === "item" && event.item.kind === "request" && event.item.state === "pending") {
          const answer: ChatAnswer =
            event.item.request === "question"
              ? { type: "answers", answers: {} }
              : { type: "decision", decision: "decline" };
          thread.answer(event.item.id, answer);
        } else if (event.type === "append") {
          texts.set(event.itemId, (texts.get(event.itemId) ?? "") + event.text);
        } else if (event.type === "turn-ended") resolve(event);
      });
    });
    const started = await unlessCancelled(
      thread.start({
        text: options.prompt,
        context: null,
        images: [...(options.images ?? [])],
        tag: null,
        ...(options.outputSchema === undefined ? {} : { outputSchema: options.outputSchema }),
        ...(options.model === undefined ? {} : { model: options.model }),
        ...(options.effort === undefined ? {} : { effort: options.effort }),
      }),
    );
    const end = started === "cancelled" ? started : await unlessCancelled(ended);
    if (end === "cancelled") {
      await thread.interrupt();
      throw stopped();
    }
    if (end.outcome !== "completed") {
      throw new AgentProblemError(end.problem ?? { code: "other", message: "The agent stopped.", resetsAt: null });
    }
    return last === null ? "" : (texts.get(last) ?? "");
  } finally {
    thread.close();
  }
}
