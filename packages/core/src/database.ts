import { ArcueError } from "@arcue/protocol";
import { Ulids } from "./comment-ids";
import type { Database, SqlRow, SqlValue } from "./platform";

/** The project every install starts with, which the person never sees named until projects come. */
const MAIN_PROJECT = "Main";

/**
 * The schema changes in order: the database's `user_version` counts those it has. Each runs once, in its own
 * transaction, and never changes after a release: a later change is a new entry.
 */
export const MIGRATIONS: readonly ((db: Database) => void)[] = [
  (db) =>
    db.exec(`
      CREATE TABLE project (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        settings TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE asset (
        id TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        root TEXT,
        seen_at INTEGER NOT NULL,
        look TEXT,
        look_version TEXT
      ) STRICT;
      CREATE INDEX asset_path ON asset (path);
    `),
];

/**
 * Arcue's database as the core uses it: on this build's schema, or read only when a newer build changed the schema.
 * Writes go through `transaction`, which holds SQLite's write lock for its synchronous callback alone.
 */
export class ArcueDatabase {
  readonly #db: Database;
  /** Why the database takes no writes, or null when it does. */
  readonly readOnly: string | null;
  /** The id of the install's one project, which every chat belongs to for now; null when a newer build left none. */
  readonly mainProject: string | null;
  #closed = false;

  private constructor(db: Database, readOnly: string | null) {
    this.#db = db;
    this.readOnly = readOnly;
    const hasProjects = db.get("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'project'");
    const main = hasProjects ? db.get("SELECT id FROM project ORDER BY created_at, id LIMIT 1")?.id : undefined;
    this.mainProject = typeof main === "string" ? main : null;
  }

  /**
   * Brings the database to this build's schema and makes sure it has the main project. One that a newer build changed
   * stays as it is and opens read only.
   */
  static open(db: Database, options: { log(message: string): void; now(): number }): ArcueDatabase {
    const latest = MIGRATIONS.length;
    const version = userVersion(db);
    if (version > latest) {
      options.log(`Arcue's database has schema ${version}, newer than this build's ${latest}, so it opens read only.`);
      return new ArcueDatabase(db, "A newer version of Arcue changed its data. Update Arcue to change it here.");
    }
    for (let next = version; next < latest; next++) {
      const migrate = MIGRATIONS[next];
      if (!migrate) break;
      inTransaction(db, () => {
        if (userVersion(db) !== next) return;
        migrate(db);
        db.exec(`PRAGMA user_version = ${next + 1}`);
      });
    }
    inTransaction(db, () => {
      if (db.get("SELECT 1 AS found FROM project LIMIT 1")) return;
      const now = options.now();
      db.run("INSERT INTO project (id, name, created_at) VALUES (?, ?, ?)", [
        new Ulids("proj_").next(now),
        MAIN_PROJECT,
        now,
      ]);
    });
    return new ArcueDatabase(db, null);
  }

  get(sql: string, params: readonly SqlValue[] = []): SqlRow | undefined {
    return this.#db.get(sql, params);
  }

  all(sql: string, params: readonly SqlValue[] = []): SqlRow[] {
    return this.#db.all(sql, params);
  }

  /**
   * Runs the writes in `write` as one transaction, which another core's writes wait for. `write` must be synchronous:
   * an `await` inside it would hold SQLite's write lock across other work.
   */
  transaction<T>(write: (db: Database) => T): T {
    if (this.readOnly !== null) throw new ArcueError("conflict", this.readOnly);
    return inTransaction(this.#db, () => write(this.#db));
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }
}

function userVersion(db: Database): number {
  const value = db.get("PRAGMA user_version")?.user_version;
  return typeof value === "number" ? value : Number(value ?? 0);
}

function inTransaction<T>(db: Database, write: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  let result: T;
  try {
    result = write();
    if (result instanceof Promise) throw new Error("A database transaction must not wait for anything.");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  db.exec("COMMIT");
  return result;
}
