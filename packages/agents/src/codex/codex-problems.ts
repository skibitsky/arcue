import type { AgentProblem, AgentUsage } from "@arcue/protocol";
import { ChannelClosedError, RpcError, RpcTimeoutError } from "../json-rpc";
import { AgentProblemError } from "../provider";
import type { TurnError } from "./codex-messages";

type Code = AgentProblem["code"];

const LIMIT = new Set([
  "usageLimitExceeded",
  "sessionBudgetExceeded",
  "apiKeySpendLimitExceeded",
  "projectSpendLimitExceeded",
  "organizationSpendLimitExceeded",
  "rateLimitExceeded",
]);
const NETWORK = new Set([
  "serverOverloaded",
  "internalServerError",
  "flexUnavailable",
  "policyCapacityUnavailable",
  "httpConnectionFailed",
  "responseStreamConnectionFailed",
  "responseStreamDisconnected",
  "responseTooManyFailedAttempts",
]);
const REFUSED = new Set([
  "cyberPolicy",
  "bioPolicy",
  "misalignmentPolicyViolation",
  "tooManyDenials",
  "inferenceHookDenied",
]);

const FALLBACK: Record<Code, string> = {
  limit: "You've reached your ChatGPT usage limit.",
  "signed-out": "Sign in to ChatGPT again.",
  network: "Couldn't reach OpenAI. Check your connection.",
  "too-long": "This conversation is too long for ChatGPT.",
  incompatible: "Arcue doesn't understand this version of ChatGPT.",
  outdated: "This version of ChatGPT is too old for Arcue. Update it.",
  stopped: "ChatGPT stopped.",
  refused: "ChatGPT declined this request.",
  other: "ChatGPT couldn't finish.",
};

const MESSAGE_CHARS = 600;

/** The kind of an error Codex reports: a name such as "usageLimitExceeded", or the key of an object such as `{ httpConnectionFailed: … }`. */
function errorKind(info: unknown): string | null {
  if (typeof info === "string") return info;
  if (typeof info === "object" && info !== null && !Array.isArray(info)) return Object.keys(info)[0] ?? null;
  return null;
}

/** The HTTP status an error such as `{ httpConnectionFailed: { httpStatusCode: 401 } }` carries. */
function httpStatus(info: unknown): number | null {
  if (typeof info !== "object" || info === null || Array.isArray(info)) return null;
  const inner = Object.values(info)[0];
  if (typeof inner !== "object" || inner === null) return null;
  const status = (inner as { httpStatusCode?: unknown }).httpStatusCode;
  return typeof status === "number" ? status : null;
}

function codeOfInfo(info: unknown): Code {
  const status = httpStatus(info);
  if (status === 401 || status === 403) return "signed-out";
  if (status === 429) return "limit";
  return codeOf(errorKind(info));
}

function codeOf(kind: string | null): Code {
  if (kind === null) return "other";
  if (LIMIT.has(kind)) return "limit";
  if (NETWORK.has(kind)) return "network";
  if (REFUSED.has(kind)) return "refused";
  if (kind === "contextWindowExceeded") return "too-long";
  if (kind === "unauthorized") return "signed-out";
  return "other";
}

export function problem(code: Code, message?: string | null, resetsAt: number | null = null): AgentProblem {
  const text = message?.trim() ? message.trim() : FALLBACK[code];
  return {
    code,
    message: text.length > MESSAGE_CHARS ? `${text.slice(0, MESSAGE_CHARS - 1)}…` : text,
    resetsAt,
  };
}

/** Why a turn failed, from the error Codex gave. A usage limit carries when it resets, from the latest usage. */
export function turnProblem(error: TurnError | null | undefined, usage: AgentUsage | null): AgentProblem {
  const code = codeOfInfo(error?.codexErrorInfo);
  const message = code === "too-long" ? null : error?.message;
  return problem(code, message, code === "limit" ? limitResetsAt(usage) : null);
}

/**
 * Why a request to Codex failed. Codex answers a method it does not know with "unknown variant" and the method's
 * name, which means it is older than Arcue expects; the same words about a value, or a reply Arcue cannot read, mean
 * it changed in a way Arcue does not know.
 */
export function requestProblem(error: unknown): AgentProblem {
  if (error instanceof AgentProblemError) return error.problem;
  if (error instanceof ChannelClosedError) return problem("stopped");
  if (error instanceof RpcTimeoutError) return problem("other", "ChatGPT didn't answer in time.");
  if (error instanceof RpcError) {
    const unknown = /unknown variant `([^`]*)`/i.exec(error.message);
    if (unknown) return unknown[1]?.includes("/") ? problem("outdated") : problem("incompatible");
    const data = typeof error.data === "object" && error.data !== null ? (error.data as Record<string, unknown>) : {};
    return problem(codeOfInfo(data.codexErrorInfo), error.message);
  }
  if (error instanceof Error && error.name === "ZodError") return problem("incompatible");
  return problem("other", error instanceof Error ? error.message : null);
}

/** When the window that ran out resets, the latest when several did, or null when no window shows as used up. */
function limitResetsAt(usage: AgentUsage | null): number | null {
  let latest: number | null = null;
  for (const window of usage?.windows ?? []) {
    if (window.usedPercent >= 100 && window.resetsAt !== null && (latest === null || window.resetsAt > latest)) {
      latest = window.resetsAt;
    }
  }
  return latest;
}
