import { z } from "zod";

/*
 * The parts of Codex app-server messages Arcue reads. Every object keeps fields Arcue does not know, and every field
 * Arcue can do without is optional, so a newer Codex that adds or drops fields still works.
 */

const id = z.union([z.string(), z.number()]).transform(String);
const optionalText = z.string().nullish();

export const initializeResult = z.looseObject({ userAgent: optionalText, platformOs: optionalText });

export const windowsSandboxReadiness = z.looseObject({ status: z.string() });

export const windowsSandboxSetupStarted = z.looseObject({ started: z.boolean() });

export const windowsSandboxSetupCompleted = z.looseObject({ success: z.boolean(), error: optionalText });

export const accountReadResult = z.looseObject({
  account: z
    .looseObject({ type: z.string(), email: optionalText, planType: optionalText, workspaceName: optionalText })
    .nullish(),
  requiresOpenaiAuth: z.boolean().nullish(),
});

export const loginStartResult = z.looseObject({ loginId: optionalText, authUrl: optionalText });

export const loginCompleted = z.looseObject({ loginId: optionalText, success: z.boolean(), error: optionalText });

const rateLimitWindow = z.looseObject({
  usedPercent: z.number(),
  windowDurationMins: z.number().nullish(),
  resetsAt: z.number().nullish(),
});

export const rateLimitSnapshot = z.looseObject({
  /** Which allowance the snapshot is for: null or "codex" for the plan's own, others for single models. */
  limitId: optionalText,
  primary: rateLimitWindow.nullish(),
  secondary: rateLimitWindow.nullish(),
});
export type RateLimitSnapshot = z.output<typeof rateLimitSnapshot>;

export const rateLimitsResult = z.looseObject({
  rateLimits: rateLimitSnapshot,
  rateLimitsByLimitId: z.record(z.string(), rateLimitSnapshot.nullish()).nullish().catch(null),
});

export const modelListResult = z.looseObject({
  data: z.array(
    z.looseObject({
      model: z.string().min(1),
      displayName: optionalText,
      hidden: z.boolean().optional(),
      isDefault: z.boolean().optional(),
      supportedReasoningEfforts: z.array(z.looseObject({ reasoningEffort: z.string().min(1) })).catch([]),
      defaultReasoningEffort: z.string().min(1).nullish().catch(null),
      inputModalities: z.array(z.string()).optional().catch(undefined),
    }),
  ),
});

/** The person's own Codex settings that Arcue takes as its defaults. */
export const configReadResult = z.looseObject({
  config: z.looseObject({
    model: z.string().min(1).nullish().catch(null),
    model_reasoning_effort: z.string().min(1).nullish().catch(null),
    windows: z
      .looseObject({ sandbox: z.string().nullish().catch(null) })
      .nullish()
      .catch(null),
  }),
});
export type CodexSettings = z.output<typeof configReadResult>["config"];

export const threadResult = z.looseObject({
  thread: z.looseObject({ id: z.string() }),
  sandbox: z.looseObject({ type: z.string() }).nullish().catch(null),
});

export const turnResult = z.looseObject({ turn: z.looseObject({ id: z.string() }) });

export const turnError = z.looseObject({
  message: optionalText,
  codexErrorInfo: z.unknown().optional(),
  additionalDetails: optionalText,
});
export type TurnError = z.output<typeof turnError>;

export const turnStarted = z.looseObject({ threadId: z.string(), turn: z.looseObject({ id: z.string() }) });

export const turnCompleted = z.looseObject({
  threadId: z.string(),
  turn: z.looseObject({
    id: z.string(),
    status: z.string(),
    error: turnError.nullish(),
    durationMs: z.number().nullish().catch(null),
  }),
});

export const rawItem = z.looseObject({ type: z.string(), id: id });
export type RawItem = z.output<typeof rawItem>;

export const itemNotification = z.looseObject({ threadId: z.string(), turnId: optionalText, item: rawItem });

export const agentMessageDelta = z.looseObject({
  threadId: z.string(),
  turnId: optionalText,
  itemId: id,
  delta: z.string(),
});

export const errorNotification = z.looseObject({
  threadId: optionalText,
  turnId: optionalText,
  willRetry: z.boolean().nullish(),
  error: turnError,
});

export const warningNotification = z.looseObject({ threadId: optionalText, message: z.string() });

export const turnsListResult = z.looseObject({
  data: z.array(
    z.looseObject({
      id: z.string(),
      status: z.string().nullish(),
      items: z.array(z.unknown()).nullish(),
      error: turnError.nullish(),
      durationMs: z.number().nullish().catch(null),
      startedAt: z.number().nullish().catch(null),
      completedAt: z.number().nullish().catch(null),
    }),
  ),
});

export const threadScoped = z.looseObject({ threadId: z.string() });

export const toolsStatus = z.looseObject({
  name: z.string(),
  status: z.string(),
  error: optionalText,
  threadId: optionalText,
});

export const commandApproval = z.looseObject({
  threadId: z.string(),
  itemId: optionalText,
  command: optionalText,
  cwd: optionalText,
  reason: optionalText,
});

export const fileChangeApproval = z.looseObject({
  threadId: z.string(),
  itemId: optionalText,
  reason: optionalText,
  grantRoot: optionalText,
});

export const elicitationRequest = z.looseObject({
  threadId: z.string(),
  serverName: optionalText,
  mode: optionalText,
  message: optionalText,
  requestedSchema: z.unknown().optional(),
  _meta: z.unknown().optional(),
});

export const serverRequestResolved = z.looseObject({ threadId: z.string(), requestId: id });

export const userInputRequest = z.looseObject({
  threadId: z.string(),
  questions: z.array(
    z.looseObject({
      id: z.string(),
      header: optionalText,
      question: z.string(),
      isOther: z.boolean().nullish(),
      isSecret: z.boolean().nullish(),
      options: z.array(z.looseObject({ label: z.string() })).nullish(),
    }),
  ),
});
