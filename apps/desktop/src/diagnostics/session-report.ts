/**
 * Reads what Arcue's logs and the agent's own records say about a test session and writes a short report that leads
 * with what needs a look: steps that hung or failed, slow turns, windows that didn't answer, slow input and long
 * frames, and errors. Only reads text it is given, so it runs anywhere.
 */

import { deniedBySandbox, type Rollout, readRollout } from "./codex-rollout.ts";

export interface LogLine {
  at: number;
  level: string;
  message: string;
  file: string;
}

export interface ReportInput {
  /** The lines of Arcue's logs: the core's and the main process's. */
  logs: LogLine[];
  /** The agent's own record of each conversation, as JSON lines, by conversation id. */
  rollouts: ReadonlyMap<string, string>;
  /** Only what happened at or after this time counts. */
  since: number;
  /** Formats a time for the report, such as "12:25:19". */
  time(at: number): string;
}

interface Turn {
  asset: string;
  traceId: string;
  ambiguous: boolean;
  sentAt: number;
  firstTextMs: number | null;
  ms: number | null;
  outcome: string | null;
  steps: number;
  failed: number;
  stopped: number;
}

interface Flag {
  at: number;
  weight: number;
  text: string;
}

/** A step this slow is worth a look, and so is a turn this long or a first reply this late. */
const SLOW_STEP_MS = 30_000;
const SLOW_TURN_MS = 180_000;
const SLOW_FIRST_TEXT_MS = 10_000;
/** A message the agent took later than this after the person sent it. */
const SLOW_TAKE_MS = 3000;
const SLOW_INPUT_MS = 200;
const SLOW_CALL_MS = 60_000;

/** Codex's own sessions carry the client's name; the person's other Codex sessions don't belong in the report. */
const ARCUE_ORIGINATOR = "arcue";
const SLOW_REVIEW_MS = 15_000;

/** Reads a log file's lines: `<ISO time> <level> <message>`, with continuation lines kept on the line before. */
export function parseLog(text: string, file: string): LogLine[] {
  const lines: LogLine[] = [];
  for (const raw of text.split("\n")) {
    const match = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) (\w+) (.*)$/.exec(raw);
    const at = match ? Date.parse(match[1] ?? "") : Number.NaN;
    if (match && !Number.isNaN(at)) lines.push({ at, level: match[2] ?? "", message: match[3] ?? "", file });
    else if (raw.trim() !== "" && lines.length > 0) {
      const last = lines[lines.length - 1];
      if (last) last.message += `\n${raw}`;
    }
  }
  return lines;
}

function record(message: string, prefix: string): Record<string, unknown> | null {
  if (!message.startsWith(prefix)) return null;
  try {
    const value: unknown = JSON.parse(message.slice(prefix.length));
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const text = (value: unknown) => (typeof value === "string" ? value : "");
const number = (value: unknown) => (typeof value === "number" ? value : null);

export function seconds(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const total = ms / 1000;
  if (total < 60) return `${total.toFixed(total < 10 ? 1 : 0)} s`;
  const minutes = Math.floor(total / 60);
  return `${minutes} min ${Math.round(total % 60)} s`;
}

function collect(logs: readonly LogLine[], since: number) {
  let first = Infinity;
  let last = -Infinity;
  const flags: Flag[] = [];
  const turns: Turn[] = [];
  const open = new Map<string, Turn[]>();
  const threads = new Set<string>();
  const steps: { at: number; asset: string; ms: number; title: string; detail: string; state: string }[] = [];
  const inputs: { at: number; ms: number; what: string; detail: string }[] = [];
  const frames: { at: number; ms: number; what: string }[] = [];
  const flag = (at: number, weight: number, line: string) => flags.push({ at, weight, text: line });

  for (const line of logs) {
    const chat = record(line.message, "chat-trace ");
    const traceId = text(chat?.traceId);
    const key = traceId ? `turn:${text(chat?.chatId)}:${traceId}` : `legacy:${text(chat?.asset)}`;
    if (line.at < since && !(traceId && open.has(key))) continue;
    first = Math.min(first, line.at);
    last = Math.max(last, line.at);
    if (chat) {
      const asset = text(chat.asset);
      if (typeof chat.thread === "string") threads.add(chat.thread);
      switch (chat.event) {
        case "sent": {
          if (chat.mode !== "turn") break;
          const pending = open.get(key) ?? [];
          const turn: Turn = {
            asset,
            traceId,
            ambiguous: pending.length > 0,
            sentAt: line.at,
            firstTextMs: null,
            ms: null,
            outcome: null,
            steps: 0,
            failed: 0,
            stopped: 0,
          };
          turns.push(turn);
          if (pending[0]) pending[0].ambiguous = true;
          pending.push(turn);
          open.set(key, pending);
          break;
        }
        case "started": {
          const ms = number(chat.afterMs);
          if (ms !== null && ms >= SLOW_TAKE_MS) {
            flag(
              line.at - ms,
              2,
              `${asset}: the message waited ${seconds(ms)} before Codex took it (Codex starting, the chat opening or the round saving).`,
            );
          }
          break;
        }
        case "first-text": {
          const turn = open.get(key)?.[0];
          if (turn && !turn.ambiguous) turn.firstTextMs = number(chat.afterMs);
          break;
        }
        case "step": {
          const ms = number(chat.ms) ?? 0;
          const title = text(chat.title);
          const detail = text(chat.detail);
          const state = text(chat.state);
          const started = line.at - ms;
          steps.push({ at: started, asset, ms, title, detail, state });
          const what = `"${title}"${detail ? ` (${detail.split("\n")[0]?.slice(0, 120)})` : ""}`;
          if (state === "stopped")
            flag(started, 3, `${asset}: ${what} never finished; it ended with its turn after ${seconds(ms)}.`);
          else if (state === "failed") flag(started, 2, `${asset}: ${what} failed after ${seconds(ms)}.`);
          else if (ms >= SLOW_STEP_MS) flag(started, 1, `${asset}: ${what} took ${seconds(ms)}.`);
          break;
        }
        case "request":
          if (chat.state === "pending") flag(line.at, 1, `${asset}: asked the person: ${text(chat.title)}`);
          break;
        case "turn": {
          const pending = open.get(key);
          const turn = pending?.pop();
          if (pending?.length === 0) open.delete(key);
          if (!turn || turn.ambiguous) break;
          turn.ms = number(chat.ms);
          turn.outcome = text(chat.outcome);
          turn.steps = number(chat.steps) ?? 0;
          turn.failed = number(chat.failed) ?? 0;
          turn.stopped = number(chat.stopped) ?? 0;
          if (turn.ms !== null && turn.ms >= SLOW_TURN_MS)
            flag(turn.sentAt, 1, `${asset}: a turn took ${seconds(turn.ms)}.`);
          if (turn.firstTextMs !== null && turn.firstTextMs >= SLOW_FIRST_TEXT_MS) {
            flag(turn.sentAt, 1, `${asset}: the first words came ${seconds(turn.firstTextMs)} after the message.`);
          }
          break;
        }
        case "notice":
          if (chat.tone !== "info") flag(line.at, 2, `${asset}: the chat showed "${text(chat.text)}".`);
          break;
        case "retrying":
          if (chat.text) flag(line.at, 1, `${asset}: the agent lost its service and retried: ${text(chat.text)}`);
          break;
      }
      continue;
    }
    const ui = record(line.message, "ui-trace ");
    if (ui) {
      const ms = number(ui.ms) ?? 0;
      const at = number(ui.at) ?? line.at;
      if (ui.kind === "input")
        inputs.push({ at, ms, what: `${text(ui.name)} on ${text(ui.target)}`, detail: text(ui.detail) });
      else frames.push({ at, ms, what: text(ui.target) });
      continue;
    }
    if (/^The window (failed|answered) /.test(line.message)) {
      flag(line.at, line.message.includes("failed") ? 3 : 1, line.message);
    } else if (line.message.includes("sent a message Arcue can't read")) {
      flag(line.at, 3, line.message);
    } else if (line.level === "error") {
      flag(line.at, 2, `${line.file}: ${line.message.split("\n")[0]}`);
    } else if (/^Codex (could not|refused|did not)|^Codex: configWarning/.test(line.message)) {
      flag(line.at, 1, line.message.split("\n")[0] ?? line.message);
    }
  }

  for (const slow of inputs) {
    if (slow.ms >= SLOW_INPUT_MS)
      flag(slow.at, 1, `UI: ${slow.what} took ${seconds(slow.ms)} to show (${slow.detail}).`);
  }
  const during = frames.filter((frame) =>
    turns.some((turn) => frame.at >= turn.sentAt && frame.at <= turn.sentAt + (turn.ms ?? 0)),
  );
  if (frames.length > 0) {
    const worst = [...frames].sort((a, b) => b.ms - a.ms)[0];
    flag(
      worst?.at ?? 0,
      1,
      `UI: ${frames.length} frames took 100 ms or more, ${during.length} of them while the agent worked; the longest took ${seconds(worst?.ms ?? 0)} (${worst?.what}).`,
    );
  }

  return { first, last, turns, inputs, frames, steps, threads, flags, flag };
}

/** Counts and timings only. Never copy log strings, timestamps, identifiers or agent records into this output. */
export function sessionSignals(logs: readonly LogLine[], since: number) {
  const { turns, inputs, frames } = collect(logs, since);
  const slow = (entries: { ms: number }[]) => ({
    count: entries.length,
    maxMs: entries.reduce((max, entry) => Math.max(max, entry.ms), 0),
  });
  const outcomes = new Set(["completed", "interrupted", "failed", "not sent", "unconfirmed"]);
  return {
    turns: turns.map((turn) => ({
      outcome: turn.ambiguous
        ? "unknown"
        : turn.outcome === null
          ? "unfinished"
          : outcomes.has(turn.outcome)
            ? turn.outcome
            : "unknown",
      firstTextMs: turn.firstTextMs,
      ms: turn.ms,
      steps: turn.steps,
      failed: turn.failed,
      stopped: turn.stopped,
    })),
    slowInputs: slow(inputs),
    slowFrames: slow(frames),
  };
}

export function sessionReport(input: ReportInput): string {
  const {
    first: start,
    last: end,
    turns,
    inputs,
    frames,
    steps,
    threads,
    flags,
    flag,
  } = collect(input.logs, input.since);
  const agent = readAgentRecords(input, threads, turns.length === 0, flag);

  const out: string[] = [];
  const first = Number.isFinite(start) ? start : input.since;
  const last = Math.max(Number.isFinite(end) ? end : input.since, agent.last);
  out.push(`# Session report, ${input.time(first)} to ${input.time(last)}`);
  out.push("", "## Needs a look", "");
  const sorted = merged(flags).sort((a, b) => b.weight - a.weight || a.at - b.at);
  if (sorted.length === 0) out.push("Nothing stood out.");
  for (const entry of sorted) out.push(`- ${input.time(entry.at)} ${entry.text}`);
  out.push("", "## Turns", "");
  if (turns.length === 0 && agent.turns.length === 0) out.push("No messages were sent.");
  if (turns.length === 0) out.push(...agent.turns);
  for (const turn of turns) {
    if (turn.ambiguous) {
      out.push(`- ${input.time(turn.sentAt)} ${turn.asset}: unknown outcome (overlapping turns without distinct IDs)`);
      continue;
    }
    const parts = [
      turn.firstTextMs === null ? "no text" : `first words after ${seconds(turn.firstTextMs)}`,
      turn.ms === null ? "did not end" : `${turn.outcome} in ${seconds(turn.ms)}`,
      `${turn.steps} steps`,
      ...(turn.failed > 0 ? [`${turn.failed} failed`] : []),
      ...(turn.stopped > 0 ? [`${turn.stopped} unfinished`] : []),
    ];
    const id = turn.traceId ? ` [${turn.traceId.slice(-8)}]` : "";
    out.push(`- ${input.time(turn.sentAt)} ${turn.asset}: ${parts.join(", ")}${id}`);
  }
  const slowest = [...steps].sort((a, b) => b.ms - a.ms).slice(0, 8);
  if (slowest.length > 0) {
    out.push("", "## Slowest steps", "");
    for (const step of slowest) {
      out.push(
        `- ${input.time(step.at)} ${seconds(step.ms)} ${step.state}: ${step.title}${step.detail ? ` (${step.detail.split("\n")[0]?.slice(0, 120)})` : ""}`,
      );
    }
  }
  if (inputs.length > 0 || frames.length > 0) {
    out.push("", "## Responsiveness", "");
    out.push(`- ${inputs.length} inputs took 100 ms or more to show; ${frames.length} frames took 100 ms or more.`);
    for (const slow of [...inputs].sort((a, b) => b.ms - a.ms).slice(0, 5)) {
      out.push(`- ${input.time(slow.at)} ${slow.what}: ${seconds(slow.ms)} (${slow.detail})`);
    }
  }
  if (agent.reviews.length > 0) out.push("", "## Requests reviewed for the person", "", ...agent.reviews);
  if (agent.calls.length > 0) out.push("", "## The agent's calls", "", ...agent.calls);
  return `${out.join("\n")}\n`;
}

/** The same line flagged again, such as a tool that fails to start for every turn, shows once with its count. */
function merged(flags: readonly Flag[]): Flag[] {
  const byText = new Map<string, { flag: Flag; count: number }>();
  for (const flag of flags) {
    const seen = byText.get(flag.text);
    if (seen) seen.count += 1;
    else byText.set(flag.text, { flag, count: 1 });
  }
  return [...byText.values()].map(({ flag, count }) =>
    count === 1 ? flag : { ...flag, text: `${flag.text} (${count} times)` },
  );
}

interface AgentRecords {
  turns: string[];
  reviews: string[];
  calls: string[];
  last: number;
}

/**
 * What Codex's own records add: each call the agent made and how it ended, each command with its own start and end,
 * and the reviews of requests it made for the person. Only Arcue's chats count, the ones the log names when it does.
 */
function readAgentRecords(
  input: ReportInput,
  threads: ReadonlySet<string>,
  withTurns: boolean,
  flag: (at: number, weight: number, line: string) => void,
): AgentRecords {
  const records: AgentRecords = { turns: [], reviews: [], calls: [], last: 0 };
  const time = input.time;
  const lines: { at: number; text: string }[] = [];
  for (const [id, text] of input.rollouts) {
    const rollout = readRollout(text, input.since);
    const meta = rollout.meta;
    if (meta?.originator && meta.originator !== ARCUE_ORIGINATOR) continue;
    if (threads.size > 0 && !threads.has(meta?.id ?? id) && !(meta?.parent && threads.has(meta.parent))) continue;
    records.last = Math.max(records.last, lastTime(rollout));
    if (meta?.subagent) {
      for (const turn of rollout.turns) {
        const ms = turn.ms;
        records.reviews.push(`- ${time(turn.start)} ${meta.subagent}: ${ms === null ? "did not end" : seconds(ms)}`);
        if (ms !== null && ms >= SLOW_REVIEW_MS)
          flag(turn.start, 1, `Reviewing a request for the person took ${seconds(ms)}.`);
      }
      continue;
    }
    for (const turn of rollout.turns) {
      if (!withTurns) break;
      const parts = [
        turn.firstTokenMs === null ? "no text" : `first words after ${seconds(turn.firstTokenMs)}`,
        turn.ms === null ? "did not end" : `ended after ${seconds(turn.ms)}`,
      ];
      records.turns.push(`- ${time(turn.start)} Codex's record: ${parts.join(", ")}`);
      if (turn.ms !== null && turn.ms >= SLOW_TURN_MS) flag(turn.start, 1, `A turn took ${seconds(turn.ms)}.`);
      if (turn.firstTokenMs !== null && turn.firstTokenMs >= SLOW_FIRST_TEXT_MS)
        flag(turn.start, 1, `The first words came ${seconds(turn.firstTokenMs)} after the message.`);
    }
    for (const call of rollout.calls) {
      const turnEnd = endOfTurn(rollout, call.start);
      const ms = call.end === null ? null : call.end - call.start;
      if (call.state === "terminated" && ms !== null)
        flag(call.start, 3, `The agent gave up on ${call.what} after ${seconds(ms)}: it never answered.`);
      else if (call.end === null && turnEnd !== null)
        flag(
          call.start,
          3,
          `${call.what} never answered; its turn ended ${seconds(turnEnd - call.start)} after the call.`,
        );
      else if (call.state === "failed") flag(call.start, 2, `${call.what} failed after ${seconds(ms ?? 0)}.`);
      else if (ms !== null && ms >= SLOW_CALL_MS && !call.waited)
        flag(call.start, 1, `${call.what} took ${seconds(ms)}.`);
      const took = ms === null ? "no answer" : call.waited ? `up to ${seconds(ms)}` : seconds(ms);
      const state = call.state === "completed" || call.state === "running" ? "" : ` ${call.state}`;
      lines.push({ at: call.start, text: `${took}${state}: ${call.what}` });
    }
    for (const stall of rollout.stalls) {
      const waited = seconds(stall.ms - stall.commandsMs);
      flag(
        stall.start,
        2,
        `A step took ${seconds(stall.ms)} while its commands ran ${seconds(stall.commandsMs)}: ${waited} went to something else, such as macOS asking whether to open a program Codex runs.`,
      );
    }
    for (const command of rollout.commands) {
      const ms = command.end - command.start;
      const turnEnd = endOfTurn(rollout, command.start);
      const what = firstLine(command.command);
      const past = turnEnd !== null && command.end > turnEnd + 1000 ? command.end - turnEnd : 0;
      if (past > 0) flag(command.start, 2, `A command ran ${seconds(past)} past the end of its turn: ${what}`);
      else if (ms >= SLOW_CALL_MS) flag(command.start, 1, `A command took ${seconds(ms)}: ${what}`);
      if (deniedBySandbox(command)) flag(command.start, 1, `The sandbox stopped part of a command: ${what}`);
      const failed = command.exitCode !== null && command.exitCode !== 0 ? `, exit ${command.exitCode}` : "";
      const late = past > 0 ? `, ${seconds(past)} past its turn` : "";
      lines.push({ at: command.start, text: `${seconds(ms)}${failed}${late}: ${what}` });
    }
  }
  records.calls = lines.sort((a, b) => a.at - b.at).map((line) => `- ${time(line.at)} ${line.text}`);
  return records;
}

function endOfTurn(rollout: Rollout, at: number): number | null {
  return rollout.turns.find((turn) => turn.start <= at && (turn.end === null || turn.end >= at))?.end ?? null;
}

function lastTime(rollout: Rollout): number {
  return Math.max(
    0,
    ...rollout.turns.map((turn) => turn.end ?? turn.start),
    ...rollout.commands.map((command) => command.end),
    ...rollout.calls.map((call) => call.end ?? call.start),
  );
}

function firstLine(command: string): string {
  const line = command.split("\n")[0] ?? "";
  return line.length > 140 || command.includes("\n") ? `${line.slice(0, 140)}…` : line;
}
