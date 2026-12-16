import { type ChildProcess, spawn } from "node:child_process";
import { constants as fsConstants, realpathSync } from "node:fs";
import { access, mkdir, open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir, constants as osConstants, setPriority } from "node:os";
import { basename, delimiter, dirname, extname, join, resolve, win32 } from "node:path";
import {
  type AgentClock,
  type AgentInstaller,
  type AgentProcess,
  type AgentProvider,
  AgentStartError,
  type ChannelClosed,
  CodexProvider,
  type LineChannel,
  MAX_LINE_CHARS,
  OVERSIZED_HEAD_CHARS,
  type ToolServer,
} from "@arcue/agents";
import type { AgentHost } from "@arcue/core";
import type { AgentProviderId, Unsubscribe } from "@arcue/protocol";
import { ARCUE_GUIDE, writeSkill } from "./agent-guide";
import { NodeBlenderHost } from "./blender";
import { codexPlatform, type Fetch, installCodex, installedCodex } from "./codex-install";

export interface NodeAgentHostOptions {
  /** Arcue's version, which agents add to their requests. */
  clientVersion: string;
  /**
   * Arcue's data folder, where it keeps the agents it downloads in `agents`. Without it Arcue downloads none and runs
   * only those the person installed.
   */
  dataFolder?: string;
  /** How downloads reach the internet, such as Electron's `net.fetch`, which uses the system's proxy settings. */
  fetch?: Fetch;
  /** Defaults to this process's environment. */
  env?: NodeJS.ProcessEnv;
  /** System-wide install folders to search beyond PATH, before the user's own. */
  systemFolders?: readonly string[];
  log?: (message: string) => void;
  /** Arcue's own tools, which chats give their agent. */
  tools?: ToolServer | null;
  /** Finds Blender for chats' agents. Defaults to one that looks on this computer and remembers in the data folder. */
  blender?: NodeBlenderHost;
}

/** A command that runs an agent: the program, its arguments, and what to add to its environment. */
export interface AgentCommand {
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Variables to leave out of the agent's environment. */
  unset: string[];
}

const SHELL_TIMEOUT_MS = 5000;
const STOP_GRACE_MS = 3000;
const STDERR_CHARS = 8000;

/** Variables that name the agent session that started Arcue, which an agent Arcue starts is not part of. */
const SESSION_VARIABLES = ["ARCUE_VIEW", "CLAUDE_CODE_SESSION_ID", "CLAUDECODE", "CODEX_SESSION_ID", "CODEX_THREAD_ID"];

const TRIPLES: Record<string, string> = {
  "linux-x64": "x86_64-unknown-linux-musl",
  "linux-arm64": "aarch64-unknown-linux-musl",
  "darwin-x64": "x86_64-apple-darwin",
  "darwin-arm64": "aarch64-apple-darwin",
  "win32-x64": "x86_64-pc-windows-msvc",
  "win32-arm64": "aarch64-pc-windows-msvc",
};

/**
 * Runs agents' programs on this computer. Codex is the one at `ARCUE_CODEX_PATH`, else the one Arcue downloaded, else
 * one on the PATH, on the PATH of the person's login shell (apps started from the Dock or Start menu get a shorter
 * one), or where installers put it. It runs as `codex app-server` at below-normal priority so it never takes frames
 * from the 3D view.
 */
export class NodeAgentHost implements AgentHost {
  readonly #clientVersion: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #log: (message: string) => void;
  readonly #codexFolder: string | null;
  readonly #codexHome: string | null;
  readonly #fetch: Fetch | undefined;
  /** Where Arcue keeps the skills it gives agents, while it gives them its tools and has a data folder. */
  readonly #skills: string | null;
  readonly tools: ToolServer | null;
  readonly blender: NodeBlenderHost | null;
  readonly #systemFolders: readonly string[];
  #shellPath: Promise<string | null> | null = null;
  #skillsWritten: Promise<void> | null = null;

  constructor(options: NodeAgentHostOptions) {
    this.#clientVersion = options.clientVersion;
    this.#env = options.env ?? process.env;
    this.#systemFolders = options.systemFolders ?? SYSTEM_FOLDERS;
    this.#log = options.log ?? (() => undefined);
    this.#codexFolder = options.dataFolder ? join(options.dataFolder, "agents", "codex") : null;
    this.#codexHome = options.dataFolder ? join(options.dataFolder, "agents", "codex-home") : null;
    this.#fetch = options.fetch;
    const tools = options.tools ?? null;
    this.#skills = tools && options.dataFolder ? join(options.dataFolder, "agents", "skills") : null;
    this.tools = tools && this.#skills ? { ...tools, guide: ARCUE_GUIDE.name } : tools;
    this.blender =
      this.#env.ARCUE_DISABLE_BLENDER === "1"
        ? null
        : (options.blender ??
          new NodeBlenderHost({
            ...(options.dataFolder ? { dataFolder: options.dataFolder } : {}),
            env: this.#env,
            log: this.#log,
            searchPath: () => this.#searchPath(),
          }));
  }

  createProviders(context: { clock: AgentClock; log(message: string): void }): AgentProvider[] {
    const folder = this.#codexFolder;
    const install: AgentInstaller | undefined =
      folder && codexPlatform()
        ? async ({ progress, signal }) => {
            const binary = await installCodex({
              folder,
              progress,
              signal,
              ...(this.#fetch ? { fetch: this.#fetch } : {}),
            });
            this.#log(`Arcue installed Codex at ${binary}`);
          }
        : undefined;
    return [
      new CodexProvider({
        start: (options) => this.start("codex", options),
        ...(install ? { install } : {}),
        clock: context.clock,
        clientVersion: this.#clientVersion,
        readOnlyFolders: personalFolders(this.#env),
        realPath: realFolder,
        ignoresCase: process.platform === "darwin" || process.platform === "win32",
        ...(this.#skills ? { skillFolders: [this.#skills] } : {}),
        log: context.log,
      }),
    ];
  }

  /**
   * With `ownSignIn`, Codex keeps its sign-in and state in Arcue's data folder (`CODEX_HOME`), so signing in there never
   * changes the account Codex's other apps on this computer use.
   */
  async start(
    provider: AgentProviderId,
    options: { ownSignIn: boolean } = { ownSignIn: false },
  ): Promise<AgentProcess> {
    const home = options.ownSignIn ? await this.#ownHome() : null;
    await this.#writeSkills();
    const path = await this.#searchPath();
    const managed = this.#codexFolder && !this.#env.ARCUE_CODEX_PATH ? await installedCodex(this.#codexFolder) : [];
    const candidates = [...new Set([...managed, ...(await codexCandidates(this.#env, path, this.#systemFolders))])];
    if (candidates.length === 0) throw new AgentStartError("missing", "Arcue couldn't find Codex on this computer.");
    let failure: AgentStartError | null = null;
    for (const found of candidates) {
      try {
        const command = withPlatformOptions(await codexCommand(found, path), process.platform);
        this.#log(`Starting ${provider}: ${command.command} ${command.args.join(" ")}`);
        const env: NodeJS.ProcessEnv = { ...this.#env, PATH: path, ...(home ? { CODEX_HOME: home } : {}) };
        for (const name of [...SESSION_VARIABLES, "ELECTRON_RUN_AS_NODE", ...command.unset]) delete env[name];
        return { channel: await spawnChannel(command, { ...env, ...command.env }), bundled: managed.includes(found) };
      } catch (error) {
        failure =
          error instanceof AgentStartError
            ? error
            : new AgentStartError("failed", error instanceof Error ? error.message : String(error));
        this.#log(`Arcue skipped ${found}: ${failure.message}`);
      }
    }
    throw failure ?? new AgentStartError("failed", "Arcue couldn't start Codex.");
  }

  /** Writes Arcue's guide where the agent finds it, once a run. Without it the agent still chats. */
  #writeSkills(): Promise<void> {
    const skills = this.#skills;
    if (!skills) return Promise.resolve();
    this.#skillsWritten ??= writeSkill(skills, ARCUE_GUIDE).catch((error: unknown) => {
      this.#skillsWritten = null;
      this.#log(`Arcue couldn't write its guide for agents to ${skills}: ${String(error)}`);
    });
    return this.#skillsWritten;
  }

  async #ownHome(): Promise<string> {
    const home = this.#codexHome;
    if (!home) throw new AgentStartError("failed", "Arcue has no data folder to keep Codex's sign-in in.");
    try {
      await mkdir(home, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new AgentStartError("failed", `Arcue can't write to its data folder: ${home}. ${String(error)}`);
    }
    return home;
  }

  /**
   * The PATH the agent gets: this process's, then the login shell's, so it finds the tools the person uses. The shell's
   * is read once a run, and again the next time when it could not be read.
   */
  async #searchPath(): Promise<string> {
    const own = this.#env.PATH ?? this.#env.Path ?? "";
    const reading = this.#shellPath ?? loginShellPath(this.#env);
    this.#shellPath = reading;
    const shell = await reading.catch((error: unknown) => {
      this.#log(`Arcue could not read the login shell's PATH: ${String(error)}`);
      return null;
    });
    if (shell === null && this.#shellPath === reading) this.#shellPath = null;
    return mergePaths(own, shell ?? "");
  }
}

/** Folders that hold the person's settings and keys, where an agent may only read: the home folder and drive roots. */
export function personalFolders(env: NodeJS.ProcessEnv): string[] {
  const home = env.HOME || env.USERPROFILE || homedir();
  if (process.platform !== "win32") return [home, "/"];
  const drives = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].map((letter) => `${letter}:\\`);
  return [home, ...drives];
}

/**
 * A folder's real path, through links, where it exists, and the path as written elsewhere. A drive or file system root
 * stays as written, so a drive that doesn't answer never holds up a turn.
 */
export function realFolder(path: string): string {
  if (dirname(path) === path) return path;
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

function mergePaths(...lists: string[]): string {
  const seen = new Set<string>();
  for (const list of lists) for (const entry of list.split(delimiter)) if (entry) seen.add(entry);
  return [...seen].join(delimiter);
}

/**
 * The PATH of the person's login shell, or null when it cannot be read. The shell gets a few seconds; one that does not
 * finish is ended with everything it started. What it printed counts once its output closed, which can be after it
 * ended.
 */
function loginShellPath(env: NodeJS.ProcessEnv): Promise<string | null> {
  if (process.platform === "win32") return Promise.resolve(null);
  const shell = env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/sh");
  const marker = "__ARCUE_PATH__";
  return new Promise((resolvePath) => {
    let child: ChildProcess;
    try {
      child = spawn(shell, ["-ilc", `printf '${marker}%s${marker}' "$PATH"`], {
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...env, TERM: "dumb" },
        detached: true,
      });
    } catch {
      resolvePath(null);
      return;
    }
    let text = "";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      killGroup(child, "SIGKILL");
      child.stdout?.destroy();
      const match = new RegExp(`${marker}(.*)${marker}`, "s").exec(text);
      resolvePath(match?.[1]?.trim() || null);
    };
    const deadline = setTimeout(finish, SHELL_TIMEOUT_MS);
    deadline.unref();
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (text.length < 1_000_000) text += chunk;
      if (new RegExp(`${marker}.*${marker}`, "s").test(text)) finish();
    });
    child.once("error", finish);
    child.once("close", finish);
  });
}

/** Ends a process this host started with its own process group, and everything else in that group. */
function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === "win32") {
    spawn(taskkillPath(), ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on(
      "error",
      () => undefined,
    );
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // The group has ended already.
  }
}

/**
 * Windows' taskkill by its full path, so that no program of that name in the working folder or on the PATH runs in its
 * place.
 */
export function taskkillPath(env: NodeJS.ProcessEnv = process.env): string {
  return win32.join(env.SystemRoot || env.windir || "C:\\Windows", "System32", "taskkill.exe");
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function isExecutable(path: string): Promise<boolean> {
  if (!(await isFile(path))) return false;
  if (process.platform === "win32") return true;
  try {
    await access(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const SYSTEM_FOLDERS: readonly string[] = ["/opt/homebrew/bin", "/usr/local/bin", "/home/linuxbrew/.linuxbrew/bin"];

/** Folders installers put Codex in that a short PATH may lack. */
async function usualFolders(env: NodeJS.ProcessEnv, systemFolders: readonly string[]): Promise<string[]> {
  const home = env.HOME || env.USERPROFILE || homedir();
  if (process.platform === "win32") {
    return [
      env.APPDATA ? join(env.APPDATA, "npm") : "",
      env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "pnpm") : "",
      join(home, ".bun", "bin"),
      join(home, ".volta", "bin"),
      join(home, "scoop", "shims"),
    ].filter(Boolean);
  }
  const folders = [
    ...systemFolders,
    join(home, ".local", "bin"),
    join(home, ".npm-global", "bin"),
    join(home, ".volta", "bin"),
    join(home, ".bun", "bin"),
    join(home, "Library", "pnpm"),
    join(home, ".local", "share", "pnpm"),
    join(home, ".local", "share", "mise", "shims"),
    join(home, ".asdf", "shims"),
  ];
  const nvm = join(home, ".nvm", "versions", "node");
  const versions = await readdir(nvm).catch(() => []);
  for (const version of versions.sort(byVersion).reverse()) folders.push(join(nvm, version, "bin"));
  return folders;
}

/** Orders "v9.1.0" before "v24.1.0", as numbers. */
function byVersion(a: string, b: string): number {
  const parts = (text: string) =>
    text
      .replace(/^v/, "")
      .split(".")
      .map((part) => Number.parseInt(part, 10) || 0);
  const [left, right] = [parts(a), parts(b)];
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** Every Codex this computer has, first the one to try first. `ARCUE_CODEX_PATH` alone counts when it is set. */
export async function codexCandidates(
  env: NodeJS.ProcessEnv,
  path: string,
  systemFolders = SYSTEM_FOLDERS,
): Promise<string[]> {
  const explicit = env.ARCUE_CODEX_PATH;
  if (explicit) return (await isFile(explicit)) ? [explicit] : [];
  const names = process.platform === "win32" ? ["codex.exe", "codex.cmd"] : ["codex"];
  const folders = [...path.split(delimiter).filter(Boolean), ...(await usualFolders(env, systemFolders))];
  const found: string[] = [];
  for (const folder of new Set(folders)) {
    for (const name of names) {
      const candidate = join(folder, name);
      if (await isExecutable(candidate)) found.push(candidate);
    }
  }
  return found;
}

/** Where Codex is, or null when it is not installed. */
export async function findCodex(
  env: NodeJS.ProcessEnv,
  path: string,
  systemFolders = SYSTEM_FOLDERS,
): Promise<string | null> {
  return (await codexCandidates(env, path, systemFolders))[0] ?? null;
}

const SCRIPT = new Set([".js", ".mjs", ".cjs", ".ts", ".mts"]);

async function isNodeScript(path: string): Promise<boolean> {
  if (SCRIPT.has(extname(path))) return true;
  let head = "";
  try {
    const file = await open(path, "r");
    try {
      const bytes = new Uint8Array(64);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      head = Buffer.from(bytes.subarray(0, bytesRead)).toString("utf8");
    } finally {
      await file.close();
    }
  } catch {
    return false;
  }
  return /^#!.*\bnode\b/.test(head);
}

/**
 * The command with what Codex needs on this system. On Windows it prefers the sandbox Windows 11 offers, which needs no
 * administrator, as Codex's own app does; a Codex without it ignores the setting.
 */
export function withPlatformOptions(command: AgentCommand, platform: NodeJS.Platform): AgentCommand {
  if (platform !== "win32") return command;
  return { ...command, args: [...command.args, "-c", "features.prefer_mxc=true"] };
}

/** The script a Windows `.cmd` shim from npm, pnpm or bun runs, or null when the shim names none that exists. */
async function shimTarget(shim: string): Promise<string | null> {
  const text = await readFile(shim, "utf8").catch(() => "");
  for (const match of text.matchAll(/%~?dp0%?\\?([^"%\r\n]*?\.[cm]?js)\b/gi)) {
    const relative = match[1];
    if (!relative) continue;
    const target = resolve(dirname(shim), relative.replaceAll("\\", "/"));
    if (await isFile(target)) return target;
  }
  const npm = join(dirname(shim), "node_modules", "@openai", "codex", "bin", "codex.js");
  return (await isFile(npm)) ? npm : null;
}

/**
 * How to run `codex app-server` from what `findCodex` found. A native Codex runs from the path found, so a version
 * manager's shim still picks its version. Codex from npm, pnpm or bun is a Node script that starts the native program
 * from its platform package; Arcue starts that program itself when it can find it, and runs the script with Node when
 * it cannot. A Windows `.cmd` shim is never run, since nothing Arcue starts goes through cmd.exe. Rejects when what was
 * found cannot run.
 */
export async function codexCommand(found: string, path: string): Promise<AgentCommand> {
  let target = await realpath(found).catch(() => found);
  if (extname(target).toLowerCase() === ".cmd") {
    const script = await shimTarget(target);
    if (!script) throw new AgentStartError("failed", `Arcue couldn't read the Codex shim ${found}.`);
    target = script;
  }
  if (!(await isNodeScript(target))) return { command: found, args: ["app-server"], env: {}, unset: [] };
  const packageRoot = dirname(dirname(target));
  const managed = { CODEX_MANAGED_PACKAGE_ROOT: packageRoot, CODEX_MANAGED_BY_NPM: "1" };
  const native = await nativeCodex(packageRoot);
  if (native) return { command: native, args: ["app-server"], env: managed, unset: [] };
  const node = await findNode(path);
  if (node) return { command: node, args: [target, "app-server"], env: {}, unset: [] };
  if (process.versions.electron) {
    return {
      command: process.execPath,
      args: [target, "app-server"],
      env: { ELECTRON_RUN_AS_NODE: "1" },
      unset: ["NODE_OPTIONS"],
    };
  }
  return { command: process.execPath, args: [target, "app-server"], env: {}, unset: [] };
}

async function nativeCodex(packageRoot: string): Promise<string | null> {
  const triple = TRIPLES[`${process.platform}-${process.arch}`];
  if (!triple || basename(packageRoot) !== "codex") return null;
  const platformPackage = `codex-${process.platform}-${process.arch}`;
  const binary = process.platform === "win32" ? "codex.exe" : "codex";
  const candidates = [
    join(packageRoot, "node_modules", "@openai", platformPackage, "vendor", triple, "bin", binary),
    join(dirname(packageRoot), platformPackage, "vendor", triple, "bin", binary),
    join(packageRoot, "vendor", triple, "bin", binary),
  ];
  for (const candidate of candidates) if (await isExecutable(candidate)) return candidate;
  return null;
}

async function findNode(path: string): Promise<string | null> {
  const name = process.platform === "win32" ? "node.exe" : "node";
  for (const folder of path.split(delimiter).filter(Boolean)) {
    const candidate = join(folder, name);
    if (await isExecutable(candidate)) return candidate;
  }
  return null;
}

/**
 * Starts the command in a process group of its own and talks to it in lines over stdin and stdout. Rejects when it
 * cannot start.
 */
export function spawnChannel(command: AgentCommand, env: NodeJS.ProcessEnv): Promise<LineChannel> {
  return new Promise((resolveChannel, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(command.command, command.args, {
        stdio: ["pipe", "pipe", "pipe"],
        env,
        windowsHide: true,
        detached: process.platform !== "win32",
      });
    } catch (error) {
      reject(new AgentStartError("failed", `Arcue couldn't start Codex: ${String(error)}`));
      return;
    }
    child.once("error", (error: NodeJS.ErrnoException) => {
      const reason = error.code === "ENOENT" ? "missing" : "failed";
      reject(new AgentStartError(reason, `Arcue couldn't start Codex: ${error.message}`));
    });
    child.once("spawn", () => {
      if (child.pid !== undefined) {
        try {
          setPriority(child.pid, osConstants.priority.PRIORITY_BELOW_NORMAL);
        } catch {
          // A system that refuses a lower priority runs the agent at normal priority.
        }
      }
      resolveChannel(channelOf(child));
    });
  });
}

function channelOf(child: ChildProcess): LineChannel {
  const lineListeners = new Set<(line: string) => void>();
  const oversizedListeners = new Set<(head: string) => void>();
  const closeListeners = new Set<(closed: ChannelClosed) => void>();
  let closed: ChannelClosed | null = null;
  let buffer = "";
  /** The start of a line too long to keep, while the rest of it streams past. */
  let skipped: string | null = null;
  let stderr = "";
  let killTimer: NodeJS.Timeout | null = null;

  const emit = (line: string) => {
    for (const listener of [...lineListeners]) listener(line);
  };
  const dropped = (head: string) => {
    for (const listener of [...oversizedListeners]) listener(head);
  };
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    let start = 0;
    for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
      if (skipped === null) emit((buffer + chunk.slice(start, end)).replace(/\r$/, ""));
      else dropped(skipped);
      buffer = "";
      skipped = null;
      start = end + 1;
    }
    if (skipped !== null) return;
    buffer += chunk.slice(start);
    if (buffer.length > MAX_LINE_CHARS) {
      skipped = buffer.slice(0, OVERSIZED_HEAD_CHARS);
      buffer = "";
    }
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-STDERR_CHARS);
  });
  child.stdin?.on("error", () => undefined);
  child.once("exit", () => {
    const wait = setTimeout(() => {
      if (closed) return;
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (process.platform !== "win32") killGroup(child, "SIGKILL");
    }, STOP_GRACE_MS);
    wait.unref();
  });
  child.once("close", (code) => {
    if (killTimer) clearTimeout(killTimer);
    if (process.platform !== "win32") killGroup(child, "SIGKILL");
    closed = { code, stderr };
    for (const listener of [...closeListeners]) listener(closed);
    closeListeners.clear();
    lineListeners.clear();
    oversizedListeners.clear();
  });

  return {
    send(line) {
      if (closed || !child.stdin?.writable) throw new Error("Codex is not running.");
      child.stdin.write(`${line}\n`);
    },
    onLine(listener): Unsubscribe {
      lineListeners.add(listener);
      return () => lineListeners.delete(listener);
    },
    onOversized(listener): Unsubscribe {
      oversizedListeners.add(listener);
      return () => oversizedListeners.delete(listener);
    },
    onClose(listener): Unsubscribe {
      if (closed) {
        listener(closed);
        return () => undefined;
      }
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    close() {
      if (closed || killTimer) return;
      child.stdin?.end();
      killTimer = setTimeout(() => {
        killGroup(child, "SIGTERM");
        killTimer = setTimeout(() => killGroup(child, "SIGKILL"), STOP_GRACE_MS);
        killTimer.unref();
      }, STOP_GRACE_MS);
      killTimer.unref();
    },
  };
}
