import { afterEach, describe, expect, it } from "vitest";
import type { Migration } from "./database";
import { ArcueDatabase, BACKUPS_KEPT, DATABASE_LOCK, MIGRATIONS, startDatabase } from "./database";
import { ManualClock } from "./manual-clock";
import { MemoryPlatform } from "./memory-platform";
import type { Database } from "./platform";
import { openTestDatabase, testBackups, testDatabaseFile } from "./test-database";
import { HERO, heroFiles, openAsset, startSecondCore, startTestCore } from "./test-support";

const options = { log: () => undefined, now: () => Date.UTC(2026, 11, 15) };

/** The real first migration, then one more per name, each adding a table of that name. */
function migrationsAdding(...tables: string[]): Migration[] {
  const [first] = MIGRATIONS;
  if (!first) throw new Error("The database has no first migration.");
  return [
    first,
    ...tables.map(
      (table): Migration =>
        (db) =>
          db.exec(`CREATE TABLE ${table} (id TEXT) STRICT`),
    ),
  ];
}

function tables(db: ArcueDatabase): string[] {
  return db.all("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map((row) => String(row.name));
}

describe("ArcueDatabase", () => {
  const files: { remove(): void }[] = [];
  const newFile = () => {
    const file = testDatabaseFile();
    files.push(file);
    return file.path;
  };
  afterEach(() => {
    for (const file of files.splice(0)) file.remove();
  });

  it("brings a new database to this build's schema", () => {
    const db = ArcueDatabase.open(openTestDatabase(newFile()), options);
    expect(db.readOnly).toBeNull();
    expect(db.get("PRAGMA user_version")).toEqual({ user_version: MIGRATIONS.length });
    expect(db.all("SELECT id, name FROM project")).toEqual([{ id: db.mainProject, name: "Main" }]);
    expect(db.mainProject).toMatch(/^proj_[0-9a-z]{26}$/);
    db.close();
  });

  it("opens a database a newer build changed read only", () => {
    const path = newFile();
    const raw = openTestDatabase(path);
    raw.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`);
    raw.close();
    const logged: string[] = [];
    const db = ArcueDatabase.open(openTestDatabase(path), { ...options, log: (message) => logged.push(message) });
    expect(db.readOnly).toMatch(/newer version of Arcue/);
    expect(() => db.transaction(() => undefined)).toThrow(/newer version of Arcue/);
    expect(logged).toHaveLength(1);
    expect(testBackups(path)).toEqual([]);
    db.close();
  });

  it("turns read only at its next write once a newer build changed the schema it has open, writing nothing", () => {
    const path = newFile();
    const logged: string[] = [];
    const older = ArcueDatabase.open(openTestDatabase(path), { ...options, log: (message) => logged.push(message) });
    older.transaction((db) => db.run("INSERT INTO asset (id, path, root, seen_at) VALUES ('asset_a', '/a', NULL, 1)"));
    expect(older.readOnly).toBeNull();
    const newer = ArcueDatabase.open(openTestDatabase(path), {
      ...options,
      migrations: [...MIGRATIONS, (db) => db.exec("ALTER TABLE asset ADD COLUMN project TEXT NOT NULL DEFAULT 'x'")],
    });
    expect(newer.get("PRAGMA user_version")).toEqual({ user_version: MIGRATIONS.length + 1 });
    logged.splice(0);

    let wrote = 0;
    const write = () =>
      older.transaction((db) => {
        wrote++;
        db.run("INSERT INTO asset (id, path, root, seen_at) VALUES ('asset_b', '/b', NULL, 1)");
      });
    expect(write).toThrow(
      expect.objectContaining({ code: "conflict", message: expect.stringMatching(/newer version/) }),
    );
    expect(older.readOnly).toMatch(/newer version of Arcue/);
    expect(logged).toEqual([
      `Arcue's database has schema ${MIGRATIONS.length + 1}, newer than this build's ${MIGRATIONS.length}, so it is read only from now on.`,
    ]);
    expect(write).toThrow(/newer version of Arcue/);
    expect(wrote).toBe(0);
    expect(logged).toHaveLength(1);
    expect(newer.all("SELECT id, project FROM asset")).toEqual([{ id: "asset_a", project: "x" }]);
    newer.transaction((db) => db.run("INSERT INTO asset (id, path, seen_at) VALUES ('asset_c', '/c', 1)"));
    expect(older.get("SELECT count(*) AS count FROM asset")).toEqual({ count: 2 });
    older.close();
    newer.close();
  });

  it("undoes a transaction that throws", () => {
    const db = ArcueDatabase.open(openTestDatabase(newFile()), options);
    expect(() =>
      db.transaction((sql) => {
        sql.run("INSERT INTO project (id, name, created_at) VALUES (?, ?, ?)", ["proj_1", "Main", 1]);
        throw new Error("no");
      }),
    ).toThrow("no");
    expect(db.all("SELECT id FROM project")).toEqual([{ id: db.mainProject }]);
    expect(() => db.transaction((sql) => sql.run("DELETE FROM project"))).not.toThrow();
    db.close();
  });

  it("refuses a transaction that waits for anything, and writes nothing of it", async () => {
    const db = ArcueDatabase.open(openTestDatabase(newFile()), options);
    expect(() =>
      db.transaction(async (sql) => {
        sql.run("INSERT INTO project (id, name, created_at) VALUES (?, ?, ?)", ["proj_1", "Other", 1]);
      }),
    ).toThrow(/must not wait/);
    expect(db.all("SELECT name FROM project")).toEqual([{ name: "Main" }]);
    db.close();
  });

  it("keeps one main project when two cores open it", () => {
    const path = newFile();
    const first = ArcueDatabase.open(openTestDatabase(path), options);
    const second = ArcueDatabase.open(openTestDatabase(path), options);
    expect(second.mainProject).toBe(first.mainProject);
    expect(second.all("SELECT id FROM project")).toHaveLength(1);
    first.close();
    second.close();
  });

  it("makes no backup of a new database", () => {
    const path = newFile();
    ArcueDatabase.open(openTestDatabase(path), { ...options, migrations: migrationsAdding("chat") }).close();
    expect(testBackups(path)).toEqual([]);
  });

  it("backs up a database that holds a schema before each migration, keeping the newest backups", () => {
    const path = newFile();
    ArcueDatabase.open(openTestDatabase(path), { ...options, migrations: migrationsAdding() }).close();
    const logged: string[] = [];
    const open = (...added: string[]) =>
      ArcueDatabase.open(openTestDatabase(path), {
        ...options,
        log: (message) => logged.push(message),
        migrations: migrationsAdding(...added),
      });

    const second = open("chat");
    expect(second.readOnly).toBeNull();
    expect(testBackups(path)).toEqual(["arcue-schema-1-backup.db"]);
    expect(logged).toEqual([
      "Arcue's database on schema 1 was backed up to arcue-schema-1-backup.db.",
      "Arcue's database went from schema 1 to 2.",
    ]);
    second.close();
    const backup = ArcueDatabase.open(openTestDatabase(path.replace("arcue.db", "arcue-schema-1-backup.db")), {
      ...options,
      migrations: migrationsAdding(),
    });
    expect(tables(backup)).toEqual(["asset", "project"]);
    backup.close();

    open("chat").close();
    expect(testBackups(path)).toEqual(["arcue-schema-1-backup.db"]);
    open("chat", "chat_block").close();
    open("chat", "chat_block", "chat_model").close();
    expect(BACKUPS_KEPT).toBe(2);
    expect(testBackups(path)).toEqual(["arcue-schema-2-backup.db", "arcue-schema-3-backup.db"]);
  });

  it("backs up a file without a schema version that holds tables", () => {
    const path = newFile();
    const raw = openTestDatabase(path);
    raw.exec("CREATE TABLE notes (text TEXT)");
    raw.close();
    const db = ArcueDatabase.open(openTestDatabase(path), { ...options, migrations: migrationsAdding() });
    expect(testBackups(path)).toEqual(["arcue-schema-0-backup.db"]);
    expect(tables(db)).toEqual(["asset", "notes", "project"]);
    db.close();
  });

  it("leaves the schema before a migration that throws, and opens read only", () => {
    const path = newFile();
    ArcueDatabase.open(openTestDatabase(path), { ...options, migrations: migrationsAdding() }).close();
    const warned: string[] = [];
    const migrations: Migration[] = [
      ...migrationsAdding("chat"),
      (db) => {
        db.exec("CREATE TABLE chat_block (id TEXT)");
        throw new Error("The disk is full.");
      },
    ];
    const db = ArcueDatabase.open(openTestDatabase(path), {
      ...options,
      warn: (message) => warned.push(message),
      migrations,
    });
    expect(db.get("PRAGMA user_version")).toEqual({ user_version: 2 });
    expect(tables(db)).toEqual(["asset", "chat", "project"]);
    expect(db.readOnly).toBe("Arcue couldn't update its data for this version. Restart Arcue to try again.");
    expect(() => db.transaction(() => undefined)).toThrow(/couldn't update its data/);
    expect(db.mainProject).not.toBeNull();
    expect(warned).toEqual([
      "Migration 3 of Arcue's database failed, so it stays on schema 2 and opens read only: The disk is full.",
    ]);
    db.close();

    const again = ArcueDatabase.open(openTestDatabase(path), { ...options, migrations: migrationsAdding("chat", "x") });
    expect(again.readOnly).toBeNull();
    expect(tables(again)).toEqual(["asset", "chat", "project", "x"]);
    again.close();
  });

  it("changes no schema it could not back up, and opens read only", () => {
    const path = newFile();
    ArcueDatabase.open(openTestDatabase(path), { ...options, migrations: migrationsAdding() }).close();
    const raw = openTestDatabase(path);
    const failing: Database = {
      ...raw,
      backUp: () => {
        throw new Error("No space left on the disk.");
      },
    };
    const warned: string[] = [];
    const db = ArcueDatabase.open(failing, {
      ...options,
      warn: (message) => warned.push(message),
      migrations: migrationsAdding("chat"),
    });
    expect(db.readOnly).toMatch(/couldn't back up its data/);
    expect(db.get("PRAGMA user_version")).toEqual({ user_version: 1 });
    expect(warned).toEqual([
      "Arcue's database could not be backed up before its schema changed, so it opens read only: No space left on the disk.",
    ]);
    db.close();
  });
});

describe("starting the database", () => {
  const files: { remove(): void }[] = [];
  const newFile = () => {
    const file = testDatabaseFile();
    files.push(file);
    return file.path;
  };
  afterEach(() => {
    for (const file of files.splice(0)) file.remove();
  });

  /** A platform whose database is the file, which counts its connections' backups. */
  function platformOn(path: string, lockTimeoutMs?: number) {
    const counts = { opened: 0, backups: 0 };
    const clock = new ManualClock(Date.UTC(2026, 11, 15));
    const platform = new MemoryPlatform({
      clock,
      ...(lockTimeoutMs === undefined ? {} : { lockTimeoutMs }),
      openDatabase: () => {
        counts.opened++;
        const db = openTestDatabase(path);
        const backUp = db.backUp;
        return {
          ...db,
          backUp: (schema: number, keep: number) => {
            counts.backups++;
            if (!backUp) throw new Error("The test database keeps no backups.");
            return backUp(schema, keep);
          },
        };
      },
    });
    return { platform, clock, counts };
  }

  it("backs up and migrates once when two cores start together", async () => {
    const path = newFile();
    ArcueDatabase.open(openTestDatabase(path), { ...options, migrations: migrationsAdding() }).close();
    const { platform, counts } = platformOn(path);
    let migrated = 0;
    const migrations: Migration[] = [
      ...migrationsAdding(),
      (db) => {
        migrated++;
        db.exec("CREATE TABLE chat (id TEXT)");
      },
    ];
    const started = await Promise.all([
      startDatabase(platform, { log: () => undefined, migrations }),
      startDatabase(platform, { log: () => undefined, migrations }),
    ]);
    expect(counts).toEqual({ opened: 2, backups: 1 });
    expect(migrated).toBe(1);
    expect(testBackups(path)).toEqual(["arcue-schema-1-backup.db"]);
    expect(started.map((db) => db?.readOnly)).toEqual([null, null]);
    for (const db of started) db?.close();
  });

  it("reads the schema once it holds the lock, so a core that waited on another core's migration does no backup", async () => {
    const path = newFile();
    ArcueDatabase.open(openTestDatabase(path), { ...options, migrations: migrationsAdding() }).close();
    const { platform, counts } = platformOn(path);
    const migrations = migrationsAdding("chat");
    const unlock = await platform.lock(platform.appDataDir, DATABASE_LOCK);
    const waiting = startDatabase(platform, { log: () => undefined, migrations });
    await Promise.resolve();
    expect(counts.opened).toBe(0);
    ArcueDatabase.open(openTestDatabase(path), { ...options, migrations }).close();
    expect(testBackups(path)).toEqual(["arcue-schema-1-backup.db"]);
    await unlock();
    const db = await waiting;
    expect(counts).toEqual({ opened: 1, backups: 0 });
    expect(db?.readOnly).toBeNull();
    expect(db?.get("PRAGMA user_version")).toEqual({ user_version: 2 });
    db?.close();
  });

  it("changes no schema without the lock, and opens a database on this build's schema as usual", async () => {
    const path = newFile();
    ArcueDatabase.open(openTestDatabase(path), options).close();
    const { platform, clock, counts } = platformOn(path, 1000);
    const warned: string[] = [];
    const unlock = await platform.lock(platform.appDataDir, DATABASE_LOCK);
    const older = startDatabase(platform, {
      log: () => undefined,
      warn: (message) => warned.push(message),
      migrations: [...MIGRATIONS, (next) => next.exec("CREATE TABLE later (id TEXT) STRICT")],
    });
    await Promise.resolve();
    clock.advance(1000);
    const db = await older;
    expect(db?.readOnly).toBe("Another Arcue was updating its data as this one started. Restart Arcue to use it.");
    expect(db?.get("PRAGMA user_version")).toEqual({ user_version: MIGRATIONS.length });
    expect(counts.backups).toBe(0);
    expect(warned[0]).toMatch(/^Arcue's database opens without its lock: /);
    db?.close();

    const current = startDatabase(platform, { log: () => undefined });
    await Promise.resolve();
    clock.advance(1000);
    const same = await current;
    expect(same?.readOnly).toBeNull();
    same?.close();
    await unlock();
  });

  it("keeps no database when the file can't be opened, and the core still opens models", async () => {
    const warned: string[] = [];
    const platform = new MemoryPlatform({
      openDatabase: () => {
        throw new Error("unable to open database file");
      },
    });
    await expect(
      startDatabase(platform, { log: () => undefined, warn: (message) => warned.push(message) }),
    ).resolves.toBeNull();
    expect(warned).toEqual([
      "Arcue's database could not be opened, so this core keeps none: unable to open database file",
    ]);
    await expect(platform.lock(platform.appDataDir, DATABASE_LOCK).then((unlock) => unlock())).resolves.toBe(undefined);

    const test = await startTestCore(heroFiles(), {
      database: () => {
        throw new Error("unable to open database file");
      },
    });
    const assetId = await openAsset(test, HERO);
    await expect(test.core.client.query("review.get", { assetId })).resolves.toMatchObject({ comments: [] });
    expect(test.errors).toEqual([new Error(warned[0])]);
  });

  it("gives no database on a platform that keeps none", async () => {
    await expect(startDatabase(new MemoryPlatform(), { log: () => undefined })).resolves.toBeNull();
  });

  it("is shared by a test's two cores", async () => {
    const test = await startTestCore({}, { database: true });
    const second = await startSecondCore(test);
    await test.core.shutdown();
    await second.core.shutdown();
    expect(test.errors).toEqual([]);
    expect(second.errors).toEqual([]);
  });
});
