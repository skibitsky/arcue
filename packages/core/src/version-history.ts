import type { Change, ChangeCause, ChangeEntry, ChangeFile } from "@arcue/protocol";
import { ArcueError } from "@arcue/protocol";
import { changesFolder, changesNewestFirst, changesPage, latestChange, parseChange, writeChange } from "./change-log";
import { Ulids } from "./comment-ids";
import { contentHash } from "./hash";
import { collectObjects, type KeepLimits, objectsFolder, sha256Of } from "./objects";
import { joinPath } from "./paths";
import type { Platform } from "./platform";
import { lockReviews, prepareArcueFolder, type ReviewLocation } from "./review-store";

/** The cause of a change an agent's chat turn made. */
export type ChatCause = Extract<ChangeCause, { kind: "chat" }>;

/** How long after a turn ended a change of the model still counts as the turn's, as the agent's last write arrives. */
export const TURN_GRACE_MS = 10_000;

/** How long after a collection of copies the next may start, however many changes come meanwhile. */
export const COLLECT_GAP_MS = 60_000;

/** The composition file's name among a version's files. */
const COMPOSITION_LABEL = "composition.json";

/** One file a version was built from, as its load read it: its name among the version's files, where it is, and its hash. */
export interface VersionSource {
  label: string;
  path: string;
  /** The `contentHash` of the bytes the load read; for the composition file, of its text. */
  hash: string;
}

/** The files of a version as a change records them, and the bytes of those that had no copy when they were read. */
export interface PreparedVersion {
  files: ChangeFile[];
  bytes: Map<string, Uint8Array<ArrayBuffer>>;
  /** Where each file is, by its SHA-256, to read it again when its copy went missing since. */
  sources: Map<string, VersionSource>;
}

/** How many files' SHA-256 a history remembers, so the files of the latest versions don't read again. */
const DIGESTS_KEPT = 512;

/** A change to record with a version: its entry, the writes that record it, and what undoes them. */
export interface PlannedChange {
  /** The change as `changes.updated` tells it, or null when the change was dropped. */
  entry: ChangeEntry | null;
  write: () => Promise<void>;
  rollback: () => Promise<void>;
}

const encoder = new TextEncoder();

/**
 * Records each change of a model in its change log and keeps copies of the files of its versions, named by their
 * SHA-256, in the objects folder of its reviews root, which it lets go of once no change log keeps them.
 */
export class VersionHistory {
  readonly #platform: Platform;
  readonly #limits: () => KeepLimits;
  readonly #gone: (location: ReviewLocation) => void;
  readonly #onError: (error: unknown) => void;
  readonly #ids = new Ulids("change_");
  /** The SHA-256 and size of the bytes a file had, by its path and content hash. */
  readonly #digests = new Map<string, { sha256: string; size: number }>();
  /** The objects known to be on disk, by objects folder. */
  readonly #present = new Map<string, Set<string>>();
  /** When the latest collection under each reviews root started, by the lock it takes. */
  readonly #collected = new Map<string, number>();
  /** The collection running under each reviews root, by the lock it takes. */
  readonly #collecting = new Map<string, Promise<void>>();
  #disposed = false;

  constructor(
    platform: Platform,
    options: {
      limits: () => KeepLimits;
      collected: (location: ReviewLocation) => void;
      onError: (error: unknown) => void;
    },
  ) {
    this.#platform = platform;
    this.#limits = options.limits;
    this.#gone = options.collected;
    this.#onError = options.onError;
  }

  /**
   * Reads the version's files and works out their SHA-256, without the reviews lock, so recording holds the lock only
   * to write the copies that are missing and the change. Null when a file changed since the load read it.
   */
  async prepare(location: ReviewLocation, sources: readonly VersionSource[]): Promise<PreparedVersion | null> {
    return this.#files(objectsFolder(this.#platform, location), sources);
  }

  /**
   * Plans the change that puts `version` on screen, with the reviews lock held: none when the log's newest change ends
   * at it already. A version that comes during the turn of the newest change moves that change on, or drops it when
   * the turn brought the model back to where it started.
   */
  async plan(
    location: ReviewLocation,
    version: string,
    read: PreparedVersion,
    cause: ChatCause | null,
    holds: (version: string) => boolean,
  ): Promise<PlannedChange | null> {
    const folder = changesFolder(location);
    const { change: latest, newest } = await latestChange(this.#platform, folder);
    if (latest?.to === version) return null;
    const objects = objectsFolder(this.#platform, location);
    const at = new Date(this.#platform.clock.now()).toISOString();
    const last = newest?.lines.at(-1);
    const sameTurn =
      cause !== null &&
      latest?.cause.kind === "chat" &&
      latest.cause.message === cause.message &&
      latest.from !== null &&
      last !== undefined &&
      parseChange(last)?.id === latest.id;
    const store = async () => {
      await prepareArcueFolder(this.#platform, location);
      for (const file of read.files) {
        const path = joinPath(objects, file.sha256);
        if ((await this.#platform.stat(path))?.kind === "file") continue;
        const bytes = read.bytes.get(file.sha256) ?? (await this.#reread(read, file.sha256));
        if (bytes === null) throw new ArcueError("conflict", `${file.file} changed while Arcue kept a copy of it.`);
        await this.#platform.writeFileAtomic(path, bytes);
        this.#known(objects).add(file.sha256);
      }
    };
    if (sameTurn && latest.from === version) {
      let undo: () => Promise<void> = async () => undefined;
      return {
        entry: null,
        write: async () => {
          undo = await writeChange(this.#platform, folder, latest, "drop");
        },
        rollback: () => undo(),
      };
    }
    let change: Change;
    let previous: Change | null;
    let mode: "append" | "replace";
    if (sameTurn) {
      change = { ...latest, at, to: version, files: read.files };
      previous = await this.#before(folder, latest);
      mode = "replace";
    } else {
      change = {
        id: this.#ids.next(this.#platform.clock.now()),
        at,
        from: latest?.to ?? null,
        to: version,
        files: read.files,
        cause: latest === null ? { kind: "opened" } : (cause ?? { kind: "outside" }),
      };
      previous = latest;
      mode = "append";
    }
    let undo: () => Promise<void> = async () => undefined;
    const from = change.from;
    const showsFrom =
      from !== null && (holds(from) || (previous?.to === from && (await this.#kept(objects, previous))));
    return {
      entry: { ...change, shows: { from: showsFrom, to: true } },
      write: async () => {
        await store();
        undo = await writeChange(this.#platform, folder, change, mode);
      },
      rollback: () => undo(),
    };
  }

  /** A page of the model's changes, newest first, as `changes.list` gives it. */
  async page(
    location: ReviewLocation,
    before: string | undefined,
    holds: (version: string) => boolean,
  ): Promise<{ changes: ChangeEntry[]; earlier: string | null }> {
    const cursor = before === undefined ? null : Number(before);
    if (cursor !== null && (!Number.isSafeInteger(cursor) || cursor < 0)) {
      throw new ArcueError("invalid-input", `${before} is no cursor of changes.list.`);
    }
    const page = await changesPage(this.#platform, changesFolder(location), cursor);
    const objects = objectsFolder(this.#platform, location);
    const changes: ChangeEntry[] = [];
    for (const [index, change] of page.changes.entries()) {
      const previous = page.changes[index + 1] ?? page.previous;
      const to = holds(change.to) || (await this.#kept(objects, change));
      const from =
        change.from !== null &&
        (holds(change.from) || (previous?.to === change.from && (await this.#kept(objects, previous))));
      changes.push({ ...change, shows: { from, to } });
    }
    return { changes, earlier: page.earlier === null ? null : String(page.earlier) };
  }

  /** The newest change that ends at `version`, which names the files it was built from, or null. */
  async find(location: ReviewLocation, version: string): Promise<Change | null> {
    for await (const change of changesNewestFirst(this.#platform, changesFolder(location))) {
      if (change.to === version) return change;
    }
    return null;
  }

  /** Where the copy of a file is, once Arcue checked it is there; null when it is gone. */
  async objectPath(location: ReviewLocation, sha256: string): Promise<string | null> {
    const path = joinPath(objectsFolder(this.#platform, location), sha256);
    const stat = await this.#platform.stat(path).catch(() => null);
    return stat?.kind === "file" ? path : null;
  }

  /**
   * Lets go of the copies no change log under the location's reviews root keeps any longer, unless a collection there
   * ran a short while ago and `now` is not set, as after a change. Resolves once it ends; never rejects.
   */
  collect(location: ReviewLocation, now = false): Promise<void> {
    const key = location.workspaceRoot ?? this.#platform.appDataDir;
    const running = this.#collecting.get(key);
    if (this.#disposed || running) return running ?? Promise.resolve();
    const last = this.#collected.get(key);
    const at = this.#platform.clock.now();
    if (!now && last !== undefined && at - last < COLLECT_GAP_MS) return Promise.resolve();
    this.#collected.set(key, at);
    const collecting = this.#collect(location).finally(() => this.#collecting.delete(key));
    this.#collecting.set(key, collecting);
    return collecting;
  }

  dispose(): void {
    this.#disposed = true;
  }

  async #collect(location: ReviewLocation): Promise<void> {
    let unlock: (() => Promise<void>) | null = null;
    try {
      unlock = await lockReviews(this.#platform, location);
      if (this.#disposed) return;
      const removed = await collectObjects(this.#platform, location, this.#limits());
      if (removed > 0) {
        this.#present.delete(objectsFolder(this.#platform, location));
        this.#gone(location);
      }
    } catch (error) {
      if (!(error instanceof ArcueError && error.code === "timeout")) this.#onError(error);
    } finally {
      await unlock?.();
    }
  }

  /** The change before `change` in the log, which tells what `change` started from. */
  async #before(folder: string, change: Change): Promise<Change | null> {
    let found = false;
    for await (const entry of changesNewestFirst(this.#platform, folder)) {
      if (found) return entry;
      if (entry.id === change.id) found = true;
    }
    return null;
  }

  /** Whether the objects folder has every file of the change's version. */
  async #kept(objects: string, change: Change): Promise<boolean> {
    for (const file of change.files) if (!(await this.#has(objects, file.sha256))) return false;
    return true;
  }

  async #has(objects: string, sha256: string): Promise<boolean> {
    const known = this.#known(objects);
    if (known.has(sha256)) return true;
    const stat = await this.#platform.stat(joinPath(objects, sha256)).catch(() => null);
    if (stat?.kind !== "file") return false;
    known.add(sha256);
    return true;
  }

  #known(objects: string): Set<string> {
    let known = this.#present.get(objects);
    if (!known) {
      known = new Set();
      this.#present.set(objects, known);
    }
    return known;
  }

  /**
   * The version's files by their SHA-256, and the bytes of those the objects folder lacks. A file reads again only when
   * Arcue does not know its SHA-256 or lacks its copy. Null when a file no longer has the bytes the load read.
   */
  async #files(objects: string, sources: readonly VersionSource[]): Promise<PreparedVersion | null> {
    const files: ChangeFile[] = [];
    const bytesOf = new Map<string, Uint8Array<ArrayBuffer>>();
    const where = new Map<string, VersionSource>();
    for (const source of sources) {
      const key = `${source.path}\n${source.hash}`;
      let digest = this.#digests.get(key);
      if (!digest || !(await this.#has(objects, digest.sha256))) {
        const bytes = await this.#read(source);
        if (bytes === null) return null;
        digest = { sha256: await sha256Of(bytes), size: bytes.byteLength };
        if (!(await this.#has(objects, digest.sha256))) bytesOf.set(digest.sha256, bytes);
      }
      this.#digests.delete(key);
      this.#digests.set(key, digest);
      if (this.#digests.size > DIGESTS_KEPT) {
        const oldest = this.#digests.keys().next().value;
        if (oldest !== undefined) this.#digests.delete(oldest);
      }
      files.push({ file: source.label, ...digest });
      where.set(digest.sha256, source);
    }
    return { files, bytes: bytesOf, sources: where };
  }

  /** The bytes of a file whose copy went missing after its SHA-256 was worked out, when they still match it. */
  async #reread(read: PreparedVersion, sha256: string): Promise<Uint8Array<ArrayBuffer> | null> {
    const source = read.sources.get(sha256);
    const bytes = source ? await this.#read(source) : null;
    return bytes !== null && (await sha256Of(bytes)) === sha256 ? bytes : null;
  }

  /** The file's bytes, when they are still the ones the load read. */
  async #read(source: VersionSource): Promise<Uint8Array<ArrayBuffer> | null> {
    try {
      const bytes =
        source.label === COMPOSITION_LABEL
          ? ownBytes(encoder.encode(await this.#platform.readText(source.path)))
          : ownBytes(await this.#platform.readFile(source.path));
      return contentHash(bytes) === source.hash ? bytes : null;
    } catch {
      return null;
    }
  }
}

/** The bytes over a plain buffer, which hashing and writing take, without copying them when they are over one already. */
function ownBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes);
}
