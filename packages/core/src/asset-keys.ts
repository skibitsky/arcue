import type { ReviewFile } from "@arcue/protocol";
import { ArcueError } from "@arcue/protocol";
import { Ulids } from "./comment-ids";
import type { ArcueDatabase } from "./database";
import type { Database, Platform } from "./platform";
import { driveThere } from "./relink";
import type { MovedKeys } from "./review-move";
import type { ReviewChange, ReviewSession } from "./review-session";
import type { ReviewLocation } from "./review-store";
import { loadReview, modelPathOf, reviewLocationIn } from "./review-store";

/** Where a model was seen: its absolute path, and the root of its repository, or null outside one. */
interface Spot {
  path: string;
  root: string | null;
}

/** What a key's check found: the key, or null for a model that has none, and whether its row says where it is. */
interface Outcome {
  key: string | null;
  settled: boolean;
}

/** How many times a key's row is checked again when another core moved it between the check and the write. */
const ATTEMPTS = 3;

/**
 * Gives models permanent keys, "asset_" and a lowercase ULID, which their review.json keeps, and keeps the `asset`
 * table's record of where each model with a key was last seen. Rows are written only while the database takes writes;
 * a core without them still gives keys. When two review folders claim one key, as when someone copied one by hand, the
 * one the table records keeps it and the other gets a new key, so the two never become one model. Two paths that reach
 * one folder, through a link or in another case, are one review.
 */
export class AssetKeys {
  readonly #platform: Platform;
  readonly #database: () => ArcueDatabase | null;
  readonly #onError: (error: unknown) => void;
  readonly #keys = new Ulids("asset_");

  constructor(platform: Platform, database: () => ArcueDatabase | null, onError: (error: unknown) => void) {
    this.#platform = platform;
    this.#database = database;
    this.#onError = onError;
  }

  /** The model's key. A model without one gets it now, saved in its review.json. */
  async key(session: ReviewSession): Promise<string> {
    const known = session.review.asset.key;
    if (known !== undefined && this.#recordedHere(known, spotOf(session.location))) return known;
    let outcome: Outcome = { key: null, settled: false };
    for (let attempt = 0; attempt < ATTEMPTS && !outcome.settled; attempt++) {
      outcome = await session.run((review) => this.#check(session.location, review, true));
    }
    if (outcome.key === null) throw new ArcueError("internal", "The model got no key.");
    return outcome.key;
  }

  /**
   * Records where the session's model is, when it has a key: it brings the row to the model's path, or gives the
   * model a new key when another review folder holds its key.
   */
  async record(session: ReviewSession): Promise<void> {
    const key = session.review.asset.key;
    const database = this.#writable();
    if (key === undefined || database === null) return;
    if (this.#touch(database, key, spotOf(session.location))) return;
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      const { settled } = await session.run((review) => this.#check(session.location, review, false));
      if (settled) return;
    }
  }

  /**
   * Records a move of a review folder to `to`, which the caller made with `moveReview` and holds the reviews lock of:
   * the kept key's row follows the review from where it was. A row that another core changed meanwhile, or that names
   * another folder holding the key or one that can't be checked, stays for the model's next record to settle. It never
   * rejects; a write that fails is reported.
   */
  async moved(to: ReviewLocation, keys: MovedKeys): Promise<void> {
    const { key } = keys;
    const database = this.#writable();
    if (key === undefined || database === null) return;
    const here = spotOf(to);
    let seen: Spot | undefined;
    try {
      seen = seenAt(database, key);
    } catch (error) {
      this.#onError(error);
      return;
    }
    if (seen !== undefined && !sameSpot(seen, here)) {
      const claim = await this.#claim(key, seen, to);
      if (claim === "copy" || claim === "unknown") return;
    }
    this.#move(key, seen, here);
  }

  async #check(location: ReviewLocation, review: ReviewFile, assign: boolean): Promise<ReviewChange<Outcome>> {
    const here = spotOf(location);
    const key = review.asset.key;
    if (key === undefined) return assign ? this.#withNewKey(review, here) : { next: null, result: settled(null) };
    const database = this.#writable();
    if (database === null) return { next: null, result: settled(key) };
    const seen = seenAt(database, key);
    if (seen !== undefined && !sameSpot(seen, here)) {
      const claim = await this.#claim(key, seen, location);
      if (claim === "copy") return this.#withNewKey(review, here);
      if (claim === "unknown") return { next: null, result: settled(key) };
    }
    const outcome: Outcome = { key, settled: false };
    return { next: null, result: outcome, apply: () => (outcome.settled = this.#move(key, seen, here)) };
  }

  #withNewKey(review: ReviewFile, here: Spot): ReviewChange<Outcome> {
    const key = this.#keys.next(this.#platform.clock.now());
    return {
      next: { ...review, asset: { ...review.asset, key } },
      result: settled(key),
      apply: () => this.#move(key, undefined, here),
    };
  }

  /**
   * Whether the review folder the row names, where the model was seen last, still claims the key: "free" when it is
   * gone or holds another key, "same" when it is this review folder under another path, "copy" when it is another
   * folder with the key, so this one is the copy, and "unknown" when it can't be read or its drive is not connected.
   */
  async #claim(key: string, seen: Spot, here: ReviewLocation): Promise<"free" | "same" | "copy" | "unknown"> {
    const there = reviewLocationIn(this.#platform.appDataDir, seen.root, seen.path);
    if (there === null) return "free";
    if (there.folder === here.folder) return "same";
    try {
      if (!(await driveThere(this.#platform, seen.path))) return "unknown";
      const { review, text } = await loadReview(this.#platform, there);
      if (text === null || review.asset.key !== key) return "free";
      return (await this.#platform.sameFile?.(there.folder, here.folder)) ? "same" : "copy";
    } catch {
      return "unknown";
    }
  }

  #recordedHere(key: string, here: Spot): boolean {
    const database = this.#writable();
    if (database === null) return true;
    try {
      const seen = seenAt(database, key);
      return seen !== undefined && sameSpot(seen, here);
    } catch (error) {
      this.#onError(error);
      return true;
    }
  }

  /** Marks the key's row seen now when it names this spot, which is how most opens find it. */
  #touch(database: ArcueDatabase, key: string, here: Spot): boolean {
    try {
      return database.transaction(
        (db) =>
          db.run("UPDATE asset SET seen_at = ? WHERE id = ? AND path = ? AND root IS ?", [
            this.#platform.clock.now(),
            key,
            here.path,
            here.root,
          ]).changes === 1,
      );
    } catch (error) {
      this.#failed(database, error);
      return true;
    }
  }

  /**
   * Points the key's row at `to`, when it is still at `from`, or still missing for an undefined `from`. False when
   * another core moved or added it meanwhile. A write that fails is reported and counts as done, so it never holds up
   * a review.
   */
  #move(key: string, from: Spot | undefined, to: Spot): boolean {
    const database = this.#writable();
    if (database === null) return true;
    try {
      return database.transaction((db) => {
        const now = seenAt(db, key);
        if (now === undefined ? from !== undefined : from === undefined || !sameSpot(now, from)) return false;
        const seenAtTime = this.#platform.clock.now();
        if (now === undefined) {
          db.run("INSERT INTO asset (id, path, root, seen_at) VALUES (?, ?, ?, ?)", [
            key,
            to.path,
            to.root,
            seenAtTime,
          ]);
        } else {
          db.run("UPDATE asset SET path = ?, root = ?, seen_at = ? WHERE id = ?", [to.path, to.root, seenAtTime, key]);
        }
        return true;
      });
    } catch (error) {
      this.#failed(database, error);
      return true;
    }
  }

  /** Reports a write that failed, unless the database refused it because a newer build changed it, which it logged. */
  #failed(database: ArcueDatabase, error: unknown): void {
    if (database.readOnly === null) this.#onError(error);
  }

  #writable(): ArcueDatabase | null {
    const database = this.#database();
    return database !== null && database.readOnly === null ? database : null;
  }
}

function spotOf(location: ReviewLocation): Spot {
  return { path: modelPathOf(location), root: location.workspaceRoot };
}

function seenAt(db: Pick<Database, "get">, key: string): Spot | undefined {
  const row = db.get("SELECT path, root FROM asset WHERE id = ?", [key]);
  if (row === undefined || typeof row.path !== "string") return undefined;
  return { path: row.path, root: typeof row.root === "string" ? row.root : null };
}

function sameSpot(a: Spot, b: Spot): boolean {
  return a.path === b.path && a.root === b.root;
}

function settled(key: string | null): Outcome {
  return { key, settled: true };
}
