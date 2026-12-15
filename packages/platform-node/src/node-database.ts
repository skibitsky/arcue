import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, join, parse } from "node:path";
import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";
import type { Database, SqlRow, SqlValue } from "@arcue/core";
import { renameSyncWithRetry } from "./rename-retry";

/** Arcue's database in its data folder, beside `settings.json` and `bridge.json`. */
export const DATABASE_FILE = "arcue.db";

/** How long a write waits for another connection's write to end before it throws. */
const BUSY_TIMEOUT_MS = 5_000;

/** How many prepared statements a connection keeps, the ones used last. */
const STATEMENTS_KEPT = 128;

/** SQLite's result codes for a file that is damaged and for one that is no database. */
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

type Sqlite = typeof import("node:sqlite");

let sqlite: Sqlite | null = null;

/**
 * Opens Arcue's database file, creating its folder and the file when they are missing: in WAL mode, so reads never wait,
 * syncing to disk at checkpoints rather than at every commit, so a commit takes microseconds and only a power loss can
 * undo the last ones, with a busy timeout, so a write waits a few seconds for another process's write, with foreign
 * keys on, and with a cache of prepared statements. A file SQLite can't read as a database, as when it is no database
 * or its header or pages are damaged, is moved aside with its `-shm` file to a name that says so, with what its `-wal`
 * file held checked in, which `log` hears, and a new database starts, unless another connection has it open, since
 * that one would go on writing into the file that moved. Throws when the file can't be opened at all, as when the
 * folder can't be written, when it is unreadable and in use, and for a migrated database whose schema this SQLite
 * can't parse, which a newer Arcue on a newer SQLite may have written; those files stay as they are.
 */
export function openNodeDatabase(file: string, log: (message: string) => void): Database {
  mkdirSync(dirname(file), { recursive: true });
  const moveIfUnreadable = (problem: string) => {
    if (inUse(file)) {
      throw new Error(
        `Arcue's database ${file} could not be read (${problem}), and another Arcue has it open, so it stays as it is.`,
      );
    }
    const moved = moveAside(file);
    log(
      `Arcue's database ${file} could not be read (${problem}), so it was moved to ${basename(moved)} and a new one started.`,
    );
  };
  const problem = readProblem(file);
  if (problem !== null) moveIfUnreadable(problem);
  try {
    return connect(file, log);
  } catch (error) {
    if (!unreadable(error)) throw error;
    moveIfUnreadable(messageOf(error));
    return connect(file, log);
  }
}

/**
 * Whether another connection, in this process or another, may have the file open. Every connection in WAL mode keeps
 * the `-wal` file until the last one closes and holds a shared lock on the file meanwhile, so without a `-wal` file
 * there is none. With one, a connection in exclusive locking mode takes the exclusive lock, which SQLite refuses while
 * another holds its shared one, before it reads the file: the file is free when that read works or finds the file
 * unreadable, and counts as in use when anything else goes wrong. When it is free, that connection checks the `-wal`
 * file's pages into the file and deletes it as it closes, as the last connection to close does.
 */
function inUse(file: string): boolean {
  if (!existsSync(`${file}-wal`)) return false;
  let db: DatabaseSync;
  try {
    db = new (loadSqlite().DatabaseSync)(file, { timeout: 0 });
  } catch {
    return true;
  }
  try {
    db.exec("PRAGMA locking_mode = EXCLUSIVE");
    db.prepare("SELECT count(*) AS tables FROM sqlite_master").get();
    return false;
  } catch (error) {
    return !unreadable(error);
  } finally {
    db.close();
  }
}

/**
 * Why SQLite can't read the file as a database, or null when it can, or when the file is missing or can't be opened
 * at all. It reads in a read-only connection, which leaves the `-wal` and `-shm` files as they are, while a connection
 * that writes would check them in or delete them as it closes.
 */
function readProblem(file: string): string | null {
  if (!existsSync(file)) return null;
  let db: DatabaseSync;
  try {
    db = new (loadSqlite().DatabaseSync)(file, { readOnly: true, timeout: BUSY_TIMEOUT_MS });
  } catch {
    return null;
  }
  try {
    db.prepare("SELECT count(*) AS tables FROM sqlite_master").get();
    return null;
  } catch (error) {
    if (!unreadable(error)) return null;
    if (messageOf(error).startsWith("malformed database schema") && migrated(db)) {
      throw new Error(
        `Arcue's database ${file} has a schema this build can't read, as a newer Arcue may have left it, so it stays as it is: ${messageOf(error)}`,
      );
    }
    return messageOf(error);
  } finally {
    db.close();
  }
}

/** Whether the file's header says Arcue migrated it, which SQLite reads without parsing the schema. */
function migrated(db: DatabaseSync): boolean {
  try {
    return Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0) > 0;
  } catch {
    return false;
  }
}

/**
 * Node's SQLite, loaded once. Node 22 warns that it is experimental as it loads; that warning alone is dropped, so it
 * never reaches the command line's output or a person.
 */
function loadSqlite(): Sqlite {
  if (sqlite) return sqlite;
  const emitWarning = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (!isSqliteWarning(warning, rest[0])) Reflect.apply(emitWarning, process, [warning, ...rest]);
  }) as typeof process.emitWarning;
  try {
    const loaded = process.getBuiltinModule("node:sqlite") as Sqlite | undefined;
    if (!loaded) throw new Error("This Node has no SQLite. Arcue needs Node 22.16 or later.");
    sqlite = loaded;
    return loaded;
  } finally {
    process.emitWarning = emitWarning;
  }
}

/** Whether a warning is the one Node 22 gives as it loads SQLite: `emitWarning(message, "ExperimentalWarning")`. */
function isSqliteWarning(warning: string | Error, type: unknown): boolean {
  const kind = typeof type === "object" && type !== null && "type" in type ? type.type : type;
  return (
    typeof warning === "string" &&
    kind === "ExperimentalWarning" &&
    warning.startsWith("SQLite is an experimental feature")
  );
}

function connect(file: string, log: (message: string) => void): Database {
  const db = new (loadSqlite().DatabaseSync)(file, { timeout: BUSY_TIMEOUT_MS, enableForeignKeyConstraints: true });
  try {
    const mode = db.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode;
    if (mode !== "wal") log(`Arcue's database ${file} could not use WAL mode, so it uses ${String(mode)}.`);
    db.exec("PRAGMA synchronous = NORMAL");
    db.exec("PRAGMA foreign_keys = ON");
    db.prepare("SELECT count(*) AS tables FROM sqlite_master").get();
  } catch (error) {
    db.close();
    throw error;
  }
  return wrap(db, file, log);
}

function wrap(db: DatabaseSync, file: string, log: (message: string) => void): Database {
  const statements = new Map<string, StatementSync>();
  const statement = (sql: string): StatementSync => {
    const cached = statements.get(sql);
    if (cached) {
      statements.delete(sql);
      statements.set(sql, cached);
      return cached;
    }
    const prepared = db.prepare(sql);
    statements.set(sql, prepared);
    if (statements.size > STATEMENTS_KEPT) {
      const [oldest] = statements.keys();
      if (oldest !== undefined) statements.delete(oldest);
    }
    return prepared;
  };
  const bind = (params: readonly SqlValue[]) => params as SQLInputValue[];
  return {
    exec: (sql) => db.exec(sql),
    run: (sql, params = []) => ({ changes: Number(statement(sql).run(...bind(params)).changes) }),
    get: (sql, params = []) => statement(sql).get(...bind(params)) as SqlRow | undefined,
    all: (sql, params = []) => statement(sql).all(...bind(params)) as SqlRow[],
    close: () => {
      statements.clear();
      db.close();
    },
    backUp: (schema, keep) => backUp(db, file, schema, keep, log),
  };
}

/**
 * Copies the database with `VACUUM INTO` to "<name>-schema-<schema>-backup<ext>" beside it, through a temporary file so
 * that a backup is never half written, then removes the backups of all but the newest `keep` schemas and the temporary
 * files of backups that never finished. A file it can't remove stays, which `log` hears, since the backup is made. The
 * caller holds the database lock, so no other backup runs meanwhile.
 */
function backUp(db: DatabaseSync, file: string, schema: number, keep: number, log: (message: string) => void): string {
  const { dir, name, ext } = parse(file);
  const backup = `${name}-schema-${schema}-backup${ext}`;
  const temporary = join(dir, `.${backup}.${randomUUID()}.tmp`);
  try {
    db.prepare("VACUUM INTO ?").run(temporary);
    renameSyncWithRetry(temporary, join(dir, backup));
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  const pattern = new RegExp(`^${escaped(name)}-schema-(\\d+)-backup${escaped(ext)}$`);
  const unfinished = new RegExp(`^\\.${escaped(name)}-schema-\\d+-backup${escaped(ext)}\\..+\\.tmp$`);
  try {
    const entries = readdirSync(dir);
    const older = entries
      .flatMap((entry) => {
        const match = pattern.exec(entry);
        return match ? [{ entry, schema: Number(match[1]) }] : [];
      })
      .sort((a, b) => b.schema - a.schema)
      .slice(keep)
      .map(({ entry }) => entry);
    for (const entry of [...older, ...entries.filter((entry) => unfinished.test(entry))]) {
      try {
        rmSync(join(dir, entry), { force: true, maxRetries: 3 });
      } catch (error) {
        log(`Arcue's database could not remove ${entry}, which stays: ${messageOf(error)}`);
      }
    }
  } catch (error) {
    log(`Arcue's database could not list its old backups, which stay: ${messageOf(error)}`);
  }
  return backup;
}

/** Whether SQLite opened the file but could not read it as a database. */
function unreadable(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("errcode" in error)) return false;
  const code = typeof error.errcode === "number" ? error.errcode & 0xff : null;
  return code === SQLITE_CORRUPT || code === SQLITE_NOTADB;
}

/**
 * Moves the database aside to "<name>-unreadable-<time><ext>", its `-wal` and `-shm` files first, so a new database
 * never starts from the old one's log.
 */
function moveAside(file: string): string {
  const { dir, name, ext } = parse(file);
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  let target = join(dir, `${name}-unreadable-${stamp}${ext}`);
  for (let copy = 2; ["", "-wal", "-shm"].some((suffix) => existsSync(`${target}${suffix}`)); copy++) {
    target = join(dir, `${name}-unreadable-${stamp}-${copy}${ext}`);
  }
  for (const suffix of ["-wal", "-shm"]) {
    try {
      renameSyncWithRetry(`${file}${suffix}`, `${target}${suffix}`);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }
  renameSyncWithRetry(file, target);
  return target;
}

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
