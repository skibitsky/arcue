import { ArcueError } from "@arcue/protocol";
import { Ulids } from "./comment-ids";
import type { Database, Platform, SqlRow, SqlValue, Unlock } from "./platform";

/** The project every install starts with, which the person never sees named until projects come. */
const MAIN_PROJECT = "Main";

/**
 * The name of the lock of the app data folder that a core holds while it opens the database and changes its schema, so
 * that cores starting together back it up and migrate it once.
 */
export const DATABASE_LOCK = "database";

/** How many schemas' backups the database keeps, the newest ones. */
export const BACKUPS_KEPT = 2;

/** One change to the schema. It runs in a transaction of its own and must not wait for anything. */
export type Migration = (db: Database) => void;

/**
 * The schema changes in order: the database's `user_version` counts those it has. Each runs once, in its own
 * transaction, and never changes after a release: a later change is a new entry.
 */
export const MIGRATIONS: readonly Migration[] = [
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
        look_version TEXT,
        moving_until INTEGER
      ) STRICT;
      CREATE INDEX asset_path ON asset (path);
    `),
  (db) =>
    db.exec(`
      CREATE TABLE chat (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES project (id),
        title TEXT,
        preview TEXT NOT NULL,
        provider TEXT NOT NULL,
        agent_thread TEXT,
        status TEXT NOT NULL CHECK (status IN ('idle', 'working', 'waiting')),
        driver TEXT,
        driven_at INTEGER,
        needed_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        read_at INTEGER,
        deleted_at INTEGER,
        revision INTEGER NOT NULL,
        changed INTEGER NOT NULL,
        changed_by TEXT,
        head TEXT NOT NULL
      ) STRICT;
      CREATE INDEX chat_list ON chat (project_id, updated_at DESC, id DESC) WHERE deleted_at IS NULL;
      CREATE INDEX chat_changed ON chat (changed);
      CREATE INDEX chat_driven ON chat (driven_at) WHERE driver IS NOT NULL;
      CREATE TABLE chat_block (
        chat_id TEXT NOT NULL REFERENCES chat (id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        at INTEGER NOT NULL,
        items TEXT NOT NULL,
        PRIMARY KEY (chat_id, seq)
      ) STRICT;
      CREATE TABLE chat_model (
        chat_id TEXT NOT NULL REFERENCES chat (id) ON DELETE CASCADE,
        asset_id TEXT NOT NULL,
        first_at INTEGER NOT NULL,
        last_at INTEGER NOT NULL,
        briefed_version TEXT,
        PRIMARY KEY (chat_id, asset_id)
      ) STRICT;
      CREATE INDEX chat_model_asset ON chat_model (asset_id, last_at DESC);
    `),
  (db) =>
    db.exec(`
      CREATE TABLE asset_alias (
        id TEXT PRIMARY KEY,
        to_id TEXT NOT NULL
      ) STRICT;
      CREATE INDEX asset_alias_to ON asset_alias (to_id);
    `),
  (db) =>
    db.exec(`
      ALTER TABLE asset ADD COLUMN look_claim TEXT;
      ALTER TABLE asset ADD COLUMN look_claim_until INTEGER;
    `),
  (db) =>
    db.exec(`
      CREATE TABLE chat_baseline (
        asset_id TEXT NOT NULL,
        version TEXT NOT NULL,
        chat_id TEXT NOT NULL REFERENCES chat (id) ON DELETE CASCADE,
        PRIMARY KEY (asset_id, version, chat_id)
      ) STRICT;
      INSERT OR IGNORE INTO chat_baseline
        SELECT item.value ->> '$.asset', item.value ->> '$.comparison.version', block.chat_id
        FROM chat_block AS block, json_each(CASE WHEN json_valid(block.items) THEN block.items END) AS item
        WHERE instr(block.items, '"comparison"') AND item.type = 'object' AND item.value ->> '$.kind' = 'user';
      CREATE TRIGGER chat_block_baselines AFTER INSERT ON chat_block
      WHEN instr(NEW.items, '"comparison"') AND json_valid(NEW.items)
      BEGIN
        INSERT OR IGNORE INTO chat_baseline
          SELECT item.value ->> '$.asset', item.value ->> '$.comparison.version', NEW.chat_id
          FROM json_each(NEW.items) AS item
          WHERE item.type = 'object' AND item.value ->> '$.kind' = 'user';
      END;
    `),
];

/** Why a database takes no writes, as a write that it refuses says to the person. */
const NEWER_SCHEMA = "A newer version of Arcue changed its data. Update Arcue to change it here.";
const NOT_MIGRATED = "Arcue couldn't update its data for this version. Restart Arcue to try again.";
const NOT_BACKED_UP = "Arcue couldn't back up its data before updating it. Free some disk space, then restart Arcue.";
const LOCK_BUSY = "Another Arcue was updating its data as this one started. Restart Arcue to use it.";

export interface DatabaseOptions {
  /** Hears what happened to the file, such as a backup or a schema change. */
  log(message: string): void;
  /** Hears what went wrong with the file, such as a migration that failed. Defaults to `log`. */
  warn?(message: string): void;
  now(): number;
  /** The schema changes to run, `MIGRATIONS` unless a test gives others. */
  migrations?: readonly Migration[];
  /**
   * False when the core could not take the database lock, so that it leaves the schema as it is and opens a database on
   * an older schema read only. Defaults to true.
   */
  migrate?: boolean;
}

/**
 * Arcue's database as the core uses it: on this build's schema, or read only when its schema could not be brought to
 * this build's, as when a newer build changed it or a migration failed. A read-only database may be on an older schema
 * than this build's, so a read of a table a later migration adds can throw. A database that a newer build changes while
 * this one has it open turns read only at its next write.
 * Writes go through `transaction`, which holds SQLite's write lock for its synchronous callback alone.
 */
export class ArcueDatabase {
  readonly #db: Database;
  readonly #latest: number;
  readonly #log: (message: string) => void;
  #readOnly: string | null;
  /** The id of the install's one project, which every chat belongs to for now; null when a newer build left none. */
  readonly mainProject: string | null;
  #closed = false;

  private constructor(db: Database, readOnly: string | null, options: DatabaseOptions) {
    this.#db = db;
    this.#readOnly = readOnly;
    this.#latest = (options.migrations ?? MIGRATIONS).length;
    this.#log = options.log;
    const hasProjects = db.get("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'project'");
    const main = hasProjects ? db.get("SELECT id FROM project ORDER BY created_at, id LIMIT 1")?.id : undefined;
    this.mainProject = typeof main === "string" ? main : null;
  }

  /**
   * Brings the database to this build's schema and makes sure it has the main project. Before it changes a schema that
   * holds anything, it backs the file up. One that a newer build changed stays as it is and opens read only, and so
   * does one whose backup or migration failed, which stays on the schema before the migration that failed.
   */
  static open(db: Database, options: DatabaseOptions): ArcueDatabase {
    db.exec("PRAGMA foreign_keys = ON");
    const warn = (message: string) => (options.warn ?? options.log)(message);
    const migrations = options.migrations ?? MIGRATIONS;
    const latest = migrations.length;
    const version = userVersion(db);
    if (version > latest) {
      options.log(`Arcue's database has schema ${version}, newer than this build's ${latest}, so it opens read only.`);
      return new ArcueDatabase(db, NEWER_SCHEMA, options);
    }
    if (version < latest) {
      if (options.migrate === false) {
        warn(`Arcue's database has schema ${version}, older than this build's ${latest}, so it opens read only.`);
        return new ArcueDatabase(db, LOCK_BUSY, options);
      }
      if (version > 0 || db.get("SELECT 1 AS found FROM sqlite_master LIMIT 1") !== undefined) {
        try {
          const backup = db.backUp?.(version, BACKUPS_KEPT);
          if (backup !== undefined) options.log(`Arcue's database on schema ${version} was backed up to ${backup}.`);
        } catch (error) {
          warn(
            `Arcue's database could not be backed up before its schema changed, so it opens read only: ${text(error)}`,
          );
          return new ArcueDatabase(db, NOT_BACKED_UP, options);
        }
      }
      for (let next = version; next < latest; next++) {
        const migrate = migrations[next];
        if (!migrate) break;
        try {
          inTransaction(db, () => {
            if (userVersion(db) !== next) return;
            migrate(db);
            db.exec(`PRAGMA user_version = ${next + 1}`);
          });
        } catch (error) {
          warn(
            `Migration ${next + 1} of Arcue's database failed, so it stays on schema ${next} and opens read only: ${text(error)}`,
          );
          return new ArcueDatabase(db, NOT_MIGRATED, options);
        }
      }
      options.log(`Arcue's database went from schema ${version} to ${latest}.`);
    }
    try {
      inTransaction(db, () => {
        if (db.get("SELECT 1 AS found FROM project LIMIT 1")) return;
        const now = options.now();
        db.run("INSERT INTO project (id, name, created_at) VALUES (?, ?, ?)", [
          new Ulids("proj_").next(now),
          MAIN_PROJECT,
          now,
        ]);
      });
    } catch (error) {
      warn(`Arcue's database could not start its main project, so it opens read only: ${text(error)}`);
      return new ArcueDatabase(db, NOT_MIGRATED, options);
    }
    return new ArcueDatabase(db, null, options);
  }

  /** Why the database takes no writes, or null when it does. */
  get readOnly(): string | null {
    return this.#readOnly;
  }

  get(sql: string, params: readonly SqlValue[] = []): SqlRow | undefined {
    return this.#db.get(sql, params);
  }

  all(sql: string, params: readonly SqlValue[] = []): SqlRow[] {
    return this.#db.all(sql, params);
  }

  /**
   * Runs the writes in `write` as one transaction, which another core's writes wait for. `write` must be synchronous:
   * an `await` inside it would hold SQLite's write lock across other work. A read-only database refuses it with
   * "conflict", and so does one that a newer build changed meanwhile, which stays read only from then on.
   */
  transaction<T>(write: (db: Database) => T): T {
    if (this.#readOnly !== null) throw new ArcueError("conflict", this.#readOnly);
    return inTransaction(this.#db, () => {
      const version = userVersion(this.#db);
      if (version > this.#latest) this.#newerSchema(version);
      return write(this.#db);
    });
  }

  /** Turns the database read only for good, since a newer build changed its schema, and refuses the write. */
  #newerSchema(version: number): never {
    this.#readOnly = NEWER_SCHEMA;
    this.#log(
      `Arcue's database has schema ${version}, newer than this build's ${this.#latest}, so it is read only from now on.`,
    );
    throw new ArcueError("conflict", NEWER_SCHEMA);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }
}

/**
 * Opens Arcue's database where the platform keeps one, holding the database lock while it opens the file and brings it
 * to this build's schema. Without the lock, as when another core kept it too long, it changes no schema. Null when the
 * platform keeps no database or the file can't be opened, which `warn` hears about: a core without its database still
 * opens and reviews models.
 */
export async function startDatabase(
  platform: Platform,
  options: Omit<DatabaseOptions, "now" | "migrate">,
): Promise<ArcueDatabase | null> {
  const open = platform.openDatabase;
  if (!open) return null;
  const warn = (message: string) => (options.warn ?? options.log)(message);
  let unlock: Unlock | null = null;
  try {
    unlock = await platform.lock(platform.appDataDir, DATABASE_LOCK);
  } catch (error) {
    warn(`Arcue's database opens without its lock: ${text(error)}`);
  }
  try {
    let db: Database;
    try {
      db = open.call(platform, warn);
    } catch (error) {
      warn(`Arcue's database could not be opened, so this core keeps none: ${text(error)}`);
      return null;
    }
    try {
      return ArcueDatabase.open(db, { ...options, now: () => platform.clock.now(), migrate: unlock !== null });
    } catch (error) {
      warn(`Arcue's database could not be read, so this core keeps none: ${text(error)}`);
      try {
        db.close();
      } catch {}
      return null;
    }
  } finally {
    await unlock?.();
  }
}

function userVersion(db: Database): number {
  const value = db.get("PRAGMA user_version")?.user_version;
  return typeof value === "number" ? value : Number(value ?? 0);
}

/**
 * Runs `write` between `BEGIN IMMEDIATE` and `COMMIT`. When `write` or the commit throws, it rolls back, so the
 * connection never stays in a transaction, and rethrows.
 */
function inTransaction<T>(db: Database, write: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = write();
    if (result instanceof Promise) throw new Error("A database transaction must not wait for anything.");
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw error;
  }
}

function text(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
