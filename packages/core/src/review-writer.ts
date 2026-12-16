import { ArcueError } from "@arcue/protocol";
import { insideWithoutLinks } from "./links";
import { copiesFolder } from "./objects";
import { basename, dirname, joinPath, normalizePath, pathInside } from "./paths";
import type { Platform } from "./platform";
import {
  ARCUE_FOLDER,
  checkReviewPath,
  modelPathOf,
  OBJECTS_FOLDER,
  REVIEWS_LOCK,
  type ReviewLocation,
  reviewFilePath,
  reviewLocationIn,
} from "./review-store";

function checkedLocation(platform: Platform, location: ReviewLocation): ReviewLocation {
  const found = reviewLocationIn(platform.appDataDir, location.workspaceRoot, modelPathOf(location));
  if (
    !found ||
    found.root !== location.root ||
    found.folder !== location.folder ||
    found.assetPath !== location.assetPath
  )
    throw new ArcueError("internal", "The review folder does not match the model.");
  return Object.freeze(found);
}

export interface ReviewFiles {
  write(path: string, data: Uint8Array | string): Promise<void>;
  remove(path: string): Promise<void>;
}

class ReviewWriter {
  readonly location: Readonly<ReviewLocation>;
  readonly #platform: Platform;
  readonly #pending = new Set<Promise<unknown>>();
  #active = true;

  private constructor(platform: Platform, location: ReviewLocation) {
    this.#platform = platform;
    this.location = checkedLocation(platform, location);
  }

  static async lock<Result>(
    platform: Platform,
    location: ReviewLocation,
    use: (writer: ReviewWriter) => Promise<Result>,
  ): Promise<Result> {
    const writer = new ReviewWriter(platform, location);
    const unlock = await platform.lock(writer.location.workspaceRoot ?? platform.appDataDir, REVIEWS_LOCK);
    try {
      return await use(writer);
    } finally {
      writer.#active = false;
      if (writer.#pending.size) await Promise.allSettled(writer.#pending);
      await unlock();
    }
  }

  #run<T>(operation: () => Promise<T>): Promise<T> {
    if (!this.#active) return Promise.reject(new ArcueError("internal", "The reviews lock has been released."));
    const pending = operation();
    this.#pending.add(pending);
    const done = () => this.#pending.delete(pending);
    void pending.then(done, done);
    return pending;
  }

  async #file(path: string): Promise<string> {
    const file = normalizePath(path);
    const relative = pathInside(this.location.folder, file);
    if (!relative || relative.toLowerCase() === "review.json")
      throw new ArcueError("conflict", `${path} is not an auxiliary file of this review.`);
    await checkReviewPath(this.#platform, this.location, file);
    return file;
  }

  readonly files: ReviewFiles = {
    write: (path, data) => this.#run(async () => this.#platform.writeFileAtomic(await this.#file(path), data)),
    remove: (path) => this.#run(async () => this.#platform.remove(await this.#file(path))),
  };

  saveReview(text: string): Promise<void> {
    return this.#run(async () => {
      const path = reviewFilePath(this.location);
      await checkReviewPath(this.#platform, this.location, path);
      await this.#platform.writeFileAtomic(path, text);
    });
  }

  prepareArcueFolder(): Promise<void> {
    return this.#run(async () => {
      if (this.location.workspaceRoot === null) return;
      const folder = joinPath(this.location.workspaceRoot, ARCUE_FOLDER);
      const stat = await this.#platform.stat(folder);
      if (stat !== null && stat.kind !== "directory") return;
      if (stat !== null && (await this.#platform.list(folder)).some((entry) => entry.name !== OBJECTS_FOLDER)) return;
      await this.#platform.writeFileAtomic(joinPath(folder, ".gitignore"), "*\n");
    });
  }

  prepareObjects(): Promise<string | null> {
    return this.#run(async () => {
      const folder = await copiesFolder(this.#platform, this.location);
      if (folder === null) return null;
      const stat = await this.#platform.stat(folder);
      if (stat !== null && stat.kind !== "directory") return null;
      await this.prepareArcueFolder();
      if (this.location.workspaceRoot === null) await this.#platform.mkdir(folder);
      else {
        const ignore = joinPath(folder, ".gitignore");
        if (!(await this.#platform.exists(ignore))) await this.#platform.writeFileAtomic(ignore, "*\n");
      }
      return folder;
    });
  }

  removeObject(name: string): Promise<void> {
    return this.#run(async () => {
      const folder = await copiesFolder(this.#platform, this.location);
      if (folder === null) throw new ArcueError("conflict", "The objects folder is no longer available.");
      const path = joinPath(folder, name);
      if (basename(path) !== name || dirname(path) !== folder) throw new ArcueError("internal", "Invalid object name.");
      await this.#platform.remove(path);
    });
  }

  checkMove(from: ReviewLocation, to: ReviewLocation): void {
    if (
      !this.#active ||
      to.folder !== this.location.folder ||
      from.root !== this.location.root ||
      to.root !== from.root
    )
      throw new ArcueError("internal", "The review move needs the lock of both locations.");
    checkedLocation(this.#platform, from);
    checkedLocation(this.#platform, to);
  }

  clearTarget(): Promise<void> {
    return this.#run(async () => {
      await checkReviewPath(this.#platform, this.location, this.location.folder);
      await this.#platform.remove(this.location.folder);
    });
  }

  moveFrom(from: ReviewLocation, undo = false): Promise<void> {
    return this.#run(async () => {
      this.checkMove(from, this.location);
      const source = from.folder;
      const target = this.location.folder;
      await checkReviewPath(this.#platform, from, source);
      await checkReviewPath(this.#platform, this.location, target);
      if (undo) await this.#platform.rename(target, source);
      else await this.#platform.rename(source, target);
    });
  }

  removeEmptyParents(from: ReviewLocation): Promise<void> {
    return this.#run(async () => {
      this.checkMove(from, this.location);
      const root = this.location.workspaceRoot ?? this.#platform.appDataDir;
      for (let folder = dirname(from.folder); pathInside(this.location.root, folder); folder = dirname(folder)) {
        if (!(await insideWithoutLinks(this.#platform, root, folder))) return;
        await this.#platform.removeEmptyFolder(folder);
      }
    });
  }
}

/** Provides one review's writer until the callback finishes. For a move, lock the destination. */
export const lockReviews = ReviewWriter.lock;
export type { ReviewWriter };
