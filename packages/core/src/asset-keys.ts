import type { ReviewFile } from "@arcue/protocol";
import { ArcueError } from "@arcue/protocol";
import { touchChatsOf } from "./chat-store";
import { Ulids } from "./comment-ids";
import type { ArcueDatabase } from "./database";
import type { Database, Platform } from "./platform";
import { driveThere } from "./relink";
import type { MovedKeys, ReviewMove } from "./review-move";
import { moveReview } from "./review-move";
import type { ReviewChange, ReviewSession } from "./review-session";
import type { ReviewLocation } from "./review-store";
import { loadReview, modelPathOf, reviewLocationIn } from "./review-store";
import type { ReviewWriter } from "./review-writer";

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

/** How long a row says its review is being moved, unless the move records where it went sooner. */
const MOVING_MS = 60_000;

/** Hears when the record of a model with a key changes in a way the chats that name it show. */
export interface KeyChanges {
  /** The core the changes are marked with, as `ChatStore.core`; null before it has one. */
  by(): string | null;
  /** The model with the key is at `path` now, as after a rename or a move. */
  moved(key: string, path: string): void;
  /** The chats of keys handed over to `to`, as of a review a move replaced, by id, name `to` now. */
  handedOver(from: readonly string[], to: string, chats: readonly string[]): void;
}

/**
 * Gives models permanent keys, "asset_" and a lowercase ULID, which their review.json keeps, and keeps the `asset`
 * table's record of where each model with a key was last seen. Rows are written only while the database takes writes;
 * a core without them still gives keys. When two review folders claim one key, as when someone copied one by hand, the
 * one the table records keeps it and the other gets a new key, so the two never become one model; so does the other
 * while the recorded one can't be read or its drive is not connected. Two paths that reach one folder, through a link
 * or in another case, are one review. A key whose review a move replaced is handed over to the key that took its
 * place. A row counts only while the review at its place holds its key, so a row left at a place whose review holds
 * another key, as when a core failed between a move and its write, is dropped as the place is next recorded. A key
 * whose review is gone from its place, as when its folder was deleted, is handed over to the new key the model there
 * gets, so the chats that worked on the model keep it.
 */
export class AssetKeys {
  readonly #platform: Platform;
  readonly #database: () => ArcueDatabase | null;
  readonly #onError: (error: unknown) => void;
  readonly #changes: KeyChanges | null;
  readonly #keys = new Ulids("asset_");

  constructor(
    platform: Platform,
    database: () => ArcueDatabase | null,
    onError: (error: unknown) => void,
    changes: KeyChanges | null = null,
  ) {
    this.#platform = platform;
    this.#database = database;
    this.#onError = onError;
    this.#changes = changes;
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
   * Moves a review folder with `moveReview`, under the reviews lock the caller holds, and records where it went. While
   * it moves, the row at its old place says so, so another core that finds that folder gone meanwhile never takes the
   * key for a copy of the review elsewhere.
   */
  async moveReview(writer: ReviewWriter, move: ReviewMove): Promise<void> {
    writer.checkMove(move.from, move.to);
    this.#markMoving(spotOf(move.from));
    await this.#moved(move.to, await moveReview(this.#platform, writer, move));
  }

  /**
   * Records a move of a review folder to `to`: the kept key's row follows the review from where it was, and a key
   * whose review the move replaced is handed over to the kept key. A row that another core changed meanwhile, or that
   * names another folder holding the key or one that can't be checked, stays for the model's next record to settle.
   * It never rejects; a write that fails is reported.
   */
  async #moved(to: ReviewLocation, keys: MovedKeys): Promise<void> {
    const { key, replaced } = keys;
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
      const claim = await this.#claim(key, seen, to, false);
      if (claim === "copy" || claim === "unknown") return;
    }
    this.#move(key, seen, here, replaced);
  }

  async #check(location: ReviewLocation, review: ReviewFile, assign: boolean): Promise<ReviewChange<Outcome>> {
    const here = spotOf(location);
    const key = review.asset.key;
    if (key === undefined) return assign ? this.#withNewKey(review, here, true) : { next: null, result: settled(null) };
    const database = this.#writable();
    if (database === null) return { next: null, result: settled(key) };
    const seen = seenAt(database, key);
    if (seen !== undefined && !sameSpot(seen, here)) {
      const claim = await this.#claim(key, seen, location, true);
      if (claim === "copy" || claim === "unknown") return this.#withNewKey(review, here);
    }
    const outcome: Outcome = { key, settled: false };
    return { next: null, result: outcome, apply: () => (outcome.settled = this.#move(key, seen, here)) };
  }

  /** Gives the review a new key. With `adopt`, for a review that had none, the keys of rows at its place pass to it. */
  #withNewKey(review: ReviewFile, here: Spot, adopt = false): ReviewChange<Outcome> {
    const key = this.#keys.next(this.#platform.clock.now());
    return {
      next: { ...review, asset: { ...review.asset, key } },
      result: settled(key),
      apply: () => this.#move(key, undefined, here, undefined, adopt),
    };
  }

  /**
   * Whether the review folder the row names, where the model was seen last, still claims the key: "free" when it is
   * gone or holds another key, "same" when it is this review folder under another path, "copy" when it is another
   * folder with the key, so this one is the copy, and "unknown" when it can't be read or its drive is not connected,
   * or, `mindingMoves`, when it is gone while another core moves it.
   */
  async #claim(
    key: string,
    seen: Spot,
    here: ReviewLocation,
    mindingMoves: boolean,
  ): Promise<"free" | "same" | "copy" | "unknown"> {
    const there = reviewLocationIn(this.#platform.appDataDir, seen.root, seen.path);
    if (there === null) return "free";
    if (there.folder === here.folder) return "same";
    try {
      if (!(await driveThere(this.#platform, seen.path))) return "unknown";
      if (await this.#platform.sameFile?.(there.folder, here.folder)) return "same";
      const { review, text } = await loadReview(this.#platform, there);
      if (text === null && mindingMoves && this.#beingMoved(key)) return "unknown";
      return text === null || review.asset.key !== key ? "free" : "copy";
    } catch {
      return "unknown";
    }
  }

  /** Marks the row at a review's place as moving, so that a check finding the folder gone meanwhile waits for it. */
  #markMoving(from: Spot): void {
    const database = this.#writable();
    if (database === null) return;
    try {
      database.transaction((db) =>
        db.run("UPDATE asset SET moving_until = ? WHERE path = ? AND root IS ?", [
          this.#platform.clock.now() + MOVING_MS,
          from.path,
          from.root,
        ]),
      );
    } catch (error) {
      this.#failed(database, error);
    }
  }

  /** Whether a core is moving the key's review now, as its row says. */
  #beingMoved(key: string): boolean {
    const until = this.#writable()?.get("SELECT moving_until FROM asset WHERE id = ?", [key])?.moving_until;
    return until !== undefined && until !== null && Number(until) > this.#platform.clock.now();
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
   * Points the key's row at `to`, when it is still at `from`, or still missing for an undefined `from`, hands
   * `replaced`, the key of a review a move replaced at `to`, over to it unless that key's row names another place, and
   * drops the other rows at `to`, since the review there holds this key now, or with `adopt` hands their keys over to
   * it. The chats that name the key hear of a new path, and of keys handed over to it. False when another core moved or
   * added the key's row meanwhile. A write that fails is reported and counts as done, so it never holds up a review.
   */
  #move(key: string, from: Spot | undefined, to: Spot, replaced?: string, adopt = false): boolean {
    const database = this.#writable();
    if (database === null) return true;
    let done: { moved: boolean; handed: string[]; chats: string[] } | null;
    try {
      done = database.transaction((db) => {
        const now = seenAt(db, key);
        if (now === undefined ? from !== undefined : from === undefined || !sameSpot(now, from)) return null;
        const seenAtTime = this.#platform.clock.now();
        if (now === undefined) {
          db.run("INSERT INTO asset (id, path, root, seen_at) VALUES (?, ?, ?, ?)", [
            key,
            to.path,
            to.root,
            seenAtTime,
          ]);
        } else {
          db.run("UPDATE asset SET path = ?, root = ?, seen_at = ?, moving_until = NULL WHERE id = ?", [
            to.path,
            to.root,
            seenAtTime,
            key,
          ]);
        }
        const handed: string[] = [];
        if (replaced !== undefined && replaced !== key) {
          const place = seenAt(db, replaced);
          if (place === undefined || sameSpot(place, to)) {
            handOverKey(db, replaced, key);
            handed.push(replaced);
          }
        }
        if (adopt) {
          const others = db.all("SELECT id FROM asset WHERE path = ? AND root IS ? AND id != ?", [
            to.path,
            to.root,
            key,
          ]);
          for (const other of others) {
            if (typeof other.id !== "string") continue;
            handOverKey(db, other.id, key);
            handed.push(other.id);
          }
        }
        db.run("DELETE FROM asset WHERE path = ? AND root IS ? AND id != ?", [to.path, to.root, key]);
        const moved = now !== undefined && now.path !== to.path;
        const chats = moved || handed.length > 0 ? touchChatsOf(db, key, this.#changes?.by() ?? null) : [];
        return { moved, handed, chats };
      });
    } catch (error) {
      this.#failed(database, error);
      return true;
    }
    if (done === null) return false;
    try {
      if (done.moved) this.#changes?.moved(key, to.path);
      if (done.handed.length > 0) this.#changes?.handedOver(done.handed, key, done.chats);
    } catch (error) {
      this.#onError(error);
    }
    return true;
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

/**
 * Hands a key over to the key that took its model's place, in the caller's transaction, as when a review replaced an
 * untouched one that had a key of its own: the key's row goes, so it never names a place whose review holds another,
 * and the chats that worked on the model link to the kept key, a chat that linked to both keys once, from the first
 * time it worked on either to the last, and `asset_alias` names the kept key for it, and for keys handed over to it
 * before, so the chats' model lines that name it show the kept key. Only a move that removed the key's review, or a new
 * key for a model whose place had no review any more, hands it over; a row left where another review with a key is now
 * is dropped, as two models never become one without that evidence.
 */
export function handOverKey(db: Database, key: string, to: string): void {
  if (key === to) return;
  db.run("DELETE FROM asset WHERE id = ?", [key]);
  db.run("DELETE FROM asset_alias WHERE id = ?", [to]);
  db.run("UPDATE asset_alias SET to_id = ? WHERE to_id = ?", [to, key]);
  db.run("INSERT INTO asset_alias (id, to_id) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET to_id = excluded.to_id", [
    key,
    to,
  ]);
  db.run(
    `INSERT INTO chat_model (chat_id, asset_id, first_at, last_at, briefed_version)
     SELECT chat_id, ?, first_at, last_at, briefed_version FROM chat_model WHERE asset_id = ?
     ON CONFLICT (chat_id, asset_id) DO UPDATE SET
       first_at = MIN(first_at, excluded.first_at),
       last_at = MAX(last_at, excluded.last_at),
       briefed_version = COALESCE(briefed_version, excluded.briefed_version)`,
    [to, key],
  );
  db.run("DELETE FROM chat_model WHERE asset_id = ?", [key]);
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
