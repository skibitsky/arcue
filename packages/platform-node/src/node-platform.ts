import { createHash, randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { unwatchFile, watchFile } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import type {
  AgentHost,
  Clock,
  Database,
  DirectoryEntry,
  EntryKind,
  FileChange,
  FileStat,
  ImportWorker,
  Platform,
  Unlock,
} from "@arcue/core";
import { basename, dirname, findGitRoot, joinPath, normalizePath } from "@arcue/core";
import { ArcueError, LOCKS_FOLDER } from "@arcue/protocol";
import { acquireFileLock } from "./file-lock";
import { FolderWatchers, isFolder } from "./folder-watchers";
import type { PathStyle } from "./native-paths";
import { fromNativePath, hostPathStyle, toNativePath } from "./native-paths";
import { DATABASE_FILE, openNodeDatabase } from "./node-database";

export interface NodePlatformOptions {
  /** Holds settings, and review data for assets outside a git repository, such as the desktop app's user data. */
  appDataDir: string;
  startImportWorker: () => ImportWorker;
  /** Writes text to the system clipboard. Without it, `writeClipboard` rejects and the window writes the text. */
  writeClipboard?: (text: string) => Promise<void>;
  clock?: Clock;
  /** Defaults to the host's. Tests use it to check Windows path handling. */
  pathStyle?: PathStyle;
  /** How long one other holder may keep a lock before `lock` rejects as "timeout". Defaults to 15 seconds. */
  lockTimeoutMs?: number;
  /** Runs agents, such as a `NodeAgentHost`. Without it the person cannot chat with an agent. */
  agents?: AgentHost;
  /**
   * Gives the core Arcue's database, `arcue.db` in `appDataDir`, as the desktop app and `arcue serve` do. Without it,
   * as for `arcue inspect`, which writes nothing, the core keeps none.
   */
  database?: boolean;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimer(delayMs, callback) {
    const handle = setTimeout(callback, delayMs);
    return () => clearTimeout(handle);
  },
};

const RENAME_ATTEMPTS = 5;
/**
 * How often removing a folder tries again, and how far apart, when another program holds a file in it for a moment, as
 * antivirus and indexing do on Windows.
 */
const REMOVE_RETRIES = 5;
const REMOVE_RETRY_MS = 50;
const POLL_INTERVAL_MS = 1000;
const LOCK_TIMEOUT_MS = 15_000;

/** The `Platform` on Node's file system. Paths use "/" separators on every system and are converted at the edge. */
export class NodePlatform implements Platform {
  readonly appDataDir: string;
  readonly clock: Clock;
  readonly #startImportWorker: () => ImportWorker;
  readonly #writeClipboard: ((text: string) => Promise<void>) | null;
  readonly #style: PathStyle;
  readonly #folders = new FolderWatchers();
  readonly #lockTimeoutMs: number;
  readonly agents: AgentHost | undefined;
  readonly openDatabase: ((log: (message: string) => void) => Database) | undefined;

  constructor(options: NodePlatformOptions) {
    this.#style = options.pathStyle ?? hostPathStyle;
    this.appDataDir = normalizePath(options.appDataDir);
    this.clock = options.clock ?? systemClock;
    this.#startImportWorker = options.startImportWorker;
    this.#writeClipboard = options.writeClipboard ?? null;
    this.#lockTimeoutMs = options.lockTimeoutMs ?? LOCK_TIMEOUT_MS;
    this.agents = options.agents;
    this.openDatabase = options.database
      ? (log) => openNodeDatabase(this.#native(joinPath(this.appDataDir, DATABASE_FILE)), log)
      : undefined;
  }

  async readFile(path: string): Promise<Uint8Array> {
    const bytes = await this.#call(path, (native) => readFile(native));
    return new Uint8Array(bytes);
  }

  readText(path: string): Promise<string> {
    return this.#call(path, (native) => readFile(native, "utf8"));
  }

  async writeFile(path: string, data: Uint8Array | string): Promise<void> {
    await this.mkdir(dirname(path));
    await this.#call(path, (native) => writeFile(native, data));
  }

  async writeFileAtomic(path: string, data: Uint8Array | string): Promise<void> {
    await this.mkdir(dirname(path));
    const temporary = joinPath(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
    try {
      await this.#call(temporary, (native) => writeFile(native, data, { flush: true }));
      await this.#call(path, (native) => renameWithRetry(this.#native(temporary), native));
    } catch (error) {
      await rm(this.#native(temporary), { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async exists(path: string): Promise<boolean> {
    return (await this.stat(path)) !== null;
  }

  async stat(path: string): Promise<FileStat | null> {
    const stats = await this.#lstat(path);
    if (!stats) return null;
    const kind = kindOf(stats);
    return { kind, size: kind === "file" ? stats.size : 0, modifiedMs: stats.mtimeMs };
  }

  async mkdir(path: string): Promise<void> {
    await this.#call(path, (native) => mkdir(native, { recursive: true }));
  }

  async list(path: string): Promise<DirectoryEntry[]> {
    const entries = await this.#call(path, (native) => readdir(native, { withFileTypes: true }));
    return entries
      .map((entry): DirectoryEntry => ({ name: entry.name, kind: kindOf(entry) }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  async remove(path: string): Promise<void> {
    const target = normalizePath(path);
    if (dirname(target) === target) throw new ArcueError("invalid-input", "The root folder cannot be removed.");
    await this.#call(target, (native) =>
      rm(native, { recursive: true, force: true, maxRetries: REMOVE_RETRIES, retryDelay: REMOVE_RETRY_MS }),
    );
  }

  async removeEmptyFolder(path: string): Promise<void> {
    await this.#call(path, (native) => rmdir(native));
  }

  async rename(from: string, to: string): Promise<void> {
    if (await this.#lstat(to)) throw new ArcueError("conflict", `${to} already exists.`);
    await this.mkdir(dirname(to));
    await this.#call(from, (native) => renameWithRetry(native, this.#native(to)));
  }

  watch(path: string, listener: (change: FileChange) => void): () => void {
    return watchPath(normalizePath(path), (native) => this.#native(native), this.#folders, listener);
  }

  /** Compares the device and file numbers of what the paths reach, or their real paths where the file system has none. */
  async sameFile(a: string, b: string): Promise<boolean> {
    const reached = (path: string) => stat(this.#native(path), { bigint: true }).catch(() => null);
    const [first, second] = await Promise.all([reached(a), reached(b)]);
    if (first === null || second === null) return false;
    if (first.ino !== 0n && second.ino !== 0n) return first.dev === second.dev && first.ino === second.ino;
    const real = (path: string) => realpath(this.#native(path)).catch(() => null);
    const [left, right] = await Promise.all([real(a), real(b)]);
    return left !== null && left === right;
  }

  findWorkspaceRoot(path: string): Promise<string | null> {
    return findGitRoot(path, (candidate) => this.exists(candidate));
  }

  /** Takes a lock file in the app data folder's `locks` folder, named after the canonical folder and the lock's name. */
  async lock(folder: string, name: string): Promise<Unlock> {
    const key = createHash("sha256")
      .update(`${await this.#canonical(folder)}\n${name}`)
      .digest("hex")
      .slice(0, 32);
    const file = joinPath(this.appDataDir, LOCKS_FOLDER, `${key}.lock`);
    return acquireFileLock(this.#native(file), { timeoutMs: this.#lockTimeoutMs, label: `the ${name} of ${folder}` });
  }

  startImportWorker(): ImportWorker {
    return this.#startImportWorker();
  }

  async writeClipboard(text: string): Promise<void> {
    if (!this.#writeClipboard) throw new ArcueError("unavailable", "This host has no clipboard; the window writes it.");
    await this.#writeClipboard(text);
  }

  #native(path: string): string {
    return toNativePath(path, this.#style);
  }

  /**
   * The folder with the links in it resolved as far as it exists, in Unicode NFC and lower case, so that every
   * spelling of one folder, and a folder that does not exist yet behind a link, locks the same.
   */
  async #canonical(folder: string): Promise<string> {
    const missing: string[] = [];
    let existing = normalizePath(folder);
    for (;;) {
      const real = await realpath(this.#native(existing)).catch(() => null);
      if (real !== null) {
        existing = fromNativePath(real, this.#style);
        break;
      }
      const parent = dirname(existing);
      if (parent === existing) break;
      missing.unshift(basename(existing));
      existing = parent;
    }
    return joinPath(existing, ...missing)
      .normalize("NFC")
      .toLowerCase();
  }

  async #lstat(path: string): Promise<Stats | null> {
    try {
      return await lstat(this.#native(path));
    } catch (error) {
      if (isMissing(error)) return null;
      throw toArcueError(error, path);
    }
  }

  async #call<Value>(path: string, action: (native: string) => Promise<Value>): Promise<Value> {
    try {
      return await action(this.#native(path));
    } catch (error) {
      throw toArcueError(error, path);
    }
  }
}

function kindOf(entry: { isSymbolicLink(): boolean; isDirectory(): boolean }): EntryKind {
  if (entry.isSymbolicLink()) return "symlink";
  return entry.isDirectory() ? "directory" : "file";
}

function codeOf(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

function isMissing(error: unknown): boolean {
  const code = codeOf(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

function toArcueError(error: unknown, path: string): ArcueError {
  if (error instanceof ArcueError) return error;
  const code = codeOf(error);
  const message = error instanceof Error ? error.message : String(error);
  if (isMissing(error)) return new ArcueError("not-found", `${path} does not exist.`, { cause: error });
  if (code === "EISDIR" || code === "EEXIST" || code === "ENOTEMPTY") {
    return new ArcueError("conflict", `${path}: ${message}`, { cause: error });
  }
  if (code === "EACCES" || code === "EPERM" || code === "EROFS")
    return new ArcueError("forbidden", `${path}: ${message}`, { cause: error });
  return new ArcueError("internal", `${path}: ${message}`, { cause: error });
}

/** Windows refuses a rename while another program, such as a virus scanner, holds the target open; it retries. */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = codeOf(error);
      if (attempt >= RENAME_ATTEMPTS || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 20));
    }
  }
}

/**
 * Watches the folder that holds `path`, which also sees an atomic replace, as a removal and creation or as a rename.
 * While that folder does not exist yet, it watches the nearest folder above it and moves down as folders appear.
 * Files in one folder share its watch. When the system cannot watch at all, it polls the file from then on instead.
 */
function watchPath(
  path: string,
  native: (path: string) => string,
  folders: FolderWatchers,
  listener: (change: FileChange) => void,
): () => void {
  const name = basename(path);
  const parent = dirname(path);
  let unlisten: (() => void) | null = null;
  let watching: string | null = null;
  let polling = false;
  let stopped = false;
  let existed: boolean | null = null;
  let checking = Promise.resolve();

  const report = () => {
    checking = checking.then(async () => {
      const present = await lstat(native(path)).then(
        () => true,
        () => false,
      );
      if (stopped) return;
      if (!present) void arm();
      const before = existed;
      existed = present;
      if (!present && before === false) return;
      listener({ path, kind: !present ? "removed" : before ? "changed" : "created" });
    });
  };

  const poll = () => {
    if (polling || stopped) return;
    unlisten?.();
    unlisten = null;
    watching = null;
    polling = true;
    watchFile(native(path), { interval: POLL_INTERVAL_MS }, report);
  };

  /** The folder's watch ended, as when Linux drops the watch of a removed folder, so watching moves up. */
  const ended = () => {
    unlisten = null;
    watching = null;
    if (!stopped) void arm().then(report);
  };

  const arm = async () => {
    let folder = parent;
    while (!(await isFolder(native(folder)))) {
      const up = dirname(folder);
      if (up === folder) return poll();
      folder = up;
    }
    if (stopped || polling || folder === watching) return;
    unlisten?.();
    unlisten = null;
    watching = folder;
    const changed = folder === parent ? report : () => void arm().then(report);
    try {
      unlisten = folders.listen(native(folder), { name: folder === parent ? name : null, changed, ended });
    } catch {
      watching = null;
      poll();
      return;
    }
    if (folder !== parent) void arm().then(report);
  };

  void lstat(native(path)).then(
    () => {
      existed ??= true;
    },
    () => {
      existed ??= false;
    },
  );
  void arm();
  return () => {
    stopped = true;
    unlisten?.();
    if (polling) unwatchFile(native(path), report);
  };
}
