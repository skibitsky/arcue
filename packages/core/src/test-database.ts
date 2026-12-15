import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import type { Database, SqlRow, SqlValue } from "./platform";

/**
 * Opens a SQLite file for a test's cores, as a host opens `arcue.db`: in WAL mode, waiting for another connection's
 * write. Each call is a connection of its own, so two cores of a test share the file as two processes would.
 */
export function openTestDatabase(path: string): Database {
  const db = new DatabaseSync(path, { timeout: 5_000 });
  db.exec("PRAGMA journal_mode = WAL");
  const statements = new Map<string, StatementSync>();
  const statement = (sql: string) => {
    let prepared = statements.get(sql);
    if (!prepared) {
      prepared = db.prepare(sql);
      statements.set(sql, prepared);
    }
    return prepared;
  };
  const bind = (params: readonly SqlValue[]) => params as SQLInputValue[];
  return {
    exec: (sql) => db.exec(sql),
    run: (sql, params = []) => ({ changes: Number(statement(sql).run(...bind(params)).changes) }),
    get: (sql, params = []) => statement(sql).get(...bind(params)) as SqlRow | undefined,
    all: (sql, params = []) => statement(sql).all(...bind(params)) as SqlRow[],
    close: () => db.close(),
  };
}

/** A new SQLite file in a folder of its own, which the returned function removes. */
export function testDatabaseFile(): { path: string; remove(): void } {
  const folder = mkdtempSync(join(tmpdir(), "arcue-db-"));
  return { path: join(folder, "arcue.db"), remove: () => rmSync(folder, { recursive: true, force: true }) };
}
