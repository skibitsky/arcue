import type { AgentProvider, ToolServer } from "@arcue/agents";
import type { MessageEndpoint } from "@arcue/protocol";

/** A "symlink" entry is a symbolic link, or on Windows a junction, reported as itself and never followed. */
export type EntryKind = "file" | "directory" | "symlink";

export interface FileStat {
  kind: EntryKind;
  size: number;
  modifiedMs: number;
}

export interface DirectoryEntry {
  name: string;
  kind: EntryKind;
}

export interface FileChange {
  kind: "created" | "changed" | "removed";
  path: string;
}

export interface Clock {
  /** Milliseconds since the Unix epoch. */
  now(): number;
  /** Process-local milliseconds for durations and delays. Never store or compare across processes. */
  monotonicMs(): number;
  /** Calls `callback` once after `delayMs`; the returned function cancels it. */
  setTimer(delayMs: number, callback: () => void): () => void;
}

/** Lets go of a lock that `Platform.lock` took. It never rejects, and a second call does nothing. */
export type Unlock = () => Promise<void>;

/** A started import worker. The core talks to it with the requests in `importRequests`. */
export interface ImportWorker {
  endpoint: MessageEndpoint;
  terminate(): void;
}

/** Runs agents' programs on this computer. */
export interface AgentHost {
  /**
   * Creates the agents this host runs, one of each kind, the first the one a new chat uses. The core calls it once and
   * disposes them with itself.
   */
  createProviders(context: { clock: Clock; log(message: string): void }): AgentProvider[];
  /** Arcue's own tools, which chats give their agent, or null when this host has none to give. */
  readonly tools?: ToolServer | null;
  /** Finds Blender on this computer for chats' agents, or null when this host doesn't look. */
  readonly blender?: BlenderHost | null;
}

/** A Blender on this computer: the program an agent runs, as the operating system writes its path, and its version. */
export interface BlenderInstall {
  path: string;
  /** Such as "4.2.3", or "4.2" when only the version's folder tells it. */
  version: string;
  /** "downloaded" when Arcue downloaded it, "located" when the person showed Arcue where it is; absent when found. */
  source?: "downloaded" | "located";
}

/** The Blender Arcue can download for this computer, with how many bytes its download takes. */
export interface BlenderOffer {
  version: string;
  bytes: number;
}

/** Knows where Blender is on this computer. */
export interface BlenderHost {
  /** Starts looking for Blender in the background, unless it has already. */
  find(): void;
  /**
   * Every Blender known now, newest first, each checked to still be there; null while the first search runs and no
   * earlier one is remembered. One that is gone or changed starts a search in the background.
   */
  installs(): Promise<readonly BlenderInstall[] | null>;
  /**
   * Keeps a Blender that an agent found, after checking by its files, without running it, that it is Blender. Rejects
   * "invalid-input" when it isn't, or when it is in one of the `outside` folders, which agents change files in.
   */
  remember(path: string, outside: readonly string[], by?: "agent" | "person"): Promise<BlenderInstall>;
  /** Resolves once the search running now ends, at once when none runs. */
  searched?(): Promise<void>;
  /** The Blender this host can download for this computer, or null when there is none for it. */
  readonly offer?: BlenderOffer | null;
  /** Why there is nothing to download, in words for the person, such as "Blender has no download for Linux on Arm." */
  readonly noOffer?: string | null;
  /** How many bytes a download that stopped left, which the next one picks up from. */
  partial?(): Promise<number>;
  /**
   * Downloads the offered Blender into Arcue's own folder and keeps it, once the person asked. Rejects with a
   * `BlenderInstallError`.
   */
  install?(options: { progress(received: number, total: number): void; signal: AbortSignal }): Promise<BlenderInstall>;
  /** Stops writing what it finds until `find` is called again, as when the core stops. */
  dispose?(): void;
}

/** A value SQLite keeps in a column or binds to a `?` parameter. */
export type SqlValue = null | number | bigint | string | Uint8Array;

/** One row a statement returned, by column name. */
export type SqlRow = Readonly<Record<string, SqlValue>>;

/**
 * Arcue's own SQLite database, `arcue.db` in the app data folder, which keeps what belongs to the install rather than to
 * one model, such as projects and chats. Every core that uses the same app data folder opens the same file in WAL mode:
 * reading never waits, and a write waits a few seconds at most for another core's write to end, then throws. Calls are
 * synchronous, so a transaction never spans an `await`. Statements take positional `?` parameters.
 */
export interface Database {
  /** Runs SQL that returns no rows, such as a schema change, `BEGIN` or `COMMIT`. */
  exec(sql: string): void;
  /** Runs one statement; `changes` counts the rows it inserted, updated or deleted. */
  run(sql: string, params?: readonly SqlValue[]): { changes: number };
  /** The first row one statement returns, or undefined when it returns none. */
  get(sql: string, params?: readonly SqlValue[]): SqlRow | undefined;
  /** Every row one statement returns. */
  all(sql: string, params?: readonly SqlValue[]): SqlRow[];
  /** Lets go of the file. Calls after it throw. */
  close(): void;
  /**
   * Copies the database, which is on schema `schema`, into a backup file beside it with `VACUUM INTO`, replacing an
   * earlier backup of that schema, and removes the backups of all but the newest `keep` schemas. Returns the backup's
   * file name. Absent for a database that is no file of its own.
   */
  backUp?(schema: number, keep: number): string;
}

/**
 * Everything the core needs from its host, and the only way it reaches files, time, workers or the clipboard.
 * Paths are absolute and use "/" separators, such as "/work/game/Hero.fbx", "C:/work/Hero.fbx" or
 * "//server/share/Hero.fbx". Missing paths reject with an `ArcueError` whose code is "not-found".
 *
 * `stat`, `exists`, `list` and `remove` have lstat semantics: a symbolic link at the path itself is reported, checked
 * or removed as a link and never followed, as Node's `fs.lstat` does. Links in the folders above the path, and in
 * `readFile`, `readText`, `writeFile` and `mkdir`, are followed as the host's file system follows them. The core
 * checks every path it takes from an asset or a review file for links before reading it.
 */
export interface Platform {
  readFile(path: string): Promise<Uint8Array>;
  readText(path: string): Promise<string>;
  /** Creates missing parent folders. */
  writeFile(path: string, data: Uint8Array | string): Promise<void>;
  /** Writes a temporary file and renames it into place, so no reader sees a partial file. Creates missing parent folders. */
  writeFileAtomic(path: string, data: Uint8Array | string): Promise<void>;
  exists(path: string): Promise<boolean>;
  stat(path: string): Promise<FileStat | null>;
  /** Creates a folder and its missing parents. Does nothing when the folder exists. */
  mkdir(path: string): Promise<void>;
  /** Entries directly inside a folder, sorted by name. Links are listed with the kind "symlink". */
  list(path: string): Promise<DirectoryEntry[]>;
  /** Removes a file, or a folder with everything in it. Does nothing when the path does not exist. */
  remove(path: string): Promise<void>;
  /** Removes a folder only while it is empty; one that holds anything rejects with "conflict" and stays. */
  removeEmptyFolder(path: string): Promise<void>;
  /**
   * Moves a file, or a folder with everything in it, in one step, and creates the missing folders above `to`. When
   * `to` exists it rejects with "conflict" and moves nothing. That check is best effort: Node has no rename that refuses
   * an existing target, so `NodePlatform` checks first, and on POSIX a file or an empty folder created at `to` between
   * the check and the move is replaced. A link at `from` moves as a link.
   */
  rename(from: string, to: string): Promise<void>;
  /**
   * Calls the listener when the file at `path` is created, changed or removed. The returned function stops watching.
   * Changes arrive asynchronously, possibly more than once for one write, and an atomic replace may arrive as a
   * removal followed by a creation, so the core treats every change as "check the file again".
   */
  watch(path: string, listener: (change: FileChange) => void): () => void;
  /** Root of the git repository that contains `path`, or null when there is none. */
  findWorkspaceRoot(path: string): Promise<string | null>;
  /**
   * Holds the lock `name` of `folder` against every other holder of the same lock: in this process, and in every other
   * process on this computer that uses the same app data folder, however it spells or links to `folder`. Waiters get it
   * in turn, and a holder that ended without letting go loses it. Not re-entrant: never take a lock you hold, and never
   * take a second lock while holding one. Rejects with "timeout" when one other holder keeps it longer than the host
   * allows (15 seconds on Node; waiting behind this process's own holders does not count), and with "forbidden" when
   * the host cannot create it.
   */
  lock(folder: string, name: string): Promise<Unlock>;
  /** Where review data goes for assets outside any git repository. */
  readonly appDataDir: string;
  readonly clock: Clock;
  /** Starts a worker that runs importers, isolated from the core's state and files. */
  startImportWorker(): ImportWorker;
  /** Rejects when the host cannot reach the clipboard; the window then writes the text itself. */
  writeClipboard(text: string): Promise<void>;
  /** Runs agents, on hosts that can, such as the desktop app. Without it the person cannot chat with an agent. */
  readonly agents?: AgentHost;
  /**
   * Opens Arcue's database, on hosts that keep one, such as the desktop app; absent in a browser. The core opens it once
   * as it starts, holding the lock `database` of `appDataDir`, and closes it as it stops. A file SQLite can't read as a
   * database is moved aside and a new one starts, which `log` hears about, unless another core has it open. Throws when
   * the file can't be opened at all, or can't be read while another core has it open.
   */
  openDatabase?(log: (message: string) => void): Database;
  /**
   * Whether two paths reach the same file or folder, as through a link, or as two spellings of one name on a file
   * system that ignores case. False when either is missing. Without it, the core takes two paths for one only when they
   * are spelled alike.
   */
  sameFile?(a: string, b: string): Promise<boolean>;
  /**
   * True where files last only while the host runs, as in the web host's memory. The core then keeps no copies of
   * earlier versions, which would only fill that memory, and shows only the versions it holds.
   */
  readonly transient?: boolean;
}
