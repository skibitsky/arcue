import type { ReviewFile } from "@arcue/protocol";
import { ArcueError } from "@arcue/protocol";
import { contentHash } from "./hash";
import type { ReviewEdit } from "./history";
import { ReviewHistory } from "./history";
import { basename } from "./paths";
import type { Platform } from "./platform";
import type { ReviewLocation } from "./review-store";
import {
  checkReviewPath,
  checkSavable,
  isNewerFormat,
  modelPathOf,
  parseReview,
  reviewFilePath,
  savedReview,
  serializeReview,
} from "./review-store";
import { lockReviews, type ReviewFiles, type ReviewWriter } from "./review-writer";
import { Serial } from "./serial";

/** What one command does to the review. */
export interface ReviewChange<Result> {
  /** The review to save, or null when it does not change, as when only the composition file changed. */
  next: ReviewFile | null;
  result: Result;
  /** Makes the change undoable. */
  edit?: ReviewEdit;
  /** Ends the undo history, as copying a round does. */
  clearHistory?: boolean;
  /** Writes other files the change needs, after the review on disk was checked and before it is saved. */
  prepare?: (files: ReviewFiles) => Promise<void>;
  /** Removes what `prepare` wrote, when `prepare` or the save fails. */
  rollback?: (files: ReviewFiles) => Promise<void>;
  /** Runs once the change is saved and current. */
  apply?: () => void;
  /**
   * Runs once the change is saved, while the reviews lock is still held, for removals that are safe only while no other
   * core can write. It must not reject; it reports its own errors.
   */
  afterSave?: (files: ReviewFiles) => Promise<void>;
}

export interface ReviewSessionOptions {
  /**
   * Called when the session takes in a review another program saved, with the review it replaced; never for the
   * session's own saves and moves.
   */
  adopted?: (review: ReviewFile, before: ReviewFile) => void;
}

export type ComputeChange<Result> = (review: ReviewFile) => ReviewChange<Result> | Promise<ReviewChange<Result>>;

const ATTEMPTS = 3;
const encoder = new TextEncoder();

/**
 * One asset's `review.json` while the asset is open. Changes run one at a time. Each starts from the file on disk:
 * when another program changed it, the session adopts that content, drops the undo history, and computes the change
 * from it. Just before saving it checks the file again and starts over if it moved. Each save adds one to the
 * review's `revision` and records this build's format. A change that would write the text the file already holds,
 * and no other file, is not saved. A review a newer Arcue saved can be read but not changed: a change that would save
 * it is refused, so the fields this build does not know stay in the file. Each change and move holds the reviews lock
 * from its first read to its last write. A change that would create review.json while the model is gone is refused,
 * since another core moved the review.
 */
export class ReviewSession {
  readonly history = new ReviewHistory();
  readonly #platform: Platform;
  #location: ReviewLocation;
  #path: string;
  readonly #changed: (review: ReviewFile) => void;
  readonly #adopted: ((review: ReviewFile, before: ReviewFile) => void) | undefined;
  readonly #edits = new Serial();
  #review: ReviewFile;
  /** Hash of the file's text as this session last read or wrote it; null when there is no file. */
  #diskHash: string | null;
  /** Whether review.json was on disk at some point while the session had the review, as it read or wrote it. */
  #seenOnDisk: boolean;
  #closed = false;
  /** Why the session no longer saves: its review folder moved away and could not be moved back. */
  #stranded: string | null = null;

  constructor(
    platform: Platform,
    location: ReviewLocation,
    loaded: { review: ReviewFile; text: string | null },
    changed: (review: ReviewFile) => void,
    options: ReviewSessionOptions = {},
  ) {
    this.#platform = platform;
    this.#location = location;
    this.#path = reviewFilePath(location);
    this.#review = loaded.review;
    this.#diskHash = loaded.text === null ? null : textHash(loaded.text);
    this.#seenOnDisk = loaded.text !== null;
    this.#changed = changed;
    this.#adopted = options.adopted;
  }

  get review(): ReviewFile {
    return this.#review;
  }

  run<Result>(compute: ComputeChange<Result>): Promise<Result> {
    return this.#edits.run(async () => {
      this.#checkUsable();
      return lockReviews(this.#platform, this.#location, (writer) => this.#runLocked(compute, writer));
    });
  }

  async #runLocked<Result>(compute: ComputeChange<Result>, writer: ReviewWriter): Promise<Result> {
    for (let attempt = 1; ; attempt++) {
      this.#checkUsable();
      await this.#sync();
      if (this.#diskHash === null) await this.#checkModelThere();
      const current = this.#review;
      const change = await compute(current);
      this.#checkUsable();
      const next =
        change.next && (change.prepare || change.clearHistory || !this.#unchanged(change.next, current))
          ? savedReview(change.next, current.revision + 1)
          : null;
      if (next || change.prepare) {
        const text = next ? serializeReview(next) : null;
        if ((await this.#readDisk()).hash !== this.#diskHash) {
          if (attempt < ATTEMPTS) continue;
          throw new ArcueError("conflict", "review.json keeps changing on disk; try again.");
        }
        if (next) checkSavable(current, this.#location);
        await writer.prepareArcueFolder();
        try {
          await change.prepare?.(writer.files);
          if (text !== null) await writer.saveReview(text);
        } catch (error) {
          await checkReviewPath(this.#platform, this.#location, this.#location.folder)
            .then(() => change.rollback?.(writer.files))
            .catch(() => undefined);
          throw error;
        }
        if (next && text !== null) {
          this.#diskHash = textHash(text);
          this.#seenOnDisk = true;
          this.#review = next;
          if (change.clearHistory) this.history.clear();
        }
      }
      change.apply?.();
      if (change.edit) this.history.record(change.edit);
      if (next) {
        this.#changed(next);
        await change.afterSave?.(writer.files).catch(() => undefined);
      }
      return change.result;
    }
  }

  /**
   * Refuses a change while neither review.json nor the model is on disk: every move of a review needs its model gone,
   * so another core moved this one, and saving here would start a second copy of it. Anything but a file at the
   * model's path counts as gone, as it does for a core that follows the model to a new name.
   */
  async #checkModelThere(): Promise<void> {
    const model = modelPathOf(this.#location);
    if ((await this.#platform.stat(model))?.kind === "file") return;
    throw new ArcueError(
      "conflict",
      `${basename(model)} and its review are gone from disk, so the change was not saved. If the model was renamed, Arcue follows it in a moment; otherwise open the model at its new path.`,
    );
  }

  /** Takes in a change another program made to `review.json`, as a watcher reports it, unless the session no longer saves. */
  refresh(): Promise<void> {
    return this.#edits.run(async () => {
      if (!this.#closed && this.#stranded === null) await this.#sync();
    });
  }

  /** Where the review is saved. */
  get location(): ReviewLocation {
    return this.#location;
  }

  /**
   * Runs `move`, which moves or replaces the review folder on disk, between two changes, then takes in the review at
   * `location`, where it lives from now on, as this session's own change rather than another program's. The undo
   * history ends, because its steps name files by their old paths.
   * When `move` fails and leaves the review at `location` rather than in its old place, the session stops saving, so
   * it never writes a second copy of the review into the old folder. When the review the session saw on disk is in
   * neither place while their reviews root is still there, another core moved it to another model, so the move is
   * refused and the session stays where it is rather than saving its copy at `location`.
   */
  moveTo(location: ReviewLocation, move: (writer: ReviewWriter) => Promise<void>): Promise<void> {
    return this.#edits.run(async () => {
      this.#checkUsable();
      if (location.root !== this.#location.root) {
        throw new ArcueError("internal", "A review moves only inside its reviews root.");
      }
      return lockReviews(this.#platform, location, async (writer) => {
        this.#checkUsable();
        try {
          await move(writer);
        } catch (error) {
          if (await this.#movedAway(reviewFilePath(location))) {
            this.#stranded = `The review moved to ${location.folder} but could not be finished, so this tab no longer saves it. Close it and open the model again.`;
          }
          throw error;
        }
        if (await this.#wentElsewhere(location)) {
          throw new ArcueError(
            "conflict",
            `The review of ${basename(modelPathOf(this.#location))} is gone from disk, so it does not move to ${basename(modelPathOf(location))}. Another Arcue may have moved it to another model.`,
          );
        }
        this.#location = location;
        this.#path = reviewFilePath(location);
        this.history.clear();
        await this.#sync({ adopt: false });
      });
    });
  }

  /** Waits for the changes in flight, then refuses new ones. */
  close(): Promise<void> {
    return this.#edits.run(async () => {
      this.#closed = true;
    });
  }

  /** Refuses every change from now on without waiting, so a change whose compute is running saves nothing. */
  dispose(): void {
    this.#closed = true;
  }

  #checkUsable(): void {
    if (this.#closed) throw new ArcueError("not-found", "The asset was closed.");
    if (this.#stranded !== null) throw new ArcueError("conflict", this.#stranded);
  }

  /** Whether the review is at `path` now and no longer where the session keeps it. */
  async #movedAway(path: string): Promise<boolean> {
    if (path === this.#path) return false;
    try {
      return !(await this.#platform.exists(this.#path)) && (await this.#platform.exists(path));
    } catch {
      return true;
    }
  }

  /**
   * Whether the review the session saw on disk is neither in its folder nor at `location`, in a reviews root that is
   * still there.
   */
  async #wentElsewhere(location: ReviewLocation): Promise<boolean> {
    if (!this.#seenOnDisk) return false;
    const [here, there, root] = await Promise.all([
      this.#platform.exists(this.#path),
      this.#platform.exists(reviewFilePath(location)),
      this.#platform.exists(location.root),
    ]);
    return !here && !there && root;
  }

  /**
   * Whether saving the review would change nothing: it would write the text the file already holds, or, for a review a
   * newer Arcue saved, which reads without the fields this build does not know, the review as it was read.
   */
  #unchanged(review: ReviewFile, current: ReviewFile): boolean {
    const text = serializeReview({ ...review, revision: current.revision });
    if (isNewerFormat(current)) return text === serializeReview(current);
    return this.#diskHash !== null && textHash(text) === this.#diskHash;
  }

  async #sync({ adopt = true }: { adopt?: boolean } = {}): Promise<void> {
    const disk = await this.#readDisk();
    if (disk.hash === this.#diskHash) return;
    if (disk.text === null) {
      this.#diskHash = null;
      return;
    }
    const external = parseReview(disk.text, this.#path);
    const before = this.#review;
    this.#diskHash = disk.hash;
    this.#seenOnDisk = true;
    this.#review = { ...external, asset: { ...external.asset, path: this.#location.assetPath } };
    this.history.clear();
    this.#changed(this.#review);
    if (adopt) this.#adopted?.(this.#review, before);
  }

  async #readDisk(): Promise<{ text: string | null; hash: string | null }> {
    await checkReviewPath(this.#platform, this.#location, this.#path);
    const stat = await this.#platform.stat(this.#path);
    if (stat === null) return { text: null, hash: null };
    if (stat.kind !== "file") throw new ArcueError("conflict", `${this.#path} is not a plain file.`);
    const text = await this.#platform.readText(this.#path);
    return { text, hash: textHash(text) };
  }
}

function textHash(text: string): string {
  return contentHash(encoder.encode(text));
}
