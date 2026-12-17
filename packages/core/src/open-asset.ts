import type {
  AssetStatus,
  AssetSummary,
  Comment,
  QueryArgs,
  ReviewCandidate,
  ReviewFile,
  ViewState,
} from "@arcue/protocol";
import { ArcueError } from "@arcue/protocol";
import type { SceneDescription, SceneDiff } from "@arcue/scene";
import { diffScenes } from "@arcue/scene";
import type { FileStats } from "./composition-load";
import type { ImportFiles } from "./import-files";
import { basename, dirname } from "./paths";
import type { EarlierReview } from "./relink";
import type { ReviewSession } from "./review-session";
import type { ReviewLocation } from "./review-store";
import { compositionFilePath } from "./review-store";
import { resolveTime } from "./scene-lookup";
import { Serial } from "./serial";
import { type ChatCause, TURN_GRACE_MS } from "./version-history";

/** How long background work that met a held reviews lock waits before its first retry. */
export const FIRST_RETRY_MS = 1000;

/** The longest wait between two retries. */
export const LAST_RETRY_MS = 30_000;

/** Background work that tries again later on its own after it met a reviews lock another Arcue kept busy. */
export type RetryKind = "version" | "reanchor" | "lost-files" | "model-gone" | "change" | "seen";

/** The pending retry of one kind of background work, and how long the retry after it waits. */
export interface Retry {
  cancel: () => void;
  delayMs: number;
}

/** How many earlier versions an asset keeps for `view.compare`, besides the one on screen. */
export const HELD_VERSIONS = 3;

/** Keep at least this many ended turns, and all turns still in the grace period. */
const TURNS_KEPT = 8;

/** Where to show an asset in its tab, as `asset.open` asks. */
export interface ShowAt {
  clip?: string | undefined;
  frame?: number | undefined;
}

/** Everything the core holds for one open asset. */
export class OpenAsset {
  readonly id: string;
  /** Normalized absolute path of the asset file. It changes only when the asset follows its file to a new path. */
  path: string;
  /** The model's composition file, `composition.json` in its review folder. */
  compositionPath: string;
  location: ReviewLocation;
  readonly session: ReviewSession;
  /** Earlier reviews that may belong to the asset, best first, as `review.candidates` lists them. */
  candidates: ReviewCandidate[] = [];
  /** Earlier reviews to compare the meshes of the first version with, until it loads. */
  earlier: EarlierReview[] = [];
  /** The full hash and size of the model file the version on screen was read from. */
  identity: { hash: string; size: number } | null = null;
  /**
   * The full hash and size of the model file the last parse read, which is not `identity` while that parse's version
   * was not recorded, as when the model was renamed meanwhile.
   */
  lastParsed: { hash: string; size: number } | null = null;
  /**
   * The names of the files with the model's extension in its folder when the model last loaded, so a rename shows as a
   * name not among them. Null before the first load, and when there were more than the core checks for a rename.
   */
  siblings: ReadonlySet<string> | null = null;
  /** The model file stayed missing after a change, and no file in its folder could be followed. */
  missing = false;
  /** Lost composition files already looked for under a new name, by path, until the next `asset.reload`. */
  readonly searched = new Set<string>();
  /** The composition file applied to the version on screen, or null for a plain model. */
  composition: string | null = null;
  status: AssetStatus = "loading";
  version: string | null = null;
  scene: SceneDescription | null = null;
  /** Scenes of earlier versions loaded in this run, by version id, the latest shown last; see `HELD_VERSIONS`. */
  readonly held = new Map<string, SceneDescription>();
  /** The earlier versions being read back from their copies, by version id. */
  readonly reading = new Map<string, Promise<void>>();
  readonly #diffs = new Map<string, { from: string; to: string; diff: SceneDiff }>();
  readonly #exportedAt = new Map<string, string>();
  error: string | null = null;
  viewState: ViewState | null = null;
  /** The connection of the window that shows the asset. */
  window: string | null = null;
  /**
   * The agent session's view the asset belongs to, or null for none: the view of the window that shows it, or of the
   * page the core holds it for. It stays when that page closes, so the page takes the asset back when it reloads.
   */
  view: string | null = null;
  /**
   * What an open asked for while the core held the asset, for the page that shows it later: the clip and frame, and
   * the place of that open among the core's holds.
   */
  waiting: { at: ShowAt; order: number } | null = null;
  /** When a page took the asset with `adopt`, until it shows anywhere again: a page that saved its tab may take it back. */
  adoptedAt: number | null = null;
  /** Set once "asset.opened" announced the asset. A close before then waits for its open to end. */
  opened = false;
  closed = false;
  /** Set while `asset.close` waits for the edits in flight. */
  closing: Promise<void> | null = null;
  /** Serializes parses of the file. */
  readonly loads = new Serial();
  /** Serializes the records of the asset's changes. */
  readonly recording = new Serial();
  readonly stopWatching: (() => void)[] = [];
  /** Watchers of the composition file and the files it names, by path. */
  readonly compositionWatchers = new Map<string, () => void>();
  /** Parsed files by path with the id of the bytes they came from, so a reload parses only what changed. */
  readonly imported = new Map<string, { id: string; scene: SceneDescription; files: ImportFiles }>();
  /** The model and the files of its composition, by path, as the version on screen loaded them. */
  loadedFiles: ReadonlySet<string> = new Set();
  /** The sizes and modification times of the files the version on screen was read from, by path. */
  loadedStats: FileStats = new Map();
  /** The retries of background work that met a held reviews lock, by kind, so one kind never drops another's. */
  readonly retries = new Map<RetryKind, Retry>();
  /**
   * Comments another Arcue saved wait to move onto the version on screen, because its files changed on disk; the next
   * load moves them, even when it reads the same version.
   */
  reanchorPending = false;
  /** The file `composition.fileRoles` read last, whose parse stays until the next question so adding it reads it once. */
  asked: string | null = null;
  /** Serializes edits of the composition file. */
  readonly compositionEdits = new Serial();
  cancelStabilityCheck: () => void = () => undefined;
  stabilityCheck = 0;

  constructor(id: string, path: string, location: ReviewLocation, session: ReviewSession) {
    this.id = id;
    this.path = path;
    this.location = location;
    this.session = session;
    this.compositionPath = compositionFilePath(location);
  }

  /** Points the asset at its model's new path and review folder, keeping its id and the model's parsed scene. */
  relocate(path: string, location: ReviewLocation): void {
    const parsed = this.imported.get(this.path);
    this.imported.delete(this.path);
    if (parsed) this.imported.set(path, parsed);
    this.path = path;
    this.location = location;
    this.compositionPath = compositionFilePath(location);
  }

  /** The folder the asset's files may be read from; see `readRootFor`. */
  get readRoot(): string {
    return readRootFor(this.location.workspaceRoot, this.path);
  }

  /** The scene parsed from these bytes of the file before, if any. */
  parsed(path: string, id: string): SceneDescription | null {
    const cached = this.imported.get(path);
    return cached?.id === id ? cached.scene : null;
  }

  get name(): string {
    return basename(this.path);
  }

  /** Whether the asset is closing or closed, so no new work starts for it. */
  get ending(): boolean {
    return this.closed || this.closing !== null;
  }

  /**
   * The composition file Arcue itself last wrote, by its id, or null where Arcue removed it, and when, until a version
   * shows that file: that version is Arcue's own change, unless another of its files was written later.
   */
  ownComposition: { id: string | null; at: number } | null = null;

  /**
   * The latest agent turns on the asset, of every chat that works on it, oldest first: when each started, and when it
   * ended, or null while it runs.
   */
  #turns: { cause: ChatCause; baseline: string | null; startedAt: number; endedAt: number | null }[] = [];

  /** A message id is unique within its chat. A new turn ends only that chat's preceding turn. */
  startTurn(cause: ChatCause, startedAt: number, baseline: string | null): void {
    for (const turn of this.#turns) {
      if (turn.cause.chat === cause.chat && turn.endedAt === null) turn.endedAt = startedAt;
    }
    const others = this.#turns.filter((turn) => turn.cause.chat !== cause.chat || turn.cause.message !== cause.message);
    const ended = others.filter((turn) => turn.endedAt !== null).slice(-TURNS_KEPT);
    this.#turns = [
      ...others.filter(
        (turn) => turn.endedAt === null || startedAt - turn.endedAt <= TURN_GRACE_MS || ended.includes(turn),
      ),
      { cause, baseline, startedAt, endedAt: null },
    ];
  }

  /** Compatibility for unscoped callers. An agent uses chat.comparison, even after this tab closes. */
  get #baseline(): string | null {
    const active = this.#turns.filter((turn) => turn.endedAt === null);
    if (active.length > 1) return null;
    return (active[0] ?? this.#turns.at(-1))?.baseline ?? null;
  }

  /** The turn for the message ended. */
  endTurn(cause: ChatCause, nowMs: number): void {
    for (const turn of this.#turns) {
      if (turn.cause.chat === cause.chat && turn.cause.message === cause.message && turn.endedAt === null) {
        turn.endedAt = nowMs;
      }
    }
  }

  /**
   * File timestamps cannot distinguish writers in different chats. Within one chat, a new turn ends the
   * previous turn's grace period.
   */
  turnAt(writtenMs: number): ChatCause | null {
    let found: ChatCause | null = null;
    for (const turn of this.#turns) {
      if (writtenMs < turn.startedAt) continue;
      if (turn.endedAt !== null && writtenMs - turn.endedAt > TURN_GRACE_MS) continue;
      if (found && found.chat !== turn.cause.chat) return null;
      found = turn.cause;
    }
    return found;
  }

  get summary(): AssetSummary {
    const summary: AssetSummary = {
      assetId: this.id,
      path: this.path,
      name: this.name,
      status: this.status,
      version: this.version,
      error: this.error,
    };
    const key = this.session.review.asset.key;
    if (key !== undefined) summary.key = key;
    if (this.composition !== null) summary.composition = this.composition;
    if (this.held.size > 0) {
      summary.earlierVersions = [...this.held.keys()].reverse();
      summary.exportedAt = Object.fromEntries(this.#exportedAt);
      const baseline = this.#baseline;
      if (baseline !== null && this.held.has(baseline)) summary.baseline = baseline;
    }
    return summary;
  }

  /**
   * Puts a new version on screen, holding the one it replaces for `view.compare`. Images that did not change keep one
   * copy of their bytes. `exportedAt` is when the model file was written, as this load read it.
   */
  show(version: string, scene: SceneDescription, exportedAt: string): void {
    if (this.version !== null && this.scene !== null && this.version !== version) {
      shareTextures(scene, [this.scene, ...this.held.values()]);
      this.held.delete(version);
      this.held.delete(this.version);
      this.held.set(this.version, this.scene);
      this.#trimHeld();
    }
    this.held.delete(version);
    this.version = version;
    this.scene = scene;
    this.#exportedAt.set(version, exportedAt);
    for (const id of this.#exportedAt.keys()) if (!this.#holds(id)) this.#exportedAt.delete(id);
    for (const [key, entry] of this.#diffs) {
      if (!this.#holds(entry.from) || !this.#holds(entry.to)) this.#diffs.delete(key);
    }
  }

  /**
   * Holds an earlier version read back from its copies, for comparisons, letting go of the least recent one when it
   * holds more than `HELD_VERSIONS`, preferring to keep the starting versions of running turns.
   */
  hold(version: string, scene: SceneDescription, exportedAt: string | null): void {
    if (version === this.version) return;
    if (this.scene) shareTextures(scene, [this.scene, ...this.held.values()]);
    this.held.delete(version);
    this.held.set(version, scene);
    if (exportedAt !== null) this.#exportedAt.set(version, exportedAt);
    this.#trimHeld(version);
    for (const [key, entry] of this.#diffs) {
      if (!this.#holds(entry.from) || !this.#holds(entry.to)) this.#diffs.delete(key);
    }
  }

  /** A turn can always request an evicted scene by id from the history, subject to the user's retention limits. */
  #trimHeld(requested?: string): void {
    if (this.held.size <= HELD_VERSIONS) return;
    const keep = new Set(this.#turns.filter((turn) => turn.endedAt === null).map((turn) => turn.baseline));
    keep.add(this.#baseline);
    const candidates = [...this.held.keys()].filter((id) => id !== requested);
    for (const id of candidates.sort((a, b) => Number(keep.has(a)) - Number(keep.has(b)))) {
      if (this.held.size <= HELD_VERSIONS) break;
      this.held.delete(id);
      this.#exportedAt.delete(id);
    }
  }

  /** Whether the version is on screen or held. */
  holds(version: string): boolean {
    return this.#holds(version);
  }

  /** Cache the rest heatmap per pair. Never retain a full set of vertex distances for every animation frame. */
  diffOf(
    from: string,
    to: string | undefined,
    pose?: QueryArgs<"scene.diff">["pose"],
  ): { from: string; to: string; diff: SceneDiff } {
    const older = this.sceneOf(from);
    const newer = this.sceneOf(to);
    if (pose) {
      resolveTime(older.scene, { kind: "frame", ...pose });
      resolveTime(newer.scene, { kind: "frame", ...pose });
      return { from: older.version, to: newer.version, diff: diffScenes(older.scene, newer.scene, pose) };
    }
    const key = `${older.version} ${newer.version}`;
    const known = this.#diffs.get(key);
    if (known) return known;
    const entry = { from: older.version, to: newer.version, diff: diffScenes(older.scene, newer.scene) };
    this.#diffs.set(key, entry);
    return entry;
  }

  #holds(version: string): boolean {
    return version === this.version || this.held.has(version);
  }

  /** The scene of the version on screen or of a held one. */
  sceneOf(version: string | undefined): { scene: SceneDescription; version: string } {
    const loaded = this.loaded();
    if (version === undefined || version === loaded.version) return loaded;
    const scene = this.held.get(version);
    if (!scene) {
      throw new ArcueError(
        "not-found",
        `Arcue no longer holds version ${version} of ${this.name}. It keeps the last ${HELD_VERSIONS} versions it loaded while the model was open.`,
      );
    }
    return { scene, version };
  }

  loaded(): { scene: SceneDescription; version: string } {
    if (!this.scene || this.version === null) throw new ArcueError("unavailable", `${this.name} has not loaded yet.`);
    return { scene: this.scene, version: this.version };
  }

  /** The loaded scene, after checking that a target or time was picked on the version on screen. */
  pickedOn(version: string): { scene: SceneDescription; version: string } {
    const loaded = this.loaded();
    if (version !== loaded.version) {
      throw new ArcueError(
        "conflict",
        `The target was picked on version ${version}, but ${this.name} now shows ${loaded.version}. Pick it again.`,
      );
    }
    return loaded;
  }
}

/** The folder an asset's files may be read from: its git repository, or outside one the model's own folder. */
export function readRootFor(workspaceRoot: string | null, modelPath: string): string {
  return workspaceRoot ?? dirname(modelPath);
}

export function findComment(review: ReviewFile, commentId: string): Comment {
  const comment = review.comments.find((entry) => entry.id === commentId);
  if (!comment) throw new ArcueError("not-found", `There is no comment ${commentId}.`);
  return comment;
}

/** Points each image of the scene whose bytes another scene has at those bytes, so that the versions share them. */
export function shareTextures(scene: SceneDescription, others: readonly SceneDescription[]): void {
  for (const texture of scene.textures) {
    for (const other of others) {
      const same = other.textures.find(
        (candidate) => candidate.mimeType === texture.mimeType && sameBytes(candidate.bytes, texture.bytes),
      );
      if (!same) continue;
      texture.bytes = same.bytes;
      break;
    }
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) if (a[index] !== b[index]) return false;
  return true;
}
