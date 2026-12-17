import { type ChildProcess, spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, open, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { homedir, constants as osConstants, setPriority, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, win32 } from "node:path";
import { type BlenderHost, type BlenderInstall, BlenderInstallError, type BlenderOffer } from "@arcue/core";
import { ArcueError } from "@arcue/protocol";
import { type BlenderUnpacker, blenderPlatform, installBlender, partialBlenderBytes } from "./blender-install";
import { BLENDER_RELEASE, type BlenderRelease } from "./blender-release";
import type { Fetch } from "./codex-install";
import { acquireFileLock } from "./file-lock";
import { renameWithRetry } from "./rename-retry";

/** Runs a system program for what it prints; null when it can't start, fails, or takes too long. */
export type ProgramRunner = (command: string, args: readonly string[]) => Promise<string | null>;

export interface BlenderSearch {
  /** The operating system whose places the search looks in. */
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** Where the system's own folders, such as /Applications, /opt or /snap, are: "/" but in tests. */
  root: string;
  /** Asks Spotlight, `plutil` and the registry. Arcue never runs a Blender it finds. */
  run: ProgramRunner;
  /** Folders whose Blenders don't count, such as temporary folders anyone may write to, by their real paths. */
  ignored: readonly string[];
  /** The folder Arcue downloads Blender into, whose installs count first. */
  arcue?: string;
}

/** A Blender found on this computer, with what tells it apart and whether it changed since. */
export interface FoundBlender extends BlenderInstall {
  /** The install's own folder, through links, so that two ways to one Blender count once. */
  key: string;
  size: number;
  modifiedMs: number;
}

/** Blender's id on macOS. */
const BUNDLE_ID = "org.blenderfoundation.blender";
const FLATPAK_ID = "org.blender.Blender";
const RUN_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_CHARS = 64_000;
const MAX_TEXT_BYTES = 256 * 1024;
/** The most installs Arcue keeps, newest first, so the agent's note stays short. */
const MAX_INSTALLS = 12;
/** The most apps Spotlight's answer adds. */
const MAX_SPOTLIGHT = 20;
const VERSION_FOLDER = /^\d+\.\d+$/;

/**
 * Every Blender on this computer, newest first: on the PATH, where installers, stores and Steam put it, where people
 * unpack it, and on macOS wherever Spotlight finds it and on Windows wherever the `.blend` file type opens it. Each
 * counts by its files alone, which tell its version, and none of them runs. The Microsoft Store's Blender is left out:
 * it runs only as `blender-launcher`, which prints nothing and returns before Blender ends.
 */
export async function findBlenders(search: BlenderSearch): Promise<FoundBlender[]> {
  const found = new Map<string, FoundBlender>();
  for (const candidate of new Set(await candidates(search))) {
    const blender = await describeBlender(candidate, search).catch(() => null);
    if (blender !== null && !found.has(blender.key)) found.set(blender.key, blender);
  }
  return [...found.values()].sort(newestFirst).slice(0, MAX_INSTALLS);
}

/**
 * What a program is, when it is Blender, from the files of its install: Blender's app on macOS, or a program named
 * `blender` with its version's folder, such as `4.2`, beside it or in `share/blender`. Null when it isn't, is gone, or
 * is in an ignored folder.
 */
export async function describeBlender(path: string, search: BlenderSearch): Promise<FoundBlender | null> {
  const wrapped = await wrapperInstall(path, search);
  if (wrapped !== null) return ignored(wrapped.key, search) ? null : wrapped;
  const real = await realpath(path).catch(() => null);
  if (real === null || ignored(real, search)) return null;
  const file = await stat(real).catch(() => null);
  if (!file?.isFile()) return null;
  if (search.platform !== "win32" && !(await executable(real))) return null;
  const facts = { size: file.size, modifiedMs: file.mtimeMs };
  const bundle = /^(.*\.app)[\\/]Contents[\\/]MacOS[\\/][^\\/]+$/i.exec(real)?.[1];
  if (bundle !== undefined) {
    const version = await bundleVersion(bundle, search);
    return version === null ? null : { path: real, version, key: folderKey(bundle, search), ...facts };
  }
  if (programName(path, search) !== "blender" && programName(real, search) !== "blender") return null;
  const version = await installVersion(dirname(real));
  return version === null ? null : { path: real, version, key: folderKey(dirname(real), search), ...facts };
}

/**
 * The program of an install that a path names: the program in a macOS app, `blender` in a folder, or `blender` beside
 * the `blender-launcher` Blender's shortcuts open; the path itself otherwise.
 */
export async function programAt(path: string, platform: NodeJS.Platform): Promise<string> {
  const exe = platform === "win32" ? ".exe" : "";
  if (new RegExp(`^blender-launcher${exe.replace(".", "\\.")}$`, "i").test(basename(path))) {
    return join(dirname(path), `blender${exe}`);
  }
  const found = await stat(path).catch(() => null);
  if (!found?.isDirectory()) return path;
  if (/\.app[\\/]?$/i.test(path)) return join(path, "Contents", "MacOS", (await bundleExecutable(path)) ?? "Blender");
  return join(path, `blender${exe}`);
}

/** The folders anyone may write to, which no Blender Arcue keeps may be in, by their real paths. */
export async function temporaryFolders(env: NodeJS.ProcessEnv): Promise<string[]> {
  const given = [tmpdir(), env.TMPDIR, env.TEMP, env.TMP, "/tmp", "/var/tmp", "/private/tmp", "/private/var/folders"];
  const folders = await Promise.all(
    given.filter((folder): folder is string => Boolean(folder)).map((folder) => realpath(folder).catch(() => null)),
  );
  return [...new Set(folders.filter((folder): folder is string => folder !== null))];
}

/** Folders by their real paths, and as given too, for one that is gone or that a link names. */
async function realFolders(given: readonly string[]): Promise<string[]> {
  const real = await Promise.all(given.map((folder) => realpath(folder).catch(() => folder)));
  return [...new Set([...given, ...real])];
}

function ignored(path: string, search: BlenderSearch): boolean {
  const target = folderKey(path, search);
  return search.ignored.some((folder) => {
    const root = folderKey(folder, search);
    return (
      target === root ||
      target.startsWith(root.endsWith("/") || root.endsWith("\\") ? root : `${root}/`) ||
      target.startsWith(`${root}\\`)
    );
  });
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
  if (search.platform === "win32") return path.replaceAll("/", "\\").toLowerCase();
  return search.platform === "darwin" ? path.toLowerCase() : path;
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

/**
 * The start of a small text file, or null when it can't be read or is no file, such as a pipe, which would otherwise
 * hold the read forever.
 */
async function readText(path: string): Promise<string | null> {
  try {
    const file = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
    try {
      if (!(await file.stat()).isFile()) return null;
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
  const name = plist === null ? null : plistString(plist, "CFBundleExecutable");
  return name !== null && /^[^\\/]+$/.test(name) && name !== "." && name !== ".." ? name : null;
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

/** Every program that may be Blender, from the places this operating system's Blenders are found in. */
async function candidates(search: BlenderSearch): Promise<string[]> {
  const { env, platform } = search;
  const home = (platform === "win32" ? env.USERPROFILE || env.HOME : env.HOME || env.USERPROFILE) || homedir();
  const system = (...parts: string[]) => join(search.root, ...parts);
  const program = platform === "win32" ? "blender.exe" : "blender";
  const separator = platform === "win32" ? ";" : ":";
  const pathFolders = (env.PATH ?? env.Path ?? "").split(separator).filter((folder) => isAbsolute(folder));
  const found = search.arcue === undefined ? [] : await arcueInstalls(search.arcue, platform);
  found.push(...pathFolders.map((folder) => join(folder, program)));
  if (platform === "darwin") {
    for (const folder of [system("Applications"), join(home, "Applications")]) found.push(...(await appsIn(folder)));
    for (const steam of await steamLibraries([join(home, "Library", "Application Support", "Steam")])) {
      found.push(...(await appsIn(join(steam, "steamapps", "common"))));
    }
    found.push(...(await spotlight(search)));
  } else if (platform === "win32") {
    const programFiles = [env.ProgramW6432, env.ProgramFiles, env["ProgramFiles(x86)"]].filter(
      (folder): folder is string => Boolean(folder),
    );
    found.push(...(await fileTypePrograms(search)));
    const scoop = [
      env.SCOOP || join(home, "scoop"),
      env.SCOOP_GLOBAL || (env.ProgramData && join(env.ProgramData, "scoop")),
    ];
    for (const folder of scoop) {
      if (!folder) continue;
      for (const app of await folders(join(folder, "apps"))) {
        if (/^blender/i.test(app)) found.push(join(folder, "apps", app, "current", program));
      }
    }
    for (const steam of await steamLibraries(programFiles.map((folder) => join(folder, "Steam")))) {
      found.push(join(steam, "steamapps", "common", "Blender", program));
    }
    const unpacked = [...programFiles, ...["", "Downloads", "Desktop", "Documents"].map((name) => join(home, name))];
    found.push(...(await unpackedIn(unpacked, program)));
  } else {
    for (const flatpak of [system("var", "lib", "flatpak"), join(home, ".local", "share", "flatpak")]) {
      found.push(join(flatpak, "exports", "bin", FLATPAK_ID));
    }
    found.push(system("snap", "bin", "blender"), system("var", "lib", "snapd", "snap", "bin", "blender"));
    const applications = [
      join(home, ".local", "share", "applications"),
      system("usr", "share", "applications"),
      system("usr", "local", "share", "applications"),
    ];
    found.push(...(await desktopEntries(applications)));
    const steamRoots = [
      join(home, ".local", "share", "Steam"),
      join(home, ".steam", "steam"),
      join(home, ".var", "app", "com.valvesoftware.Steam", ".local", "share", "Steam"),
    ];
    for (const steam of await steamLibraries(steamRoots)) {
      found.push(join(steam, "steamapps", "common", "Blender", program));
    }
    const homeFolders = ["Applications", "applications", "Downloads", "Desktop", "opt", "bin", "apps", "software"];
    const unpacked = ["", ...homeFolders, "programs", "tools", join(".local", "opt"), join(".local", "share")].map(
      (name) => join(home, name),
    );
    unpacked.push(system("opt"), system("usr", "local"), system("usr", "local", "share"));
    found.push(...(await unpackedIn(unpacked, program)));
  }
  return found;
}

/** The programs of the Blenders Arcue downloaded, each in a folder named as blender.org names its download. */
async function arcueInstalls(folder: string, platform: NodeJS.Platform): Promise<string[]> {
  const found: string[] = [];
  for (const name of await folders(folder)) {
    if (!/^blender-\d/.test(name)) continue;
    const install = join(folder, name);
    if (platform === "darwin") found.push(await programAt(join(install, "Blender.app"), "darwin"));
    else found.push(join(install, platform === "win32" ? "blender.exe" : "blender"));
  }
  return found;
}

/** The programs of the macOS apps named like Blender in a folder, and in its folders named like Blender. */
async function appsIn(folder: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of await folders(folder)) {
    if (!/blender/i.test(name)) continue;
    const inside = join(folder, name);
    if (/\.app$/i.test(name)) {
      found.push(await programAt(inside, "darwin"));
      continue;
    }
    for (const app of await folders(inside)) {
      if (/\.app$/i.test(app)) found.push(await programAt(join(inside, app), "darwin"));
    }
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
      for (const child of await folders(inside)) {
        if (/^blender/i.test(child)) found.push(join(inside, child, programName));
      }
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
        if (isAbsolute(program)) found.push(await programAt(program, "linux"));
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
  for (const match of (listed ?? "").matchAll(/\b(blender\.\d+\.\d+|blendfile)\b/gi)) {
    ids.add((match[1] ?? "").toLowerCase());
  }
  const found: string[] = [];
  for (const id of ids) {
    const output = await search.run(reg, ["query", `HKCR\\${id}\\shell\\open\\command`, "/ve"]);
    const line = /REG_(?:EXPAND_)?SZ\s+(.+)$/m.exec(output ?? "")?.[1]?.trim();
    const program =
      line === undefined ? null : (/^"([^"]+)"/.exec(line)?.[1] ?? /^(.+?\.exe)\b/i.exec(line)?.[1] ?? null);
    if (program === null) continue;
    const expanded = program.replace(/%([^%]+)%/g, (whole, name: string) => search.env[name] ?? whole);
    found.push(await programAt(expanded, "win32"));
  }
  return found;
}

/**
 * Runs a system program at below-normal priority with no window, for at most a few seconds, and gives what it printed;
 * null when it couldn't start, failed or took too long.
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
  /**
   * An agent found it, Arcue downloaded it or the person showed Arcue where it is, which a search may not find, so later
   * searches keep it while it is still Blender. Builds before Arcue downloaded Blender keep only these.
   */
  byAgent?: boolean;
  /** The person showed Arcue where it is, so later searches keep it while it is still Blender. */
  byPerson?: boolean;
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
    const { path, version, key, size, modifiedMs, byAgent, byPerson } = entry as Record<string, unknown>;
    if (typeof path !== "string" || typeof version !== "string" || typeof key !== "string") return null;
    if (typeof size !== "number" || typeof modifiedMs !== "number") return null;
    remembered.push({
      path,
      version,
      key,
      size,
      modifiedMs,
      ...(byAgent === true ? { byAgent } : {}),
      ...(byPerson === true ? { byPerson } : {}),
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
  /** Where and how to search; this computer by default, ignoring its temporary folders. */
  search?: Partial<BlenderSearch>;
  /** The PATH to search, such as the login shell's, which an app the Dock or Start menu started lacks. */
  searchPath?: () => Promise<string>;
  /** How long a search counts before `installs` starts another in the background. Defaults to 10 minutes. */
  freshMs?: number;
  now?: () => number;
  /** How the download of Blender reaches the internet, such as Electron's `net.fetch`. */
  fetch?: Fetch;
  /** The Blender Arcue downloads; the pinned release by default. */
  release?: BlenderRelease;
  /** The computer Arcue downloads Blender for, as `${process.platform}-${process.arch}` names it. */
  downloadPlatform?: string;
  /** Unpacks the download; the system's own tools by default. */
  unpack?: BlenderUnpacker;
}

const FRESH_MS = 10 * 60_000;
const NO_BUILDS: Readonly<Record<string, string>> = {
  "linux-arm64": "Blender has no download for Linux on Arm.",
  "darwin-x64": "Blender has no download for Macs with Intel chips.",
};
const STORE_BLENDER =
  "This is the Microsoft Store's Blender, which runs scripts without printing anything and returns before it ends. Ask the person to install Blender from blender.org.";

/**
 * Knows the Blenders on this computer: those it remembers from the last search at once, then those a search in the
 * background finds, and those agents found that searches don't. It never runs a Blender.
 */
export class NodeBlenderHost implements BlenderHost {
  readonly #file: string | null;
  readonly #log: (message: string) => void;
  readonly #search: Omit<BlenderSearch, "ignored"> & { ignored: readonly string[] | null };
  readonly #freshMs: number;
  readonly #now: () => number;
  readonly #searchPath: (() => Promise<string>) | null;
  /** Where Arcue downloads Blender, or null without a data folder. */
  readonly #downloads: string | null;
  readonly #fetch: Fetch | undefined;
  readonly #release: BlenderRelease;
  readonly #downloadPlatform: string;
  readonly #unpack: BlenderUnpacker | undefined;
  #installs: Remembered[] | null = null;
  /** The real path of the folder Arcue downloads Blender to, which installs' keys use, once it exists. */
  #realDownloads: string | null = null;
  #loading: Promise<void> | null = null;
  #searching: Promise<void> | null = null;
  #checking: Promise<Remembered[]> | null = null;
  #searchedAt = Number.NEGATIVE_INFINITY;
  /** What agents found while the search running now ran, which it keeps too. */
  #rememberedSince: Remembered[] = [];
  #disposed = false;

  constructor(options: NodeBlenderHostOptions = {}) {
    const env = options.env ?? process.env;
    this.#file = options.dataFolder ? join(options.dataFolder, "agents", "blender.json") : null;
    this.#downloads = options.dataFolder ? join(options.dataFolder, "blender") : null;
    this.#fetch = options.fetch;
    this.#release = options.release ?? BLENDER_RELEASE;
    this.#downloadPlatform = options.downloadPlatform ?? `${process.platform}-${process.arch}`;
    this.#unpack = options.unpack;
    this.#log = options.log ?? (() => undefined);
    this.#search = {
      platform: process.platform,
      env,
      root: "/",
      run: (command, args) => runProgram(command, args, env),
      ...(this.#downloads === null ? {} : { arcue: this.#downloads }),
      ...options.search,
      ignored: options.search?.ignored ?? null,
    };
    this.#freshMs = options.freshMs ?? FRESH_MS;
    this.#now = options.now ?? Date.now;
    this.#searchPath = options.searchPath ?? null;
  }

  find(): void {
    this.#disposed = false;
    this.#searchFirst();
  }

  async installs(): Promise<readonly BlenderInstall[] | null> {
    await this.#loaded();
    if (this.#installs === null) {
      this.#searchFirst();
      return null;
    }
    this.#checking ??= this.#check(this.#installs).finally(() => {
      this.#checking = null;
    });
    return (await this.#checking).map((install) => this.#described(install));
  }

  /** Resolves once the search running now ends, after the first search when none ran yet. */
  async searched(): Promise<void> {
    await this.#loaded();
    if (this.#searching !== null) await this.#searching;
    else if (this.#installs === null) await this.#searchAgain();
  }

  get offer(): BlenderOffer | null {
    const platform = blenderPlatform(this.#downloadPlatform);
    if (this.#downloads === null || platform === null) return null;
    return { version: this.#release.version, bytes: this.#release.files[platform].bytes };
  }

  get noOffer(): string | null {
    if (this.offer !== null) return null;
    if (this.#downloads === null) return "Arcue can't download Blender here.";
    return NO_BUILDS[this.#downloadPlatform] ?? "Blender has no download for this computer.";
  }

  async partial(): Promise<number> {
    if (this.#downloads === null) return 0;
    return partialBlenderBytes(this.#downloads, this.#release, this.#downloadPlatform);
  }

  /**
   * Downloads the pinned Blender into Arcue's own folder, one download at a time on this computer, and knows it from
   * then on.
   */
  async install(options: {
    progress(received: number, total: number): void;
    signal: AbortSignal;
  }): Promise<BlenderInstall> {
    const folder = this.#downloads;
    if (folder === null) throw new BlenderInstallError("unsupported", "Arcue can't download Blender here.");
    const unlock = await lockDownloads(folder);
    try {
      const program = await installBlender({
        folder,
        progress: options.progress,
        signal: options.signal,
        release: this.#release,
        platform: this.#downloadPlatform,
        ...(this.#fetch ? { fetch: this.#fetch } : {}),
        ...(this.#unpack ? { unpack: this.#unpack } : {}),
      });
      const described = await describeBlender(program, await this.#searchIn());
      if (described === null) {
        throw new BlenderInstallError("other", "The Blender download isn't the build Arcue expects.");
      }
      const found: Remembered = { ...described, byAgent: true };
      this.#realDownloads = await realpath(folder).catch(() => null);
      await this.#loaded();
      this.#installs = merged([...(this.#installs ?? []).filter((install) => install.key !== found.key), found]);
      if (this.#searching !== null) this.#rememberedSince.push(found);
      await this.#save();
      this.#log(`Arcue downloaded Blender ${found.version} to ${found.path}`);
      return this.#described(found);
    } finally {
      await unlock();
    }
  }

  async remember(
    given: string,
    outside: readonly string[] = [],
    by: "agent" | "person" = "agent",
  ): Promise<BlenderInstall> {
    const path = given.trim().replace(/^(["'])(.*)\1$/, "$2");
    const platform = this.#search.platform;
    if (!isAbsolute(path)) throw new ArcueError("invalid-input", "Give Blender's absolute path.");
    if (platform === "win32" && /^[\\/]{2}/.test(path)) {
      throw new ArcueError("invalid-input", "Arcue keeps only a Blender on this computer's own drives.");
    }
    if (platform === "win32" && /[\\/]WindowsApps[\\/]/i.test(path)) {
      throw new ArcueError("invalid-input", STORE_BLENDER);
    }
    const search = await this.#searchIn();
    const found = await describeBlender(await programAt(path, platform), search);
    if (found === null) {
      throw new ArcueError(
        "invalid-input",
        `Arcue can't tell that ${path} is Blender: it looks for Blender's program with its version's folder, such as 4.2, beside it, or for Blender's app on macOS, outside temporary folders.`,
      );
    }
    const work = { ...search, ignored: await realFolders(outside) };
    if (ignored(found.path, work) || ignored(found.key, work)) {
      throw new ArcueError(
        "invalid-input",
        "Arcue keeps no Blender from a folder where chats change files, such as a model's project folder. Run it from there yourself.",
      );
    }
    await this.#loaded();
    const known = this.#installs?.find((install) => install.key === found.key && install.version === found.version);
    if (known !== undefined && (by === "agent" || known.byPerson)) return this.#described(known);
    const remembered: Remembered =
      by === "person" ? { ...(known ?? found), byAgent: true, byPerson: true } : { ...found, byAgent: true };
    this.#installs = merged([...(this.#installs ?? []).filter((install) => install.key !== found.key), remembered]);
    if (this.#searching !== null) this.#rememberedSince.push(remembered);
    await this.#save();
    this.#log(
      `Arcue remembers Blender ${found.version} at ${found.path}, which ${by === "person" ? "the person showed it" : "an agent found"}`,
    );
    return this.#described(remembered);
  }

  /** An install as callers see it, with where Arcue got it from. */
  #described(install: Remembered): BlenderInstall {
    const downloads = [this.#downloads, this.#realDownloads].filter((folder) => folder !== null);
    const work = { ...this.#search, ignored: downloads };
    const source =
      downloads.length > 0 && ignored(install.key, work) ? "downloaded" : install.byPerson ? "located" : undefined;
    return { path: install.path, version: install.version, ...(source ? { source } : {}) };
  }

  /** Stops writing what it finds until `find` is called again, as when the core stops. */
  dispose(): void {
    this.#disposed = true;
  }

  /**
   * The installs that are still there, all checked at once. One that is gone or changed, or a search that is old, starts
   * a search in the background.
   */
  async #check(list: Remembered[]): Promise<Remembered[]> {
    const files = await Promise.all(list.map((install) => stat(install.path).catch(() => null)));
    const present = list.filter((_, index) => files[index] !== null);
    const changed = files.some((file, index) => {
      const install = list[index];
      return (
        file === null || (install !== undefined && (file.size !== install.size || file.mtimeMs !== install.modifiedMs))
      );
    });
    if (this.#installs === list && present.length !== list.length) {
      this.#installs = present;
      void this.#save();
    }
    if (changed || this.#now() - this.#searchedAt > this.#freshMs) void this.#searchAgain();
    return present;
  }

  #searchFirst(): void {
    void this.#loaded().then(() => {
      if (this.#searching === null && this.#searchedAt === Number.NEGATIVE_INFINITY) void this.#searchAgain();
    });
  }

  #loaded(): Promise<void> {
    this.#loading ??= this.#read().then(async (remembered) => {
      if (remembered !== null && this.#installs === null) this.#installs = remembered;
      if (this.#downloads !== null) this.#realDownloads ??= await realpath(this.#downloads).catch(() => null);
    });
    return this.#loading;
  }

  async #read(): Promise<Remembered[] | null> {
    if (this.#file === null) return null;
    const text = await readText(this.#file);
    if (text === null) return null;
    const remembered = rememberedIn(text);
    if (remembered === null) this.#log(`Arcue couldn't read ${this.#file}, so it looks for Blender again`);
    return remembered;
  }

  async #searchIn(): Promise<BlenderSearch> {
    return { ...this.#search, ignored: this.#search.ignored ?? (await temporaryFolders(this.#search.env)) };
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
    let found: FoundBlender[];
    let search: BlenderSearch;
    try {
      const path = this.#searchPath === null ? null : await this.#searchPath();
      search = await this.#searchIn();
      if (path !== null) search = { ...search, env: { ...search.env, PATH: path } };
      found = await findBlenders(search);
    } catch (error) {
      this.#log(`Arcue couldn't look for Blender: ${String(error)}`);
      if (this.#installs === null) this.#installs = [];
      return;
    }
    const earlier = [...(this.#installs ?? []), ...((await this.#read()) ?? []), ...this.#rememberedSince];
    const kept = await this.#stillBlender(earlier, found, search);
    const shown = new Set(earlier.filter((install) => install.byPerson).map((install) => install.key));
    const next = merged([
      ...found.map((install) => (shown.has(install.key) ? { ...install, byPerson: true } : install)),
      ...kept,
    ]);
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

  /**
   * The installs agents found or the person showed Arcue that a search didn't, described again from their files, while
   * they are Blender.
   */
  async #stillBlender(
    installs: readonly Remembered[],
    found: readonly FoundBlender[],
    search: BlenderSearch,
  ): Promise<Remembered[]> {
    const kept: Remembered[] = [];
    for (const install of installs) {
      if (!install.byAgent && !install.byPerson) continue;
      if ([...found, ...kept].some((other) => other.key === install.key)) continue;
      const now = await describeBlender(install.path, search).catch(() => null);
      if (now === null) continue;
      kept.push({
        ...now,
        ...(install.byAgent ? { byAgent: true } : {}),
        ...(install.byPerson ? { byPerson: true } : {}),
      });
    }
    return kept;
  }

  async #save(): Promise<void> {
    const file = this.#file;
    if (file === null || this.#installs === null || this.#disposed) return;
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

/** Takes the download folder for one download at a time, from any Arcue on this computer. */
async function lockDownloads(folder: string): Promise<() => Promise<void>> {
  try {
    await mkdir(folder, { recursive: true });
    return await acquireFileLock(join(folder, ".download.lock"), { timeoutMs: 0, label: "the Blender download" });
  } catch (error) {
    if (error instanceof ArcueError && error.code === "timeout") {
      throw new BlenderInstallError("other", "Arcue is getting Blender in another window already.");
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new BlenderInstallError("other", `Arcue can't write to its data folder: ${message}`);
  }
}

/** One of each install, newest first. */
function merged(installs: readonly Remembered[]): Remembered[] {
  const byKey = new Map<string, Remembered>();
  for (const install of installs) if (!byKey.has(install.key)) byKey.set(install.key, install);
  return [...byKey.values()].sort(newestFirst).slice(0, MAX_INSTALLS);
}
