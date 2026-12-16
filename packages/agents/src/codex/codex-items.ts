import type { ChatItem, ChatStepTool } from "@arcue/protocol";
import { z } from "zod";
import type { RawItem } from "./codex-messages";

/** What each tool of a tool server did, in words for people, by server and tool name. */
export type ToolTitles = Readonly<Record<string, Readonly<Record<string, string>>>>;

const CONTEXT_OPEN = "<arcue-review>\n";
const CONTEXT_CLOSE = "\n</arcue-review>";

/**
 * Wraps the text Arcue adds to a message, so reading the conversation back can leave it out. A closing tag inside the
 * text is escaped, so nothing in it, such as a name from a model file, can end the block early.
 */
export function wrapContext(context: string): string {
  return `${CONTEXT_OPEN}${context.replace(/<\/(arcue-review)/gi, "<\\/$1")}${CONTEXT_CLOSE}`;
}

function isContext(text: string): boolean {
  return text.startsWith(CONTEXT_OPEN) && text.endsWith(CONTEXT_CLOSE);
}

const TITLE_CHARS = 160;

function shorten(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > TITLE_CHARS ? `${line.slice(0, TITLE_CHARS - 1)}…` : line;
}

function fileName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

/** A program's name without its folder or `.exe`, in lowercase: "C:\Tools\Blender.exe" is "blender". */
function programName(path: string): string {
  return fileName(path)
    .toLowerCase()
    .replace(/\.exe$/, "");
}

type StepState = Extract<ChatItem, { kind: "step" }>["state"];

function stepState(status: unknown): StepState {
  if (status === "inProgress" || status === "in_progress") return "running";
  if (status === "failed" || status === "declined") return "failed";
  if (status === "interrupted") return "stopped";
  return "done";
}

const userMessage = z.looseObject({
  content: z.array(z.looseObject({ type: z.string(), text: z.string().optional() })).catch([]),
});
const agentMessage = z.looseObject({ text: z.string().catch("") });
const commandExecution = z.looseObject({
  command: z.string().catch(""),
  status: z.unknown(),
  commandActions: z
    .array(
      z.looseObject({
        type: z.string(),
        name: z.string().nullish(),
        path: z.string().nullish(),
        query: z.string().nullish(),
      }),
    )
    .catch([]),
});
const fileChange = z.looseObject({
  changes: z.array(z.looseObject({ path: z.string(), kind: z.looseObject({ type: z.string() }).nullish() })).catch([]),
  status: z.unknown(),
});
const toolCall = z.looseObject({ server: z.string().nullish(), tool: z.unknown(), status: z.unknown() });
const webSearch = z.looseObject({ query: z.string().nullish() });
const imageView = z.looseObject({ path: z.string().catch("") });
const sleep = z.looseObject({ durationMs: z.number().catch(0) });

function waited(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  return seconds < 90 ? `Waited ${seconds} s` : `Waited ${Math.round(seconds / 60)} min`;
}

/** The files a file change touches, as Codex names them. */
export function changedPaths(item: RawItem): string[] {
  return fileChange.parse(item).changes.map((change) => change.path);
}

/** The id Arcue gave a message it sent, which Codex keeps with the message. */
export function clientIdOf(item: RawItem): string | null {
  return typeof item.clientId === "string" ? item.clientId : null;
}

/** The person's own words in a message Arcue sent, without the context it added. */
export function personText(item: RawItem): string {
  const { content } = userMessage.parse(item);
  return content
    .filter((part) => part.type === "text" && part.text !== undefined && !isContext(part.text))
    .map((part) => part.text ?? "")
    .join("\n\n");
}

function step(id: string, tool: ChatStepTool, title: string, state: StepState, detail?: string | null): ChatItem {
  return {
    kind: "step",
    id,
    tool,
    title: shorten(title),
    ...(detail ? { detail: detail.length > DETAIL_CHARS ? `${detail.slice(0, DETAIL_CHARS - 1)}…` : detail } : {}),
    state,
  };
}

const DETAIL_CHARS = 2000;
/** How much of a script its title reads: enough for any script an agent writes, so a huge one stays quick. */
const TITLE_SCRIPT_CHARS = 65_536;

function commandTitle(item: z.output<typeof commandExecution>, script: string): { tool: ChatStepTool; title: string } {
  const actions = item.commandActions;
  if (actions.length > 0 && actions.every((action) => action.type === "read")) {
    return {
      tool: "search",
      title: `Read ${actions.map((action) => action.name ?? fileName(action.path ?? "")).join(", ")}`,
    };
  }
  const only = actions.length === 1 ? actions[0] : undefined;
  if (only?.type === "search") {
    return { tool: "search", title: only.query ? `Searched for ${only.query}` : "Searched the files" };
  }
  if (only?.type === "listFiles") return { tool: "search", title: "Looked through the files" };
  return { tool: "command", title: programTitle(script.slice(0, TITLE_SCRIPT_CHARS)) };
}

const WORKED_IN_BLENDER = "Worked in Blender";
const USED_ARCUE = "Used Arcue";

/**
 * What a script did in words for people, never the script itself: that it worked in Blender or used Arcue when any of
 * its commands did, else the first script it ran.
 */
function programTitle(script: string): string {
  const titles = simpleCommands(script).map(simpleCommandTitle);
  return (
    titles.find((title) => title === WORKED_IN_BLENDER) ??
    titles.find((title) => title === USED_ARCUE) ??
    titles.find((title) => title !== null) ??
    "Ran a command"
  );
}

/** Words before a command's program: what runs it, and the shell's own words around it. */
const PREFIXES = new Set([
  "env",
  "sudo",
  "time",
  "nohup",
  "exec",
  "command",
  "if",
  "then",
  "elif",
  "else",
  "while",
  "until",
  "do",
  "!",
  "{",
]);
/** Programs that run another program given later among their arguments, after options of their own. */
const WRAPPERS = new Set(["timeout", "gtimeout", "xvfb-run", "nice", "caffeinate"]);
/** Arguments that only ask a program about itself, such as `blender -v`. */
const LOOKUPS = new Set(["-v", "--version", "-h", "--help"]);
/** Programs that run a script, so the step names the script or says it ran one. */
const SCRIPT_RUNNERS = new Set(["python", "python3", "node", "bash", "sh", "zsh", "ruby", "perl", "deno", "bun"]);
/** Options that give a script runner its code itself rather than a file. */
const INLINE_CODE = new Set(["-", "-c", "-lc", "-e", "-m", "--eval"]);
/** The programs a title can name, so a wrapper's own arguments before them are skipped. */
const KNOWN = new Set(["blender", "arcue", ...SCRIPT_RUNNERS]);
const SCRIPT_FILE = /^[\p{L}\p{N}_.+@-]+\.[\p{L}\p{N}]{1,4}$/u;

/** The title of one simple command, or null for a command that a person needs no name for. */
function simpleCommandTitle(words: readonly string[]): string | null {
  const start = words.findIndex((word) => !PREFIXES.has(word) && !/^\w+=/.test(word));
  const [program = "", ...args] = start === -1 ? [] : words.slice(start);
  const name = programName(program);
  if (WRAPPERS.has(name)) {
    const wrapped = args.findIndex((arg) => KNOWN.has(programName(arg).replace(/[\d.]+$/, "")));
    return wrapped === -1 ? null : simpleCommandTitle(args.slice(wrapped));
  }
  const lookup = args.length > 0 && args.every((arg) => LOOKUPS.has(arg));
  if (name === "blender") return lookup ? null : WORKED_IN_BLENDER;
  if (name === "arcue") return lookup ? null : USED_ARCUE;
  if (!SCRIPT_RUNNERS.has(name.replace(/[\d.]+$/, ""))) return null;
  const script = args.find((arg) => INLINE_CODE.has(arg) || !arg.startsWith("-"));
  const file = script === undefined || INLINE_CODE.has(script) ? "" : fileName(script);
  return SCRIPT_FILE.test(file) ? `Ran ${file}` : "Ran a script";
}

/**
 * A script's words, the operators that end a simple command, its redirections, heredocs and comments, as a POSIX shell
 * reads them. A quote that is never closed runs to the end, and a `\` before a letter, digit, `.` or `-` stays, as in a
 * Windows path in a PowerShell script.
 */
const SCRIPT_TOKEN = new RegExp(
  [
    String.raw`(?<newline>\n)`,
    String.raw`(?<blank>[^\S\n]+|\\\n)`,
    String.raw`(?<comment>(?<![^\s;&|()])#[^\n]*)`,
    String.raw`(?<heredoc>\d*<<(?!<)-?)`,
    String.raw`(?<redirect>\d*[<>][<>&|]*)`,
    "(?<separator>[;&|()])",
    "'(?<single>[^']*)'?",
    String.raw`"(?<double>(?:[^"\\]|\\[\s\S])*)"?`,
    String.raw`(?<plain>(?:[^\s'"\\;&|<>()]|\\(?=[\w.-]))+)`,
    String.raw`\\(?<escaped>[\s\S]?)`,
  ].join("|"),
  "y",
);

type Heredoc = { end: string; tabs: boolean };

/** The words of each simple command in a script, without its redirections, comments and the bodies of its heredocs. */
function simpleCommands(script: string): string[][] {
  const token = new RegExp(SCRIPT_TOKEN);
  const commands: string[][] = [];
  const heredocs: Heredoc[] = [];
  let words: string[] = [];
  let word: string | null = null;
  let next: "word" | "target" | { tabs: boolean } = "word";
  const endWord = () => {
    if (word === null) return;
    if (next === "word") words.push(word);
    else if (next !== "target") heredocs.push({ end: word.replaceAll("\\", ""), tabs: next.tabs });
    word = null;
    next = "word";
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
    next = "word";
  };
  for (let match = token.exec(script); match !== null; match = token.exec(script)) {
    const { newline, heredoc, redirect, separator, single, double, escaped, plain } = match.groups ?? {};
    const piece = single ?? plain ?? (double === undefined ? escaped : doubleQuoted(double));
    if (piece !== undefined) {
      word = (word ?? "") + piece;
      continue;
    }
    endWord();
    if (heredoc !== undefined) next = { tabs: heredoc.endsWith("-") };
    else if (redirect !== undefined) next = "target";
    else if (separator !== undefined) endCommand();
    else if (newline !== undefined) {
      endCommand();
      token.lastIndex = afterHeredocs(script, token.lastIndex, heredocs.splice(0));
    }
  }
  endCommand();
  return commands;
}

/**
 * Where a script goes on after the bodies of the heredocs that the line before `from` started. A heredoc that never
 * ends, which is more likely a `<<` read wrongly, as in `$((1 << 2))`, leaves the script to be read on from `from`.
 */
function afterHeredocs(script: string, from: number, heredocs: readonly Heredoc[]): number {
  let at = from;
  for (const { end, tabs } of heredocs) {
    let found = false;
    while (at < script.length && !found) {
      const newline = script.indexOf("\n", at);
      const lineEnd = newline === -1 ? script.length : newline;
      const line = script.slice(at, lineEnd).replace(/\r$/, "");
      at = lineEnd + 1;
      found = (tabs ? line.replace(/^\t+/, "") : line) === end;
    }
    if (!found) return from;
  }
  return Math.min(at, script.length);
}

/** A tool server's name for people: "blender_mcp" reads as "Blender mcp". */
function serverName(server: string): string {
  const words = server.replace(/[_-]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * The command a shell runs, as `/bin/zsh -lc '…'` or `powershell.exe -NoProfile -Command '…'` wraps it, so a person
 * reads what runs; other commands as they are. "/bin/zsh -lc 'npm test'" reads as "npm test".
 */
export function unwrapShell(command: string): string {
  const [program = "", ...args] = shellWords(command.trim()) ?? [];
  const shell = programName(program);
  if (POSIX_SHELLS.has(shell) && args.length === 2 && /^-l?c$/.test(args[0] ?? "")) return args[1] ?? command;
  if (POWERSHELLS.has(shell)) return powershellScript(args) ?? command;
  return command;
}

const POSIX_SHELLS = new Set(["bash", "zsh", "sh"]);
const POWERSHELLS = new Set(["pwsh", "powershell"]);
const POWERSHELL_SWITCHES = new Set(["-noprofile", "-nologo", "-noninteractive"]);

/** The script after PowerShell's options, which it reads in any case, or null when anything else is there. */
function powershellScript(args: readonly string[]): string | null {
  const options = args.map((arg) => arg.toLowerCase());
  let at = 0;
  while (POWERSHELL_SWITCHES.has(options[at] ?? "") || options[at] === "-executionpolicy") {
    at += options[at] === "-executionpolicy" ? 2 : 1;
  }
  const flag = options[at];
  return (flag === "-command" || flag === "-c") && at === args.length - 2 ? (args[at + 1] ?? null) : null;
}

/**
 * Codex shows a command as `shlex::try_join` of its arguments, which quotes one word in as many adjacent pieces as it
 * needs: plain characters, `'…'`, and `"…"` with `\` before `"` and `\`. A `$` or backquote in `"…"` would expand.
 */
const WORD_PIECE =
  /(?<blank>[ \t]+)|'(?<single>[^']*)'|"(?<double>(?:[^"\\$`]|\\[\s\S])*)"|\\(?<escaped>[\s\S])|(?<plain>[\w+\-./:@\]]+)/gy;

/** The words of a command line as a POSIX shell reads them, or null when it holds anything but plain words. */
function shellWords(line: string): string[] | null {
  const words: string[] = [];
  let word: string | null = null;
  let read = 0;
  for (const match of line.matchAll(WORD_PIECE)) {
    read += match[0].length;
    const { blank, single, double, escaped, plain } = match.groups ?? {};
    if (blank !== undefined) {
      if (word !== null) words.push(word);
      word = null;
    } else {
      const unescaped = double === undefined ? undefined : doubleQuoted(double);
      word = (word ?? "") + (single ?? plain ?? unescaped ?? (escaped === "\n" ? "" : (escaped ?? "")));
    }
  }
  if (read !== line.length) return null;
  if (word !== null) words.push(word);
  return words;
}

/** The text of a `"…"` piece, where `\` escapes `"`, `\`, `$` and backquotes, and joins a line to the next. */
function doubleQuoted(text: string): string {
  return text.replace(/\\([$`"\\\n])/g, (_, char: string) => (char === "\n" ? "" : char));
}

function fileChangeTitle(item: z.output<typeof fileChange>): string {
  const [first] = item.changes;
  if (!first) return "Edited files";
  if (item.changes.length > 1) return `Edited ${item.changes.length} files`;
  const verb = first.kind?.type === "add" ? "Created" : first.kind?.type === "delete" ? "Deleted" : "Edited";
  return `${verb} ${fileName(first.path)}`;
}

function humanize(type: string): string {
  const words = type.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const COMPACTION_TEXTS = {
  running: "Summarizing the earlier conversation to make room…",
  done: "Summarized the earlier conversation to make room.",
  stopped: "Stopped summarizing the earlier conversation.",
} as const;

/**
 * The quiet line that says Codex summarized the earlier conversation to fit the model's context, which it does on its
 * own in the middle of a turn: while it does, once it did, and when the turn ended before it finished.
 */
export function compaction(id: string, state: keyof typeof COMPACTION_TEXTS): ChatItem {
  return { kind: "notice", id, tone: "info", text: COMPACTION_TEXTS[state], problem: null };
}

const HIDDEN = new Set(["userMessage", "reasoning", "hookPrompt", "functionCallOutput", "exitedReviewMode"]);

/**
 * The chat item for one of Codex's items, or null for items the chat does not show, such as the person's own message
 * as Codex echoes it or the agent's reasoning. A kind of item Arcue does not know shows as a plain step.
 */
export function chatItemOf(item: RawItem, tools: ToolTitles = {}): ChatItem | null {
  const id = item.id;
  switch (item.type) {
    case "agentMessage":
      return { kind: "agent", id, text: agentMessage.parse(item).text };
    case "commandExecution": {
      const parsed = commandExecution.parse(item);
      const script = unwrapShell(parsed.command);
      const { tool, title } = commandTitle(parsed, script);
      return step(id, tool, title, stepState(parsed.status), script);
    }
    case "fileChange": {
      const parsed = fileChange.parse(item);
      const paths = parsed.changes.map((change) => change.path).join("\n");
      return step(id, "edit", fileChangeTitle(parsed), stepState(parsed.status), paths);
    }
    case "mcpToolCall":
    case "dynamicToolCall": {
      const parsed = toolCall.parse(item);
      const tool = typeof parsed.tool === "string" ? parsed.tool : null;
      const server = parsed.server ?? null;
      const known = server !== null && tool !== null ? tools[server]?.[tool] : undefined;
      const title = known ?? (server ? `Used ${serverName(server)}` : "Used a tool");
      const detail = [server, tool].filter((part) => part !== null).join(".");
      return step(id, "tool", title, stepState(parsed.status), detail);
    }
    case "collabAgentToolCall":
      return step(id, "tool", "Worked with another agent", stepState(toolCall.parse(item).status));
    case "webSearch": {
      const { query } = webSearch.parse(item);
      return step(id, "search", query ? `Searched the web for ${query}` : "Searched the web", "done");
    }
    case "imageView": {
      const { path } = imageView.parse(item);
      return step(id, "image", `Looked at ${fileName(path) || "an image"}`, "done", path);
    }
    case "imageGeneration":
      return step(id, "image", "Made an image", "done");
    case "plan":
      return step(id, "think", "Made a plan", "done");
    case "contextCompaction":
      return compaction(id, "done");
    case "enteredReviewMode":
      return step(id, "think", "Reviewed the changes", "done");
    case "sleep":
      return step(id, "think", waited(sleep.parse(item).durationMs), "done");
    case "subAgentActivity":
      return step(id, "tool", "Worked with another agent", "done");
    default:
      return HIDDEN.has(item.type) ? null : step(id, "other", humanize(item.type), "done");
  }
}
