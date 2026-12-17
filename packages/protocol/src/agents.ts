import { z } from "zod";
import { cameraAnchorSchema, indexSchema } from "./anchors";
import { commentIdSchema } from "./assets";

/** The agents Arcue can talk to. Each one runs as its own program on the person's computer. */
export const agentProviderIdSchema = z.enum(["codex"]);

/**
 * Where an agent stands. "stopped" until something needs it, and after it was idle a while; "missing" when its program
 * is not installed; "outdated" when the installed program is too old for Arcue; "installing" while Arcue downloads it.
 */
export const agentStateSchema = z.enum([
  "stopped",
  "starting",
  "missing",
  "outdated",
  "installing",
  "signed-out",
  "signing-in",
  "ready",
  "failed",
]);

/**
 * Why something an agent did failed, in words for the person and a code for the window. "limit" when the plan's usage
 * ran out, "signed-out" when the agent needs a new sign-in, "network" when it could not reach its service,
 * "too-long" when the conversation no longer fits, "incompatible" when the agent's program speaks a protocol Arcue
 * does not understand, "stopped" when the program ended.
 */
export const agentProblemSchema = z.object({
  code: z.enum([
    "limit",
    "signed-out",
    "network",
    "too-long",
    "incompatible",
    "outdated",
    "stopped",
    "refused",
    "other",
  ]),
  message: z.string(),
  /** When a usage limit resets, in milliseconds since the Unix epoch. */
  resetsAt: z.number().nullable().default(null),
});

/** One of a plan's usage windows, such as five hours or a week. */
export const agentUsageWindowSchema = z.object({
  /** How long the window is, in minutes, when the agent says. */
  minutes: z.number().nullable(),
  /** How much of the window the plan has used, 0 to 100. */
  usedPercent: z.number(),
  /** When the window resets, in milliseconds since the Unix epoch. */
  resetsAt: z.number().nullable(),
});

export const agentUsageSchema = z.object({
  /** The plan's windows, shortest first. */
  windows: z.array(agentUsageWindowSchema),
});

/** How hard a model thinks before it answers. */
export const agentEffortSchema = z.object({
  id: z.string().min(1),
  /** Its name for people, such as "Extra high". */
  name: z.string(),
});

/** A model the agent offers the person's plan. */
export const agentModelSchema = z.object({
  id: z.string().min(1),
  /** Its name for people, such as "GPT-5". */
  name: z.string(),
  /** True for the one the agent uses when the person chose none. */
  isDefault: z.boolean(),
  /** The efforts the model offers, least first; empty when the agent did not say. */
  efforts: z.array(agentEffortSchema),
  /** The effort the model uses when the person chose none, by its id. */
  defaultEffort: z.string().nullable(),
  /** Whether the model looks at images; absent when the agent did not say. */
  images: z.boolean().optional(),
});

export const agentStatusSchema = z.object({
  provider: agentProviderIdSchema,
  /** The agent's name for people, such as "ChatGPT". */
  name: z.string(),
  state: agentStateSchema,
  /** The agent program's version, such as "0.177.4", once it ran. */
  version: z.string().nullable(),
  /** Who is signed in, such as an email, and the plan's name. */
  account: z.object({ label: z.string().nullable(), plan: z.string().nullable() }).nullable(),
  usage: agentUsageSchema.nullable(),
  problem: agentProblemSchema.nullable(),
  /** Whether Arcue can download the agent's program itself on this computer, as when it is missing or outdated. */
  installable: z.boolean(),
  /** How much of the program has downloaded while it installs, from 0 to 1; null when the size is not known yet. */
  progress: z.number().min(0).max(1).nullable(),
  /** How many bytes the program's download takes, while it installs and the size is known. */
  downloadBytes: z.number().int().positive().optional(),
  /** True when the running program is the copy Arcue downloaded, not one installed on the computer. */
  bundled: z.boolean(),
  /**
   * True when the agent uses Arcue's own sign-in, kept in Arcue's data folder; false when it uses the one the agent's
   * other apps on this computer share.
   */
  ownSignIn: z.boolean().default(false),
  /**
   * The agent's Windows sandbox, which keeps its commands to the person's folders: "needed" until Windows allowed it,
   * once, "running" while Windows asks, "failed" when that did not finish. Null on other systems, once it is ready, and
   * after the person chose to go on without it.
   */
  windowsSandbox: z.enum(["needed", "running", "failed"]).nullable().default(null),
  /** The models the agent offers, once it ran and said; empty before. */
  models: z.array(agentModelSchema),
});

const itemIdSchema = z.string().min(1);

/** The id of a chat: "chat_" and a lowercase ULID. A window picks it for a new chat, which starts with its first message. */
export const chatIdSchema = z.string().regex(/^chat_[0-9a-hjkmnp-tv-z]{26}$/);

/** Stable within a chat, including before the provider acknowledges the turn. */
export const chatMessageIdSchema = z.string().regex(/^arcue:user:[\w-]{1,64}$/);

/** The model and view at Send. A later report or queued delivery must not change the comparison. */
export const comparisonStartSchema = z.object({
  version: z.string().min(1),
  clip: z.string().min(1).nullable(),
  frame: indexSchema,
  camera: cameraAnchorSchema,
});
export type ComparisonStart = z.output<typeof comparisonStartSchema>;

/**
 * The version of a chat's head and blocks in Arcue's database. A build that adds a chat item kind or a field raises it,
 * so that an older build leaves a newer chat as it is instead of dropping what it can't read.
 */
export const CHAT_FORMAT = 4;

/** What a step did, which picks its icon. */
export const chatStepToolSchema = z.enum(["command", "edit", "search", "tool", "image", "think", "other"]);

export const chatItemSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("user"),
    id: itemIdSchema,
    text: z.string(),
    /** The comments the message carried, in their order in the round. */
    comments: z.array(commentIdSchema),
    /** The review round that carried them, so each shows what it said then. */
    round: z.number().int().positive().optional(),
    /** "steer" when it went into a running turn. */
    delivery: z.enum(["turn", "steer"]),
    /** The agent's id for the turn the message started or went into, for going back to before it. */
    turn: z.string().optional(),
    /** Why the message never reached the agent. It waits until the person tries again or removes it. */
    failed: z.string().optional(),
    /**
     * The permanent key of the model on screen as the person sent the message, whose comments it carried. Absent when
     * no model was on screen.
     */
    asset: z.string().min(1).optional(),
    comparison: comparisonStartSchema.optional(),
  }),
  z.object({ kind: z.literal("agent"), id: itemIdSchema, text: z.string() }),
  /**
   * The chat moved on to a model, by its permanent key and its file name then: the messages after it are about it. The
   * line shows just before the message that brought it, with that message's id and ":model", as `ChatState.model`
   * says. A window hides it when the line before it is on the same model.
   */
  z.object({ kind: z.literal("model"), id: itemIdSchema, asset: z.string().min(1), name: z.string() }),
  z.object({
    kind: z.literal("step"),
    id: itemIdSchema,
    tool: chatStepToolSchema,
    title: z.string(),
    /** What exactly it ran or used, such as a command, for people who look closer. */
    detail: z.string().optional(),
    /** "stopped" when its turn ended before it did. */
    state: z.enum(["running", "done", "failed", "stopped"]),
  }),
  z.object({
    kind: z.literal("request"),
    id: itemIdSchema,
    /**
     * "command" asks to run a command, "edit" to change files, "tool" to use a tool such as an MCP server's, and
     * "question" asks the person to answer.
     */
    request: z.enum(["command", "edit", "tool", "question"]),
    title: z.string(),
    detail: z.string().nullable(),
    /** Whether the person can allow it for the rest of the chat. */
    always: z.boolean().default(true),
    questions: z
      .array(
        z.object({
          id: z.string(),
          question: z.string(),
          options: z.array(z.string()),
          /** Whether the person can write their own answer instead of choosing an option. */
          other: z.boolean().default(false),
          /** Whether the answer should not show on screen, such as a password. */
          secret: z.boolean().default(false),
        }),
      )
      .default([]),
    state: z.enum(["pending", "accepted", "accepted-always", "declined", "answered", "expired"]),
  }),
  /** Where a turn ended, and how long the agent worked in it. */
  z.object({
    kind: z.literal("turn"),
    id: itemIdSchema,
    outcome: z.enum(["completed", "interrupted", "failed"]),
    durationMs: z.number().nonnegative().nullable(),
  }),
  z.object({
    kind: z.literal("notice"),
    id: itemIdSchema,
    tone: z.enum(["info", "warning", "error"]),
    text: z.string(),
    problem: agentProblemSchema.nullable().default(null),
  }),
]);

/** A message that waits for the running turn to end. It takes the queued comments when it goes. */
export const chatQueuedSchema = z.object({
  id: itemIdSchema,
  text: z.string(),
  /** True when the message already carries comments saved as sent, so it can be sent but not removed. */
  held: z.boolean().optional(),
  /** The permanent key of the model the message is about, whose queued comments it takes; absent with no model. */
  asset: z.string().min(1).optional(),
});

/** A model a chat worked on, as the list of chats names it. */
export const chatModelSchema = z.object({
  /** The model's permanent key. */
  asset: z.string().min(1),
  /** The model's file name, such as "Hero.fbx". */
  name: z.string(),
  /** The model's absolute path where Arcue last saw it, which opens it again. */
  path: z.string(),
});

/** "working" while a turn runs, "waiting" while it waits for the person to answer a request. */
export const chatStatusSchema = z.enum(["idle", "working", "waiting"]);

export const chatStateSchema = z.object({
  /** Counts the batches of changes sent so far. A window applies only the changes numbered after the state it holds. */
  version: z.number().int().nonnegative(),
  provider: agentProviderIdSchema,
  status: chatStatusSchema,
  /** When the running turn started, in milliseconds since the Unix epoch. */
  startedAt: z.number().nullable(),
  items: z.array(chatItemSchema),
  queue: z.array(chatQueuedSchema),
  /** True after a stop, until the person sends or resumes: the queue does not start by itself. */
  paused: z.boolean(),
  /** True while the earlier conversation is being read back from the agent. */
  loading: z.boolean(),
  /** What the agent says while it retries, such as reconnecting to its service. */
  retrying: z.string().nullable(),
  /** A short name for the conversation, which the agent gives it after the first message; null until then. */
  title: z.string().nullable().default(null),
  /** Where the conversation before `items` continues, for `chat.earlier`; null when `items` start it. */
  earlier: z.string().nullable().default(null),
  /** Why the chat takes no messages, as a notice in it says: Arcue can't keep this chat. Null when it can. */
  frozen: z.string().nullable().default(null),
  /**
   * The model of the chat's latest model line that stays, where Arcue last saw it: the model its latest message with a
   * model was about, besides messages that failed to send, whose lines move with them. Null before the chat's first
   * message with a model. A message on a model gets a model line when the latest line in `items` is on another model
   * or is the line of a message that failed to send (`<id>:model` for a user item `<id>` with `failed`), which moves or
   * goes with it; with no line in `items`, when it is not on this model. A window hides a line on the same model as the
   * line before it, so a message shows a line when its model differs from the latest line before it.
   */
  model: chatModelSchema.nullable().default(null),
});

/** A chat as the list of chats shows it, without its conversation. */
export const chatSummarySchema = z.object({
  id: chatIdSchema,
  /** The chat's name, the person's or the one the agent gave it; null until it has one. */
  title: z.string().nullable(),
  /** The start of the chat's first message, which the list shows until the chat has a name. */
  preview: z.string(),
  provider: agentProviderIdSchema,
  status: chatStatusSchema,
  /** True when the agent finished, stopped or asked something since a window last showed the chat. */
  unread: z.boolean(),
  /** The models the chat worked on, the latest first. */
  models: z.array(chatModelSchema),
  /** When the chat last changed: a message, the agent's reply or the end of its turn, in milliseconds since the Unix epoch. */
  updatedAt: z.number(),
});

/** One change to a chat, as the core sends them in order. */
export const chatChangeSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("item"), item: chatItemSchema }),
  /** Text that streamed into an agent message. */
  z.object({ type: z.literal("append"), itemId: itemIdSchema, text: z.string() }),
  z.object({ type: z.literal("reset"), state: chatStateSchema }),
  z.object({ type: z.literal("title"), title: z.string() }),
  z.object({
    type: z.literal("state"),
    status: chatStatusSchema,
    startedAt: z.number().nullable(),
    queue: z.array(chatQueuedSchema),
    paused: z.boolean(),
    loading: z.boolean(),
    retrying: z.string().nullable(),
    /** The chat's model, as `ChatState.model`; absent when it didn't change. */
    model: chatModelSchema.nullable().optional(),
  }),
]);

export const chatAnswerSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("decision"), decision: z.enum(["accept", "accept-always", "decline"]) }),
  z.object({ type: z.literal("answers"), answers: z.record(z.string(), z.string()) }),
]);

export type AgentProviderId = z.output<typeof agentProviderIdSchema>;
export type AgentState = z.output<typeof agentStateSchema>;
export type AgentProblem = z.output<typeof agentProblemSchema>;
export type AgentUsageWindow = z.output<typeof agentUsageWindowSchema>;
export type AgentUsage = z.output<typeof agentUsageSchema>;
export type AgentEffort = z.output<typeof agentEffortSchema>;
export type AgentModel = z.output<typeof agentModelSchema>;
export type AgentStatus = z.output<typeof agentStatusSchema>;
export type ChatStepTool = z.output<typeof chatStepToolSchema>;
export type ChatItem = z.output<typeof chatItemSchema>;
export type ChatQueued = z.output<typeof chatQueuedSchema>;
export type ChatStatus = z.output<typeof chatStatusSchema>;
export type ChatState = z.output<typeof chatStateSchema>;
export type ChatChange = z.output<typeof chatChangeSchema>;
export type ChatAnswer = z.output<typeof chatAnswerSchema>;
export type ChatModel = z.output<typeof chatModelSchema>;
export type ChatSummary = z.output<typeof chatSummarySchema>;

/**
 * The model and effort an agent uses: the person's choices while the agent offers them, else its defaults. The effort is
 * one the model offers, else the model's default, so a choice waits while another model is in use.
 */
export function agentChoice(
  status: Pick<AgentStatus, "models">,
  chosen: { model?: string; effort?: string } | undefined,
): { model: AgentModel | null; effort: AgentEffort | null } {
  const model =
    status.models.find((offered) => offered.id === chosen?.model) ??
    status.models.find((offered) => offered.isDefault) ??
    null;
  const effort =
    model?.efforts.find((offered) => offered.id === chosen?.effort) ??
    model?.efforts.find((offered) => offered.id === model.defaultEffort) ??
    null;
  return { model, effort };
}

export const ARCUE_CHAT_HIDDEN_TOOLS: readonly string[] = ["send_round"];

/** How the agent chat names each step that called one of Arcue's own tools, for people who never see tool names. */
export const ARCUE_TOOL_TITLES: Readonly<Record<string, string>> = {
  list_models: "Checked which models are open",
  get_comments: "Read your comments",
  inspect_model: "Looked at the model's details",
  open_model: "Showed the model",
  screenshot: "Took a screenshot",
  resolve_comment: "Resolved a comment",
  reopen_comment: "Reopened a comment",
  send_round: "Sent your comments",
  remember_blender: "Noted where Blender is",
};
