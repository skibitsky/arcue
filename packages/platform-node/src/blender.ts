import { type ChildProcess, spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, open, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { homedir, constants as osConstants, setPriority } from "node:os";
import { basename, dirname, isAbsolute, join, win32 } from "node:path";
import type { BlenderHost, BlenderInstall } from "@arcue/core";
import { ArcueError } from "@arcue/protocol";
import { renameWithRetry } from "./rename-retry";

/** Runs a program for what it prints; null when it can't start, fails, or takes too long. */
export type ProgramRunner = (command: string, args: readonly string[]) => Promise<string | null>;

export interface BlenderSearch {
  /** The operating system whose places the search looks in. */
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** Where the system's own folders, such as /Applications, /opt or /snap, are: "/" but in tests. */
  root: string;
  /** Asks Spotlight, the registry, and a Blender that only its own answer tells the version of. */
  run: ProgramRunner;
  /** Versions earlier searches had to run Blender for, which count while its program's size and time are the same. */
  known?: readonly FoundBlender[];
}

/** A Blender the search found, with what tells it apart and whether it changed since. */
export interface FoundBlender extends BlenderInstall {
  /** The install's own folder, through links, so that two ways to one Blender count once. */
  key: string;
  size: number;
  modifiedMs: number;
  /** Only Blender's own answer to `--version` told the version: nothing else here is Blender's. */
  asked?: boolean;
}

/** Blender's id on macOS. */
const BUNDLE_ID = "org.blenderfoundation.blender";
const FLATPAK_ID = "org.blender.Blender";
const RUN_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_CHARS = 64_000;
const MAX_TEXT_BYTES = 256 * 1024;
/** The most installs a search keeps, newest first, so the agent's note stays short. */
const MAX_INSTALLS = 12;
/** The most apps Spotlight's answer adds. */
const MAX_SPOTLIGHT = 20;
const VERSION_FOLDER = /^\d+\.\d+$/;

/**
 * Every Blender on this computer that Arcue can tell the version of, newest first: on the PATH, where installers,
 * stores and Steam put it, where people unpack it, and on macOS wherever Spotlight finds it and on Windows wherever
 * the `.blend` file type opens it. The Microsoft Store's Blender is left out: it runs only as `blender-launcher`, which
 * prints nothing and returns before Blender ends.
 */
export async function findBlenders(search: BlenderSearch): Promise<FoundBlender[]> {
  const found = new Map<string, FoundBlender>();
  const asked: FoundBlender[] = [];
  const seen = new Map<string, Candidate>();
  for (const candidate of await candidates(search)) {
    const before = seen.get(candidate.path);
    if (before === undefined) seen.set(candidate.path, candidate);
    else before.ask ||= candidate.ask;
  }
  for (const candidate of seen.values()) {
    const blender = await describeBlender(candidate.path, search, candidate.ask).catch(() => null);
    if (blender === null || found.has(blender.key)) continue;
    if (blender.asked) asked.push(blender);
    else found.set(blender.key, blender);
  }
  const versions = [...found.values()].map((blender) => blender.version);
  for (const blender of asked) {
    if (found.has(blender.key) || versions.some((version) => sameRelease(version, blender.version))) continue;
    found.set(blender.key, blender);
    versions.push(blender.version);
  }
  return [...found.values()].sort(newestFirst).slice(0, MAX_INSTALLS);
}

/**
 * What a program is, when it is Blender: its version from the files of its install, or when `ask` allows and nothing
 * else tells, from its answer to `--version`, which only programs the person put on the PATH or registered get, never
 * one in a folder an agent may write to. Null when it isn't Blender or is gone.
 */
export async function describeBlender(path: string, search: BlenderSearch, ask: boolean): Promise<FoundBlender | null> {
  const wrapped = await wrapperInstall(path, search);
  if (wrapped !== null) return wrapped;
  const real = await realpath(path).catch(() => null);
  if (real === null) return null;
  const file = await stat(real).catch(() => null);
  if (!file?.isFile()) return null;
  if (search.platform !== "win32" && !(await executable(real))) return null;
  const facts = { size: file.size, modifiedMs: file.mtimeMs };
  const bundle = /^(.*\.app)[\\/]Contents[\\/]MacOS[\\/][^\\/]+$/i.exec(real)?.[1];
  if (bundle !== undefined) {
    const version = await bundleVersion(bundle, search);
    return version === null ? null : { path: real, version, key: folderKey(bundle, search), ...facts };
  }
  if (programName(real, search) !== "blender") return null;
  const version = await installVersion(dirname(real));
  if (version !== null) return { path: real, version, key: folderKey(dirname(real), search), ...facts };
  if (!ask) return null;
  const key = folderKey(real, search);
  const known = search.known?.find(
    (entry) => entry.asked && entry.key === key && entry.size === facts.size && entry.modifiedMs === facts.modifiedMs,
  );
  const answered = known?.version ?? blenderVersionIn(await search.run(path, ["--version"]));
  return answered === null ? null : { path, version: answered, key, ...facts, asked: true };
}

/** "4.2.3" from what `blender --version` prints, or null when it printed no Blender version. */
export function blenderVersionIn(output: string | null): string | null {
  return /^Blender (\d+\.\d+(?:\.\d+)?)\b/m.exec(output ?? "")?.[1] ?? null;
}

/**
 * The program of an install that a path names: the program in a macOS app, or `blender` in a folder; the path itself
 * otherwise.
 */
export async function programAt(path: string, platform: NodeJS.Platform): Promise<string> {
  const found = await stat(path).catch(() => null);
  if (!found?.isDirectory()) return path;
  if (/\.app[\\/]?$/i.test(path)) return join(path, "Contents", "MacOS", (await bundleExecutable(path)) ?? "Blender");
  return join(path, platform === "win32" ? "blender.exe" : "blender");
}

/** Whether two versions name one release, as "4.2" and "4.2.3" may: a program that only says it is 4.2.3 is likely a shim. */
function sameRelease(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);
}

/** Newest version first; installs of one version by path. */
function newestFirst(a: BlenderInstall, b: BlenderInstall): number {
  const left = a.version.split(".").map(Number);
  const right = b.version.split(".").map(Number);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (right[index] ?? -1) - (left[index] ?? -1);
    if (difference !== 0) return difference;
  }
  return a.path.localeCompare(b.path);
}

/** The program's name in lowercase, without `.exe` on Windows. */
function programName(path: string, search: BlenderSearch): string {
  const name = basename(path).toLowerCase();
  return search.platform === "win32" ? name.replace(/\.exe$/, "") : name;
}

function folderKey(path: string, search: BlenderSearch): string {
  return search.platform === "win32" || search.platform === "darwin" ? path.toLowerCase() : path;
}

async function executable(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function isFolder(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null))?.isDirectory() ?? false;
}

async function folders(path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).map((entry) => entry.name);
}

/** The start of a small text file, or null when it can't be read. */
async function readText(path: string): Promise<string | null> {
  try {
    const file = await open(path, "r");
    try {
      const bytes = new Uint8Array(MAX_TEXT_BYTES);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      return Buffer.from(bytes.subarray(0, bytesRead)).toString("utf8");
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

/** A string value of an XML property list, as Blender's Info.plist writes them. */
function plistString(plist: string, key: string): string | null {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`<key>${escaped}</key>\\s*<string>([^<]*)</string>`).exec(plist)?.[1]?.trim() ?? null;
}

/** A macOS app's Info.plist as XML, which `plutil` writes for one kept in binary. */
async function infoPlist(bundle: string, run: ProgramRunner | null): Promise<string | null> {
  const file = join(bundle, "Contents", "Info.plist");
  const text = await readText(file);
  if (text === null || !text.startsWith("bplist")) return text;
  return run === null ? null : run("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "--", file]);
}

/** The version of a macOS app when it is Blender, from its Info.plist. */
async function bundleVersion(bundle: string, search: BlenderSearch): Promise<string | null> {
  const plist = await infoPlist(bundle, search.platform === "darwin" ? search.run : null);
  if (plist === null || plistString(plist, "CFBundleIdentifier")?.toLowerCase() !== BUNDLE_ID) return null;
  return /^\d+\.\d+(\.\d+)?/.exec(plistString(plist, "CFBundleShortVersionString") ?? "")?.[0] ?? null;
}

async function bundleExecutable(bundle: string): Promise<string | null> {
  const plist = await infoPlist(bundle, null);
  return plist === null ? null : plistString(plist, "CFBundleExecutable");
}

/**
 * The version of the Blender whose program is in `folder`: its one version folder, such as `4.2`, with Blender's
 * `datafiles` or `scripts`, beside the program, or in `share/blender` for a program in a `bin` folder. Blender's own
 * download names its folder with the whole version, such as `blender-4.2.3-linux-x64`.
 */
async function installVersion(folder: string): Promise<string | null> {
  const short =
    (await versionFolder(folder)) ??
    (basename(folder) === "bin" ? await versionFolder(join(dirname(folder), "share", "blender")) : null);
  if (short === null) return null;
  const whole = /^blender-(\d+\.\d+\.\d+)/i.exec(basename(folder))?.[1];
  return whole?.startsWith(`${short}.`) ? whole : short;
}

async function versionFolder(folder: string): Promise<string | null> {
  const versions: string[] = [];
  for (const name of await folders(folder)) {
    if (!VERSION_FOLDER.test(name)) continue;
    const inside = join(folder, name);
    if ((await isFolder(join(inside, "datafiles"))) || (await isFolder(join(inside, "scripts")))) versions.push(name);
  }
  return versions.length === 1 ? (versions[0] ?? null) : null;
}

/**
 * A Blender that a snap or Flatpak runs through a program of its own, which is no file of Blender's: its version from
 * the files the package installed.
 */
async function wrapperInstall(path: string, search: BlenderSearch): Promise<FoundBlender | null> {
  if (search.platform !== "linux") return null;
  let install: string | null = null;
  if (
    basename(path) === FLATPAK_ID &&
    basename(dirname(path)) === "bin" &&
    basename(dirname(dirname(path))) === "exports"
  ) {
    install = join(dirname(dirname(dirname(path))), "app", FLATPAK_ID, "current", "active", "files", "blender");
  } else if (basename(path) === "blender" && /[\\/]snap[\\/]bin$/.test(dirname(path))) {
    install = join(dirname(dirname(path)), "blender", "current");
  }
  if (install === null) return null;
  const version = await versionFolder(install);
  const file = await stat(path).catch(() => null);
  if (version === null || file === null) return null;
  const key = await realpath(install).catch(() => install);
  return { path, version, key, size: file.size, modifiedMs: file.mtimeMs };
}

/** A program that may be Blender, and whether it may be run for its version when nothing else tells it. */
interface Candidate {
  path: string;
  ask: boolean;
}

/** Every program that may be Blender, from the places this operating system's Blenders are found in. */
async function candidates(search: BlenderSearch): Promise<Candidate[]> {
  const { env, platform } = search;
  const home = env.HOME || env.USERPROFILE || homedir();
  const system = (...parts: string[]) => join(search.root, ...parts);
  const program = platform === "win32" ? "blender.exe" : "blender";
  const separator = platform === "win32" ? ";" : ":";
  const pathFolders = (env.PATH ?? env.Path ?? "").split(separator).filter((folder) => isAbsolute(folder));
  const asked = (paths: readonly string[]) => paths.map((path) => ({ path, ask: true }));
  const found = asked(pathFolders.map((folder) => join(folder, program)));
  const files: string[] = [];
  if (platform === "darwin") {
    for (const folder of [system("Applications"), join(home, "Applications")]) files.push(...(await appsIn(folder)));
    for (const steam of await steamLibraries([join(home, "Library", "Application Support", "Steam")])) {
      files.push(...(await appsIn(join(steam, "steamapps", "common"))));
    }
    files.push(...(await spotlight(search)));
  } else if (platform === "win32") {
    const programFiles = [env.ProgramW6432, env.ProgramFiles, env["ProgramFiles(x86)"]].filter(
      (folder): folder is string => Boolean(folder),
    );
    found.push(...asked(await fileTypePrograms(search)));
    const scoop = [
      env.SCOOP || join(home, "scoop"),
      env.SCOOP_GLOBAL || (env.ProgramData && join(env.ProgramData, "scoop")),
    ];
    for (const folder of scoop) {
      if (!folder) continue;
      for (const app of await folders(join(folder, "apps"))) {
        if (/^blender/i.test(app)) files.push(join(folder, "apps", app, "current", program));
      }
    }
    for (const steam of await steamLibraries(programFiles.map((folder) => join(folder, "Steam")))) {
      files.push(join(steam, "steamapps", "common", "Blender", program));
    }
    const unpacked = [...programFiles, ...["", "Downloads", "Desktop", "Documents"].map((name) => join(home, name))];
    files.push(...(await unpackedIn(unpacked, program)));
  } else {
    for (const flatpak of [system("var", "lib", "flatpak"), join(home, ".local", "share", "flatpak")]) {
      files.push(join(flatpak, "exports", "bin", FLATPAK_ID));
    }
    files.push(system("snap", "bin", "blender"), system("var", "lib", "snapd", "snap", "bin", "blender"));
    const applications = [
      join(home, ".local", "share", "applications"),
      system("usr", "share", "applications"),
      system("usr", "local", "share", "applications"),
    ];
    found.push(...asked(await desktopEntries(applications)));
    const steamRoots = [
      join(home, ".local", "share", "Steam"),
      join(home, ".steam", "steam"),
      join(home, ".var", "app", "com.valvesoftware.Steam", ".local", "share", "Steam"),
    ];
    for (const steam of await steamLibraries(steamRoots))
      files.push(join(steam, "steamapps", "common", "Blender", program));
    const unpacked = [
      ...[
        "",
        "Applications",
        "applications",
        "Downloads",
        "Desktop",
        "opt",
        "bin",
        "apps",
        "software",
        "programs",
        "tools",
      ],
      ...[join(".local", "opt"), join(".local", "share")],
    ].map((name) => join(home, name));
    unpacked.push(system("opt"), system("usr", "local"), system("usr", "local", "share"));
    files.push(...(await unpackedIn(unpacked, program)));
  }
  return [...found, ...files.map((path) => ({ path, ask: false }))];
}

/** The programs of the macOS apps named like Blender in a folder, and in its folders named like Blender. */
async function appsIn(folder: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of await folders(folder)) {
    if (!/blender/i.test(name)) continue;
    const inside = join(folder, name);
    if (/\.app$/i.test(name)) found.push(await programAt(inside, "darwin"));
    else
      for (const app of await folders(inside))
        if (/\.app$/i.test(app)) found.push(await programAt(join(inside, app), "darwin"));
  }
  return found;
}

/** Blender's apps wherever Spotlight indexed them, but in the Trash. */
async function spotlight(search: BlenderSearch): Promise<string[]> {
  const output = await search.run("/usr/bin/mdfind", [`kMDItemCFBundleIdentifier == '${BUNDLE_ID}'`]);
  const apps = (output ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.endsWith(".app") && isAbsolute(line) && !line.includes("/.Trash/"))
    .slice(0, MAX_SPOTLIGHT);
  return Promise.all(apps.map((app) => programAt(app, "darwin")));
}

/**
 * Folders where people unpack Blender's download, such as `blender-4.2.3-linux-x64`, and folders named like Blender,
 * such as `Blender Foundation`, with such folders in them.
 */
async function unpackedIn(places: readonly string[], programName: string): Promise<string[]> {
  const found: string[] = [];
  for (const place of places) {
    for (const name of await folders(place)) {
      if (!/blender/i.test(name)) continue;
      const inside = join(place, name);
      found.push(join(inside, programName));
      for (const child of await folders(inside))
        if (/^blender/i.test(child)) found.push(join(inside, child, programName));
    }
  }
  return found;
}

/** Steam's library folders: each Steam folder that exists, and those its `libraryfolders.vdf` names. */
async function steamLibraries(roots: readonly string[]): Promise<string[]> {
  const libraries: string[] = [];
  for (const root of roots) {
    if (!(await isFolder(root))) continue;
    libraries.push(root);
    const vdf = await readText(join(root, "steamapps", "libraryfolders.vdf"));
    for (const match of (vdf ?? "").matchAll(/"path"\s+"((?:[^"\\]|\\.)*)"/g)) {
      const library = (match[1] ?? "").replace(/\\(.)/g, "$1");
      if (isAbsolute(library)) libraries.push(library);
    }
  }
  return [...new Set(libraries)];
}

/** The absolute programs that `Exec` lines run in Linux desktop entries named like Blender. */
async function desktopEntries(places: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  for (const place of places) {
    const entries = await readdir(place).catch(() => []);
    for (const name of entries) {
      if (!/blender/i.test(name) || !name.endsWith(".desktop")) continue;
      const text = (await readText(join(place, name))) ?? "";
      for (const match of text.matchAll(/^Exec=\s*(?:"([^"]+)"|(\S+))/gm)) {
        const program = match[1] ?? match[2] ?? "";
        if (isAbsolute(program)) found.push(program);
      }
    }
  }
  return found;
}

/** Windows' `reg.exe` by its full path, so that no program of that name in the working folder runs in its place. */
function regPath(env: NodeJS.ProcessEnv): string {
  return win32.join(env.SystemRoot || env.windir || "C:\\Windows", "System32", "reg.exe");
}

/**
 * The programs the registry opens `.blend` files with: Blender's installer registers each version it installs as
 * `blender.<version>` for all users, as Blender's own preferences do for one, and older ones as `blendfile`. Each
 * opens `blender-launcher.exe`, whose `blender.exe` beside it prints what scripts print.
 */
async function fileTypePrograms(search: BlenderSearch): Promise<string[]> {
  const reg = regPath(search.env);
  const listed = await search.run(reg, ["query", "HKCR\\.blend", "/s"]);
  const ids = new Set(["blendfile"]);
  for (const match of (listed ?? "").matchAll(/\b(blender\.\d+\.\d+|blendfile)\b/gi))
    ids.add((match[1] ?? "").toLowerCase());
  const found: string[] = [];
  for (const id of ids) {
    const output = await search.run(reg, ["query", `HKCR\\${id}\\shell\\open\\command`, "/ve"]);
    const line = /REG_(?:EXPAND_)?SZ\s+(.+)$/m.exec(output ?? "")?.[1]?.trim();
    const program =
      line === undefined ? null : (/^"([^"]+)"/.exec(line)?.[1] ?? /^(.+?\.exe)\b/i.exec(line)?.[1] ?? null);
    if (program === null) continue;
    const expanded = program.replace(/%([^%]+)%/g, (whole, name: string) => search.env[name] ?? whole);
    const launcher = /^blender-launcher\.exe$/i.test(basename(expanded));
    found.push(launcher ? join(dirname(expanded), "blender.exe") : expanded);
  }
  return found;
}

/**
 * Runs a program at below-normal priority with no window, for at most a few seconds, and gives what it printed; null
 * when it couldn't start, failed or took too long.
 */
export function runProgram(command: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<string | null> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(command, args, { stdio: ["ignore", "pipe", "ignore"], env, windowsHide: true });
    } catch {
      resolve(null);
      return;
    }
    let output = "";
    let done = false;
    const finish = (text: string | null) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      resolve(text);
    };
    const deadline = setTimeout(() => finish(null), RUN_TIMEOUT_MS);
    deadline.unref();
    child.once("spawn", () => {
      if (child.pid === undefined) return;
      try {
        setPriority(child.pid, osConstants.priority.PRIORITY_BELOW_NORMAL);
      } catch {
        // A system that refuses a lower priority runs it at normal priority.
      }
    });
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (output.length < MAX_OUTPUT_CHARS) output += chunk;
    });
    child.once("error", () => finish(null));
    child.once("close", (code) => finish(code === 0 ? output : null));
  });
}

interface Remembered extends FoundBlender {
  /** An agent found it; a search doesn't, so later searches keep it while it is there. */
  byAgent?: boolean;
}

/** What `blender.json` remembers, or null when it holds something else. */
function rememberedIn(text: string): Remembered[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const installs = typeof parsed === "object" && parsed !== null && "installs" in parsed ? parsed.installs : null;
  if (!Array.isArray(installs)) return null;
  const remembered: Remembered[] = [];
  for (const entry of installs as unknown[]) {
    if (typeof entry !== "object" || entry === null) return null;
    const { path, version, key, size, modifiedMs, asked, byAgent } = entry as Record<string, unknown>;
    if (typeof path !== "string" || typeof version !== "string" || typeof key !== "string") return null;
    if (typeof size !== "number" || typeof modifiedMs !== "number") return null;
    remembered.push({
      path,
      version,
      key,
      size,
      modifiedMs,
      ...(asked === true ? { asked } : {}),
      ...(byAgent === true ? { byAgent } : {}),
    });
  }
  return remembered;
}

export interface NodeBlenderHostOptions {
  /** Where Arcue remembers what it found, `agents/blender.json`, so the next start knows at once. */
  dataFolder?: string;
  /** Defaults to this process's environment. */
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
  /** Where and how to search; this computer by default. */
  search?: Partial<Omit<BlenderSearch, "known">>;
  /** The PATH to search, such as the login shell's, which an app the Dock or Start menu started lacks. */
  searchPath?: () => Promise<string>;
  /** How long a search counts before `installs` starts another in the background. Defaults to 10 minutes. */
  freshMs?: number;
  now?: () => number;
}

const FRESH_MS = 10 * 60_000;
const STORE_BLENDER =
  "This is the Microsoft Store's Blender, which runs scripts without printing anything and returns before it ends. Ask the person to install Blender from blender.org.";

/**
 * Knows the Blenders on this computer: those it remembers from the last search at once, then those a search in the
 * background finds, and those agents found that searches don't. It never runs a program an agent names.
 */
export class NodeBlenderHost implements BlenderHost {
  readonly #file: string | null;
  readonly #log: (message: string) => void;
  readonly #search: Omit<BlenderSearch, "known">;
  readonly #freshMs: number;
  readonly #now: () => number;
  readonly #searchPath: (() => Promise<string>) | null;
  #installs: Remembered[] | null = null;
  #loading: Promise<void> | null = null;
  #searching: Promise<void> | null = null;
  #searchedAt = Number.NEGATIVE_INFINITY;
  /** Changes since the search running now started, which it adds to what it finds. */
  #rememberedSince: Remembered[] = [];

  constructor(options: NodeBlenderHostOptions = {}) {
    const env = options.env ?? process.env;
    this.#file = options.dataFolder ? join(options.dataFolder, "agents", "blender.json") : null;
    this.#log = options.log ?? (() => undefined);
    this.#search = {
      platform: process.platform,
      env,
      root: "/",
      run: (command, args) => runProgram(command, args, env),
      ...options.search,
    };
    this.#freshMs = options.freshMs ?? FRESH_MS;
    this.#now = options.now ?? Date.now;
    this.#searchPath = options.searchPath ?? null;
  }

  find(): void {
    void this.#loaded().then(() => {
      if (this.#searching === null && this.#searchedAt === Number.NEGATIVE_INFINITY) void this.#searchAgain();
    });
  }

  async installs(): Promise<readonly BlenderInstall[] | null> {
    await this.#loaded();
    if (this.#installs === null) {
      this.find();
      return null;
    }
    const present: Remembered[] = [];
    let changed = false;
    for (const install of this.#installs) {
      const file = await stat(install.path).catch(() => null);
      if (file === null) {
        changed = true;
        continue;
      }
      if (file.size !== install.size || file.mtimeMs !== install.modifiedMs) changed = true;
      present.push(install);
    }
    if (present.length !== this.#installs.length) {
      this.#installs = present;
      void this.#save();
    }
    if (changed || this.#now() - this.#searchedAt > this.#freshMs) void this.#searchAgain();
    return present.map(({ path, version }) => ({ path, version }));
  }

  async remember(given: string): Promise<BlenderInstall> {
    const path = given.trim().replace(/^(["'])(.*)\1$/, "$2");
    const platform = this.#search.platform;
    if (!isAbsolute(path)) throw new ArcueError("invalid-input", "Give Blender's absolute path.");
    if (platform === "win32" && /[\\/]WindowsApps[\\/]/i.test(path))
      throw new ArcueError("invalid-input", STORE_BLENDER);
    const program = await programAt(path, platform);
    const found = await describeBlender(program, this.#search, false);
    if (found === null) {
      throw new ArcueError(
        "invalid-input",
        `Arcue can't tell that ${path} is Blender: it looks for Blender's program with its version's folder, such as 4.2, beside it, or for Blender's app on macOS.`,
      );
    }
    await this.#loaded();
    const known = this.#installs?.find((install) => install.key === found.key && install.version === found.version);
    if (known !== undefined) return { path: known.path, version: known.version };
    const remembered: Remembered = { ...found, byAgent: true };
    this.#installs = merged([...(this.#installs ?? []).filter((install) => install.key !== found.key), remembered]);
    if (this.#searching !== null) this.#rememberedSince.push(remembered);
    await this.#save();
    this.#log(`Arcue remembers Blender ${found.version} at ${found.path}, which an agent found`);
    return { path: found.path, version: found.version };
  }

  #loaded(): Promise<void> {
    this.#loading ??= this.#read();
    return this.#loading;
  }

  async #read(): Promise<void> {
    if (this.#file === null) return;
    const text = await readText(this.#file);
    if (text === null) return;
    const remembered = rememberedIn(text);
    if (remembered === null) this.#log(`Arcue couldn't read ${this.#file}, so it looks for Blender again`);
    else this.#installs = remembered;
  }

  #searchAgain(): Promise<void> {
    this.#searching ??= this.#searchOnce().finally(() => {
      this.#searching = null;
    });
    return this.#searching;
  }

  async #searchOnce(): Promise<void> {
    this.#searchedAt = this.#now();
    this.#rememberedSince = [];
    const before = this.#installs ?? [];
    let found: FoundBlender[];
    try {
      const path = this.#searchPath === null ? null : await this.#searchPath();
      const env = path === null ? this.#search.env : { ...this.#search.env, PATH: path };
      found = await findBlenders({ ...this.#search, env, known: before });
    } catch (error) {
      this.#log(`Arcue couldn't look for Blender: ${String(error)}`);
      if (this.#installs === null) this.#installs = [];
      return;
    }
    const byAgent: Remembered[] = [];
    for (const install of [...before, ...this.#rememberedSince]) {
      if (!install.byAgent || found.some((blender) => blender.key === install.key)) continue;
      if (await stat(install.path).catch(() => null)) byAgent.push(install);
    }
    const next = merged([...found, ...byAgent]);
    const text = (list: readonly BlenderInstall[]) =>
      list.map((install) => `${install.version} ${install.path}`).join("\n");
    if (text(next) !== text(this.#installs ?? [])) {
      this.#log(
        `Arcue found Blender: ${next.map((install) => `${install.version} at ${install.path}`).join(", ") || "none"}`,
      );
    }
    this.#installs = next;
    await this.#save();
  }

  async #save(): Promise<void> {
    const file = this.#file;
    if (file === null || this.#installs === null) return;
    const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    try {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(temporary, `${JSON.stringify({ installs: this.#installs }, null, 2)}\n`);
      await renameWithRetry(temporary, file);
    } catch (error) {
      this.#log(`Arcue couldn't remember where Blender is in ${file}: ${String(error)}`);
    }
  }
}

/** One of each install, newest first. */
function merged(installs: readonly Remembered[]): Remembered[] {
  const byKey = new Map<string, Remembered>();
  for (const install of installs) if (!byKey.has(install.key)) byKey.set(install.key, install);
  return [...byKey.values()].sort(newestFirst).slice(0, MAX_INSTALLS);
}
