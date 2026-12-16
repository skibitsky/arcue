import type { Change, ChangeCause, ChangeEntry, ChangeFile } from "@arcue/protocol";
import { ArcueError } from "@arcue/protocol";
import { changesFolder, changesNewestFirst, changesPage, latestChange, parseChange, writeChange } from "./change-log";
import { Ulids } from "./comment-ids";
import { contentHash } from "./hash";
import { collectObjects, copiesFolder, type KeepLimits, sha256Of } from "./objects";
import { joinPath } from "./paths";
import type { Platform } from "./platform";
import { checkReviewPath, lockReviews, prepareArcueFolder, type ReviewLocation } from "./review-store";

/** The cause of a change an agent's chat turn made. */
export type ChatCause = Extract<ChangeCause, { kind: "chat" }>;

/** What made a version, when the core knows it as it records the version: an agent's turn, or Arcue's own edit. */
export type KnownCause = Extract<ChangeCause, { kind: "chat" | "arcue" }>;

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
  /**
   * The `contentHash` of the bytes the load read; for the composition file, of its text. Null for an image an importer
   * only located, whose bytes the version does not depend on, so any bytes there do.
   */
  hash: string | null;
}

/** The files of a version as a change records them, each of which has a copy unless Arcue keeps none there. */
export interface PreparedVersion {
  files: ChangeFile[];
  /** Where each file is, by its SHA-256, to read it again when its copy went missing since. */
  sources: Map<string, VersionSource>;
}

/** The file in a repository's objects folder that keeps git out of it. */
const IGNORE_FILE = ".gitignore";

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
 * SHA-256, in the objects folder of its reviews root, which it lets go of once no change log keeps them. A copy is
 * written before the reviews lock is taken, a file at a time; a collection leaves it for `OBJECT_GRACE_MS`, and the
 * change that names it writes it again under the lock when it went missing meanwhile.
 */
export class VersionHistory {
  readonly #platform: Platform;
  readonly #limits: () => KeepLimits;
  readonly #gone: (location: ReviewLocation) => void;
  readonly #onError: (error: unknown) => void;
  readonly #ids = new Ulids("change_");
  /** The SHA-256 and size of the bytes a file had, by its path and content hash. */
  readonly #digests = new Map<string, { sha256: string; size: number }>();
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
   * Reads the version's files a file at a time, works out their SHA-256 and writes the copies that are missing, without
   * the reviews lock, so recording holds the lock only to check the copies and write the change. A file reads again only
   * when Arcue does not know its SHA-256 or lacks its copy. Null when a file changed since the load read it.
   */
  async prepare(location: ReviewLocation, sources: readonly VersionSource[]): Promise<PreparedVersion | null> {
    const objects = await this.#objectsMade(location);
    const files: ChangeFile[] = [];
    const where = new Map<string, VersionSource>();
    for (const source of sources) {
      const key = source.hash === null ? null : `${source.path}\n${source.hash}`;
      let digest = key === null ? undefined : this.#digests.get(key);
      if (!digest || (objects !== null && !(await this.#has(objects, digest)))) {
        const bytes = await this.#read(source);
        if (bytes === null) return null;
        digest = { sha256: await sha256Of(bytes), size: bytes.byteLength };
        if (objects !== null && !(await this.#has(objects, digest)))
          await this.#storeEarly(objects, digest.sha256, bytes);
      }
      if (key !== null) {
        this.#digests.delete(key);
        this.#digests.set(key, digest);
      }
      if (this.#digests.size > DIGESTS_KEPT) {
        const oldest = this.#digests.keys().next().value;
        if (oldest !== undefined) this.#digests.delete(oldest);
      }
      files.push({ file: source.label, ...digest });
      where.set(digest.sha256, source);
    }
    return { files, sources: where };
  }

  /** The newest change of the model's log, with what Arcue can show of it, when it ends at `version`; null otherwise. */
  async latest(
    location: ReviewLocation,
    version: string,
    holds: (version: string) => boolean,
  ): Promise<ChangeEntry | null> {
    const page = await changesPage(this.#platform, changesFolder(location), null);
    const [change, previous = page.previous] = page.changes;
    if (change?.to !== version) return null;
    return this.#entry(await copiesFolder(this.#platform, location), change, previous, holds);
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
    cause: KnownCause | null,
    holds: (version: string) => boolean,
  ): Promise<PlannedChange | null> {
    const folder = changesFolder(location);
    const { change: latest, newest } = await latestChange(this.#platform, folder);
    if (latest?.to === version) return null;
    const objects = await copiesFolder(this.#platform, location);
    const at = new Date(this.#platform.clock.now()).toISOString();
    const last = newest?.lines.at(-1);
    const sameTurn =
      cause?.kind === "chat" &&
      latest?.cause.kind === "chat" &&
      latest.cause.message === cause.message &&
      latest.from !== null &&
      last !== undefined &&
      parseChange(last)?.id === latest.id;
    if (sameTurn && latest.from === version) {
      let undo: () => Promise<void> = async () => undefined;
      return {
        entry: null,
        write: async () => {
          await checkReviewPath(this.#platform, location, folder);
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
    const from = await this.#showsFrom(objects, change, previous, holds);
    return {
      entry: { ...change, shows: { from, to: true } },
      write: async () => {
        await this.#keepCopies(location, read);
        await checkReviewPath(this.#platform, location, folder);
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
    const objects = await copiesFolder(this.#platform, location);
    const changes: ChangeEntry[] = [];
    for (const [index, change] of page.changes.entries()) {
      changes.push(await this.#entry(objects, change, page.changes[index + 1] ?? page.previous, holds));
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

  /** Where the copy of a file is, once Arcue checked it is there whole; null when it is gone. */
  async objectPath(location: ReviewLocation, file: ChangeFile): Promise<string | null> {
    const objects = await copiesFolder(this.#platform, location);
    return objects !== null && (await this.#has(objects, file)) ? joinPath(objects, file.sha256) : null;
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
      if (removed > 0) this.#gone(location);
    } catch (error) {
      if (!(error instanceof ArcueError && error.code === "timeout")) this.#onError(error);
    } finally {
      await unlock?.();
    }
  }

  /** The change with whether Arcue holds or kept the versions on each side of it; `previous` is the change before it. */
  async #entry(
    objects: string | null,
    change: Change,
    previous: Change | null,
    holds: (version: string) => boolean,
  ): Promise<ChangeEntry> {
    const to = holds(change.to) || (await this.#kept(objects, change));
    return { ...change, shows: { from: await this.#showsFrom(objects, change, previous, holds), to } };
  }

  async #showsFrom(
    objects: string | null,
    change: Change,
    previous: Change | null,
    holds: (version: string) => boolean,
  ): Promise<boolean> {
    const from = change.from;
    return from !== null && (holds(from) || (previous?.to === from && (await this.#kept(objects, previous))));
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

  /**
   * The objects folder, made under the reviews lock when it is missing, or null where Arcue keeps no copies. The lock
   * is taken only to make the folder, and let go before any copy is written.
   */
  async #objectsMade(location: ReviewLocation): Promise<string | null> {
    const objects = await copiesFolder(this.#platform, location);
    if (objects === null || ((await this.#ready(objects)) && (await this.#ignored(location, objects)))) return objects;
    const unlock = await lockReviews(this.#platform, location);
    try {
      return await this.#makeObjects(location);
    } finally {
      await unlock();
    }
  }

  /**
   * Makes the objects folder when it is missing, and in a repository its `.gitignore` when that is missing, so the
   * copies stay out of git even where the repository shares its reviews. The caller holds the reviews lock. Null where
   * Arcue keeps no copies.
   */
  async #makeObjects(location: ReviewLocation): Promise<string | null> {
    const objects = await copiesFolder(this.#platform, location);
    if (objects === null) return null;
    const stat = await this.#platform.stat(objects);
    if (stat !== null && stat.kind !== "directory") return null;
    await prepareArcueFolder(this.#platform, location);
    if (location.workspaceRoot === null) await this.#platform.mkdir(objects);
    else if (!(await this.#ignored(location, objects))) {
      await this.#platform.writeFileAtomic(joinPath(objects, IGNORE_FILE), "*\n");
    }
    return objects;
  }

  async #ready(objects: string): Promise<boolean> {
    return (await this.#platform.stat(objects))?.kind === "directory";
  }

  /** Whether git ignores the objects folder's copies, as its own `.gitignore` tells it to; outside a repository, always. */
  async #ignored(location: ReviewLocation, objects: string): Promise<boolean> {
    return location.workspaceRoot === null || (await this.#platform.exists(joinPath(objects, IGNORE_FILE)));
  }

  /**
   * Writes a copy before the reviews lock is taken, while the objects folder is there, so the write never makes the
   * folder, nor `.arcue/` around it, without the `.gitignore` that `#makeObjects` writes under the lock.
   */
  async #storeEarly(objects: string, sha256: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    if (await this.#ready(objects)) await this.#store(objects, sha256, bytes);
  }

  /**
   * Checks that every file of the version has its copy, with the reviews lock held, and writes again a copy that went
   * missing since it was prepared, or that is not whole.
   */
  async #keepCopies(location: ReviewLocation, read: PreparedVersion): Promise<void> {
    const objects = await this.#makeObjects(location);
    if (objects === null) return;
    for (const file of read.files) {
      if (await this.#has(objects, file)) continue;
      const bytes = await this.#reread(read, file.sha256);
      if (bytes === null) throw new ArcueError("conflict", `${file.file} changed while Arcue kept a copy of it.`);
      await this.#store(objects, file.sha256, bytes);
    }
  }

  async #store(objects: string, sha256: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    await this.#platform.writeFileAtomic(joinPath(objects, sha256), bytes);
  }

  /** Whether the objects folder has every file of the change's version. */
  async #kept(objects: string | null, change: Change): Promise<boolean> {
    if (objects === null) return false;
    for (const file of change.files) if (!(await this.#has(objects, file))) return false;
    return true;
  }

  /** Whether the copy of a file is there, and whole: a copy of another size was cut short or damaged. */
  async #has(objects: string, file: { sha256: string; size: number }): Promise<boolean> {
    const stat = await this.#platform.stat(joinPath(objects, file.sha256)).catch(() => null);
    return stat?.kind === "file" && stat.size === file.size;
  }

  /** The bytes of a file whose copy went missing after its SHA-256 was worked out, when they still match it. */
  async #reread(read: PreparedVersion, sha256: string): Promise<Uint8Array<ArrayBuffer> | null> {
    const source = read.sources.get(sha256);
    const bytes = source ? await this.#read(source) : null;
    return bytes !== null && (await sha256Of(bytes)) === sha256 ? bytes : null;
  }

  /** The file's bytes, when they are still the ones the load read, or any bytes it has for a file only located. */
  async #read(source: VersionSource): Promise<Uint8Array<ArrayBuffer> | null> {
    try {
      const bytes =
        source.label === COMPOSITION_LABEL
          ? ownBytes(encoder.encode(await this.#platform.readText(source.path)))
          : ownBytes(await this.#platform.readFile(source.path));
      return source.hash === null || contentHash(bytes) === source.hash ? bytes : null;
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
