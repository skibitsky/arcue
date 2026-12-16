/**
 * Reads Codex's own record of a conversation, its rollout file: one JSON line per event. Codex writes tool calls in
 * two shapes. Older versions and plain tools pair `*_begin` and `*_end` events or a `function_call` and its output.
 * In code mode the model runs JavaScript in `exec` cells that call `tools.<name>(…)`: a cell that outlives its
 * first answer says "Script running with cell ID N", and it ends with the `wait` answer for that cell that says it
 * completed or was terminated. Commands report their own start and end in `item_completed` events. Unknown lines are
 * skipped, so a newer Codex at worst reports less.
 */

export interface RolloutMeta {
  id: string;
  parent: string | null;
  originator: string | null;
  /** The kind of helper agent that wrote it, such as "guardian", the reviewer that approves requests for the person. */
  subagent: string | null;
}

export interface RolloutTurn {
  start: number;
  end: number | null;
  ms: number | null;
  firstTokenMs: number | null;
}

export interface RolloutCommand {
  start: number;
  end: number;
  command: string;
  exitCode: number | null;
  output: string;
}

/**
 * Whether Codex took the command's failure for its sandbox's refusal. Its records carry no flag for that: Codex
 * decides it only for a command that exited with an error, from these phrases in its output, and then returns the
 * output as it would for any failure. A command that exits 0 was never refused, whatever it printed.
 */
export function deniedBySandbox(command: Pick<RolloutCommand, "exitCode" | "output">): boolean {
  return command.exitCode !== null && command.exitCode !== 0 && SANDBOX_DENIAL.test(command.output);
}

const SANDBOX_DENIAL =
  /operation not permitted|permission denied|read-only file system|seccomp|sandbox|landlock|failed to write file/i;

/** A tool call the agent made: an `exec` cell's tools, or a plain call. */
export interface RolloutCall {
  start: number;
  end: number | null;
  what: string;
  state: "completed" | "terminated" | "failed" | "running";
  /** The end came with a later `wait`, so it is when the agent next looked: the call may have ended before. */
  waited?: boolean;
}

/** An `exec` cell that ran only commands and took far longer than they did, as when macOS held a program Codex runs. */
export interface RolloutStall {
  start: number;
  ms: number;
  commandsMs: number;
}

export interface Rollout {
  meta: RolloutMeta | null;
  turns: RolloutTurn[];
  commands: RolloutCommand[];
  calls: RolloutCall[];
  stalls: RolloutStall[];
}

/** A cell this much longer than its commands, and at least twice as long, waited on something else. */
const STALL_MS = 5000;

interface Cell {
  call: RolloutCall;
  /** The tools the cell called, other than commands, which `item_completed` reports themselves. */
  tools: string[];
}

export function readRollout(rollout: string, since: number): Rollout {
  const result: Rollout = { meta: null, turns: [], commands: [], calls: [], stalls: [] };
  const byCallId = new Map<string, Cell | RolloutCall>();
  const cells = new Map<string, Cell>();
  const waits = new Map<string, string>();
  let turn: RolloutTurn | null = null;
  let first: number | null = null;

  for (const raw of rollout.split("\n")) {
    if (raw.trim() === "") continue;
    let entry: { timestamp?: unknown; type?: unknown; payload?: unknown };
    try {
      entry = JSON.parse(raw) as typeof entry;
    } catch {
      continue;
    }
    const payload = object(entry.payload);
    if (entry.type === "session_meta") {
      const source = object(payload.source);
      result.meta = {
        id: text(payload.id),
        parent: text(payload.parent_thread_id) || null,
        originator: text(payload.originator) || null,
        subagent: text(object(source.subagent).other) || (typeof source.subagent === "string" ? source.subagent : null),
      };
      continue;
    }
    const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
    if (Number.isNaN(at) || at < since) continue;
    first ??= at;
    const type = text(payload.type);

    if (type === "task_started" || type === "turn_started") {
      turn = { start: at, end: null, ms: null, firstTokenMs: null };
      result.turns.push(turn);
      continue;
    }
    if (type === "task_complete" || type === "turn_complete" || type === "turn_aborted") {
      if (!turn) {
        const started = number(payload.started_at);
        const previous = result.turns[result.turns.length - 1]?.end ?? null;
        turn = {
          start: started !== null ? started * 1000 : (previous ?? first),
          end: null,
          ms: null,
          firstTokenMs: null,
        };
        result.turns.push(turn);
      }
      turn.end = at;
      turn.ms = number(payload.duration_ms) ?? at - turn.start;
      turn.firstTokenMs = number(payload.time_to_first_token_ms);
      turn = null;
      continue;
    }
    if (type === "item_completed") {
      const item = object(payload.item);
      if (item.type === "CommandExecution") {
        const start = number(payload.started_at_ms) ?? at;
        const end = number(payload.completed_at_ms) ?? at;
        const command = Array.isArray(item.command) ? item.command.map(String) : [];
        result.commands.push({
          start,
          end,
          command: unwrap(command),
          exitCode: number(item.exit_code),
          output: text(item.aggregated_output),
        });
      }
      continue;
    }

    const id = text(payload.call_id);
    if (id === "") continue;
    if (type === "custom_tool_call" && payload.name === "exec") {
      const tools = cellTools(text(payload.input));
      const cell: Cell = { call: { start: at, end: null, what: tools.join(", "), state: "running" }, tools };
      byCallId.set(id, cell);
      continue;
    }
    if (type === "function_call" && payload.name === "wait") {
      const cellId = text(object(parse(text(payload.arguments))).cell_id);
      if (cellId) waits.set(id, cellId);
      continue;
    }
    if (type === "custom_tool_call_output" || type === "function_call_output") {
      const said = outputText(payload.output);
      const waited = waits.get(id);
      const target = waited !== undefined ? cells.get(waited) : byCallId.get(id);
      if (target === undefined) continue;
      if (!("tools" in target)) {
        target.end = at;
        if (failed(said)) target.state = "failed";
        else target.state = "completed";
        continue;
      }
      const running = /^Script running with cell ID (\S+)/.exec(said);
      if (running?.[1]) {
        cells.set(running[1], target);
        continue;
      }
      const state = /^Script (completed|terminated|failed)/.exec(said)?.[1];
      if (state === "completed" || state === "terminated" || state === "failed") {
        target.call.end = at;
        target.call.state = state;
        if (waited !== undefined && state === "completed") target.call.waited = true;
      }
      continue;
    }
    if (/_begin$/.test(type) || type === "function_call" || type === "custom_tool_call") {
      if (!byCallId.has(id)) byCallId.set(id, { start: at, end: null, what: describe(payload), state: "running" });
    } else if (/_end$/.test(type)) {
      const call = byCallId.get(id);
      if (call && !("tools" in call)) {
        call.end = at;
        call.state = failedEnd(payload) ? "failed" : "completed";
      }
    }
  }

  for (const entry of byCallId.values()) {
    if (!("tools" in entry)) {
      if (!entry.what.startsWith("exec_command") && !entry.what.startsWith("shell")) result.calls.push(entry);
    } else if (entry.tools.length > 0) result.calls.push(entry.call);
    else {
      const stall = stallOf(entry.call, result.commands);
      if (stall) result.stalls.push(stall);
    }
  }
  result.calls.sort((a, b) => a.start - b.start);
  return result;
}

/** How long a cell of only commands waited on something else, when that is long; its commands' time counts once. */
function stallOf(call: RolloutCall, commands: readonly RolloutCommand[]): RolloutStall | null {
  if (call.end === null || call.waited || call.state !== "completed") return null;
  const end = call.end;
  const inside = commands
    .filter((command) => command.start >= call.start && command.end <= end)
    .sort((a, b) => a.start - b.start);
  if (inside.length === 0) return null;
  let commandsMs = 0;
  let reached = call.start;
  for (const command of inside) {
    const from = Math.max(reached, command.start);
    if (command.end > from) commandsMs += command.end - from;
    reached = Math.max(reached, command.end);
  }
  const ms = end - call.start;
  return ms - commandsMs >= STALL_MS && ms >= commandsMs * 2 ? { start: call.start, ms, commandsMs } : null;
}

/** The tools an `exec` cell calls, as `server.tool` for MCP tools, leaving out commands and polling. */
function cellTools(input: string): string[] {
  const names = new Set<string>();
  for (const match of input.matchAll(/\btools\.([A-Za-z0-9_]+)\s*\(/g)) {
    const name = match[1] ?? "";
    if (COMMAND_TOOLS.has(name)) continue;
    const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
    names.add(mcp ? `${mcp[1]}.${mcp[2]}` : name);
  }
  return [...names];
}

const COMMAND_TOOLS = new Set(["exec_command", "write_stdin", "shell", "apply_patch", "view_image"]);

function unwrap(command: readonly string[]): string {
  const [program, flag, script] = command;
  if (command.length === 3 && program && /(^|\/)(ba|z)?sh$/.test(program) && /^-l?c$/.test(flag ?? ""))
    return script ?? "";
  return command.join(" ");
}

function describe(payload: Record<string, unknown>): string {
  const invocation = object(payload.invocation);
  if (invocation.server !== undefined) return `${text(invocation.server)}.${text(invocation.tool)}`;
  const command = payload.command;
  if (Array.isArray(command)) return unwrap(command.map(String));
  if (typeof command === "string") return command;
  const name = text(payload.name);
  const args = text(payload.arguments) || text(payload.input);
  return `${name || text(payload.type)}${args ? ` ${args.replace(/\s+/g, " ").slice(0, 160)}` : ""}`;
}

function failed(output: string): boolean {
  return /^Script failed|timed out|Operation not permitted|EPERM/i.test(output);
}

function failedEnd(payload: Record<string, unknown>): boolean {
  const exit = payload.exit_code;
  if (typeof exit === "number" && exit !== 0) return true;
  const result = payload.result;
  if (typeof result === "object" && result !== null && "Err" in result) return true;
  return failed(JSON.stringify(payload.output ?? ""));
}

function outputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    const first = output.find((part) => typeof object(part).text === "string");
    return text(object(first).text);
  }
  return text(object(output).content);
}

function parse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

const text = (value: unknown) => (typeof value === "string" ? value : "");
const number = (value: unknown) => (typeof value === "number" ? value : null);
