import { spawnSync } from "node:child_process";
import type { PathLike } from "node:fs";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type { Database, ImportWorker } from "@arcue/core";
import { ArcueCore } from "@arcue/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fromNativePath } from "./native-paths";
import { DATABASE_FILE, openNodeDatabase } from "./node-database";
import { NodePlatform } from "./node-platform";
import type { Fixture } from "./test-children";
import { buildFixture } from "./test-children";
import { outsideSessions } from "./test-cores";

/** Codes the next renames fail with, one each, as Windows refuses a rename while another program holds the file. */
const renames = vi.hoisted(() => ({ refusals: [] as string[] }));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    renameSync: (from: PathLike, to: PathLike) => {
      const code = renames.refusals.shift();
      if (code !== undefined) throw Object.assign(new Error(`${code}: the rename was refused`), { code });
      fs.renameSync(from, to);
    },
  };
});

const noWorker = (): ImportWorker => {
  throw new Error("No import worker in this test.");
};

let fixture: Fixture;
let folder: string;
let file: string;
const open: Database[] = [];

beforeAll(async () => {
  fixture = await buildFixture();
}, 60_000);

afterAll(() => fixture.remove());

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), "arcue-database-")));
  file = join(folder, DATABASE_FILE);
});

afterEach(async () => {
  renames.refusals.splice(0);
  for (const db of open.splice(0)) db.close();
  await fixture.stopAll();
  rmSync(folder, { recursive: true, force: true });
});

function connect(log: (message: string) => void = () => undefined): Database {
  const db = openNodeDatabase(file, log);
  open.push(db);
  return db;
}

function value(db: Database, sql: string): unknown {
  return Object.values(db.get(sql) ?? {})[0];
}

describe("openNodeDatabase", () => {
  it("opens the file in WAL mode, syncing at checkpoints, with a busy timeout and foreign keys, creating its folder", () => {
    file = join(folder, "data", "nested", DATABASE_FILE);
    const db = connect();
    expect(value(db, "PRAGMA journal_mode")).toBe("wal");
    expect(value(db, "PRAGMA synchronous")).toBe(1);
    expect(value(db, "PRAGMA busy_timeout")).toBe(5000);
    expect(value(db, "PRAGMA foreign_keys")).toBe(1);
    db.exec(
      "CREATE TABLE parent (id TEXT PRIMARY KEY) STRICT; CREATE TABLE child (parent TEXT REFERENCES parent (id))",
    );
    expect(() => db.run("INSERT INTO child (parent) VALUES (?)", ["missing"])).toThrow(/FOREIGN KEY/);
    expect(existsSync(file)).toBe(true);
  });

  it("shares the file with a second connection, whose reads never wait for a write", () => {
    const first = connect();
    const second = connect();
    first.exec("CREATE TABLE note (text TEXT)");
    first.exec("BEGIN IMMEDIATE");
    first.run("INSERT INTO note (text) VALUES (?)", ["unsaved"]);
    const started = performance.now();
    expect(second.all("SELECT text FROM note")).toEqual([]);
    expect(performance.now() - started).toBeLessThan(1000);
    first.exec("COMMIT");
    expect(second.all("SELECT text FROM note")).toEqual([{ text: "unsaved" }]);
  });

  it("waits for another process's write to end before it writes", async () => {
    const db = connect();
    const holder = fixture.start({ mode: "database-hold", userData: folder, ms: 600 }, folder);
    await holder.message((message) => message === "held", 10_000);
    const started = performance.now();
    db.exec("BEGIN IMMEDIATE");
    const waited = performance.now() - started;
    db.run("INSERT INTO held (pid) VALUES (?)", [process.pid]);
    db.exec("COMMIT");
    expect(waited).toBeGreaterThan(200);
    expect(db.all("SELECT pid FROM held ORDER BY rowid")).toEqual([{ pid: holder.pid }, { pid: process.pid }]);
    await expect(holder.exited).resolves.toBe(0);
  });

  it("keeps working past the statements it keeps prepared", () => {
    const db = connect();
    db.exec("CREATE TABLE n (value INTEGER)");
    for (let index = 0; index < 300; index++) db.run(`INSERT INTO n (value) VALUES (${index})`);
    expect(db.get("SELECT count(*) AS count FROM n")).toEqual({ count: 300 });
    expect(db.get("SELECT max(value) AS top FROM n WHERE value < ?", [10])).toEqual({ top: 9 });
  });

  it.each([
    ["no database", () => Buffer.from("Arcue's settings, saved where its database goes, as text that is long enough.")],
    ["a damaged header", () => damaged((bytes) => bytes.fill(0x7f, 16, 100))],
    ["a damaged schema", () => damaged((bytes) => bytes.fill(0xff, 100, 4096))],
    ["a cut-off file", () => damaged((bytes) => bytes.subarray(0, 50))],
  ])(
    "moves a file that holds %s aside with its -shm file, and its -wal file checked in, and starts a new one",
    (_kind, bytes) => {
      const content = bytes();
      writeFileSync(file, content);
      writeFileSync(`${file}-wal`, "wal");
      writeFileSync(`${file}-shm`, "shm");
      const logged: string[] = [];
      const db = connect((message) => logged.push(message));
      db.exec("CREATE TABLE fresh (id TEXT)");
      expect(value(db, "PRAGMA journal_mode")).toBe("wal");
      const moved = readdirSync(folder).filter((name) => name.includes("-unreadable-"));
      const [main] = moved.filter((name) => name.endsWith(".db"));
      expect(main).toMatch(/^arcue-unreadable-\d{8}T\d{6}Z\.db$/);
      expect(moved.sort()).toEqual([main, `${main}-shm`]);
      expect(readFileSync(join(folder, main ?? "")).equals(content)).toBe(true);
      expect(logged).toHaveLength(1);
      expect(logged[0]).toMatch(
        new RegExp(`could not be read \\(.+\\), so it was moved to ${main} and a new one started\\.$`),
      );
    },
  );

  it("keeps a migrated file whose schema this SQLite can't parse, as a newer Arcue may write, and throws", () => {
    const db = connect();
    db.exec("CREATE TABLE later (id TEXT) STRICT; PRAGMA user_version = 3");
    db.close();
    open.splice(0);
    const written = readFileSync(file);
    const at = written.indexOf("CREATE TABLE later (id TEXT) STRICT");
    expect(at).toBeGreaterThan(0);
    written.write("CREATE TABLE later (id TEXT) LATERS", at);
    writeFileSync(file, written);
    const before = readFileSync(file);

    expect(() => connect()).toThrow(/has a schema this build can't read, as a newer Arcue may have left it/);
    expect(readdirSync(folder).filter((name) => name.includes("-unreadable-"))).toEqual([]);
    expect(readFileSync(file).equals(before)).toBe(true);

    const unmigrated = new DatabaseSync(file);
    unmigrated.exec("PRAGMA user_version = 0");
    unmigrated.close();
    connect().exec("CREATE TABLE fresh (id TEXT)");
    expect(readdirSync(folder).filter((name) => /-unreadable-.*\.db$/.test(name))).toHaveLength(1);
  });

  it("leaves an unreadable file alone while another connection has it open, which goes on writing into it", () => {
    const running = connect();
    running.exec("CREATE TABLE note (text TEXT)");
    running.run("INSERT INTO note (text) VALUES (?)", ["before"]);
    running.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    damageSchemaPage();

    expect(() => openNodeDatabase(file, () => undefined)).toThrow(
      /could not be read \(.+\), and another Arcue has it open, so it stays as it is\.$/,
    );
    expect(movedAside()).toEqual([]);
    running.run("INSERT INTO note (text) VALUES (?)", ["after"]);
    expect(running.all("SELECT text FROM note")).toEqual([{ text: "before" }, { text: "after" }]);
    running.close();
    open.splice(0);

    const logged: string[] = [];
    connect((message) => logged.push(message)).exec("CREATE TABLE fresh (id TEXT)");
    expect(movedAside().filter((name) => name.endsWith(".db"))).toHaveLength(1);
    expect(logged).toEqual([expect.stringMatching(/so it was moved to arcue-unreadable-/)]);
  });

  it("leaves an unreadable file alone while another process has it open, and moves it aside once that closed", async () => {
    const seed = connect();
    seed.exec("CREATE TABLE note (text TEXT)");
    seed.close();
    open.splice(0);
    const child = fixture.start({ mode: "database-open", userData: folder }, folder);
    await child.message((message) => message === "open", 10_000);
    damageSchemaPage();

    expect(() => openNodeDatabase(file, () => undefined)).toThrow(/another Arcue has it open, so it stays as it is/);
    expect(movedAside()).toEqual([]);
    child.send("close");
    await child.message((message) => message === "closed", 10_000);
    await expect(child.exited).resolves.toBe(0);

    connect().exec("CREATE TABLE fresh (id TEXT)");
    expect(movedAside().filter((name) => name.endsWith(".db"))).toHaveLength(1);
  });

  it("gives a second unreadable file a name of its own", () => {
    for (let round = 0; round < 2; round++) {
      writeFileSync(file, "not a database, round after round, and long enough to fill a header....................");
      connect().close();
      open.splice(0);
    }
    expect(readdirSync(folder).filter((name) => name.includes("-unreadable-"))).toHaveLength(2);
  });

  it("throws, and moves nothing, for a file it can't open at all", () => {
    mkdirSync(file);
    expect(() => connect()).toThrow(/unable to open database file/);
    expect(readdirSync(folder)).toEqual([DATABASE_FILE]);
  });

  it("backs up into a file beside it, keeping the newest backups and clearing unfinished ones", () => {
    const db = connect();
    db.exec("CREATE TABLE note (text TEXT)");
    db.run("INSERT INTO note (text) VALUES (?)", ["kept"]);
    writeFileSync(join(folder, ".arcue-schema-1-backup.db.0000.tmp"), "unfinished");
    expect(db.backUp?.(1, 2)).toBe("arcue-schema-1-backup.db");
    expect(db.backUp?.(2, 2)).toBe("arcue-schema-2-backup.db");
    db.run("INSERT INTO note (text) VALUES (?)", ["later"]);
    expect(db.backUp?.(2, 2)).toBe("arcue-schema-2-backup.db");
    expect(db.backUp?.(3, 2)).toBe("arcue-schema-3-backup.db");
    expect(readdirSync(folder).filter((name) => name.includes("backup"))).toEqual([
      "arcue-schema-2-backup.db",
      "arcue-schema-3-backup.db",
    ]);
    file = join(folder, "arcue-schema-2-backup.db");
    expect(connect().all("SELECT text FROM note")).toEqual([{ text: "kept" }, { text: "later" }]);
  });
  it("keeps a backup it made when an old one can't be removed, which stays and is logged", () => {
    const logged: string[] = [];
    const db = connect((message) => logged.push(message));
    db.exec("CREATE TABLE note (text TEXT)");
    mkdirSync(join(folder, "arcue-schema-0-backup.db", "inside"), { recursive: true });
    expect(db.backUp?.(1, 2)).toBe("arcue-schema-1-backup.db");
    expect(logged).toEqual([]);
    expect(db.backUp?.(2, 2)).toBe("arcue-schema-2-backup.db");
    expect(readdirSync(folder).filter((name) => name.includes("backup"))).toEqual([
      "arcue-schema-0-backup.db",
      "arcue-schema-1-backup.db",
      "arcue-schema-2-backup.db",
    ]);
    expect(logged).toEqual([
      expect.stringMatching(/^Arcue's database could not remove arcue-schema-0-backup\.db, which stays: /),
    ]);
  });

  it("backs up while its rename is refused a moment, and stops when the refusals go on or are of another kind", () => {
    const db = connect();
    db.exec("CREATE TABLE note (text TEXT)");
    renames.refusals.push("EBUSY", "EPERM", "EACCES");
    expect(db.backUp?.(1, 2)).toBe("arcue-schema-1-backup.db");
    expect(renames.refusals).toEqual([]);

    renames.refusals.push("EBUSY", "EBUSY", "EBUSY", "EBUSY", "EBUSY", "EBUSY");
    expect(() => db.backUp?.(2, 2)).toThrow(/EBUSY/);
    expect(renames.refusals).toEqual(["EBUSY"]);
    renames.refusals.splice(0);
    renames.refusals.push("ENOSPC", "EBUSY");
    expect(() => db.backUp?.(2, 2)).toThrow(/ENOSPC/);
    expect(renames.refusals).toEqual(["EBUSY"]);
    expect(readdirSync(folder).filter((name) => name.includes("backup"))).toEqual(["arcue-schema-1-backup.db"]);
  });
});

describe("NodePlatform's database", () => {
  it("is arcue.db in the data folder, only for a host that keeps one", () => {
    const appData = join(folder, "app data");
    const without = new NodePlatform({ appDataDir: appData, startImportWorker: noWorker });
    expect(without.openDatabase).toBeUndefined();
    const platform = new NodePlatform({ appDataDir: appData, startImportWorker: noWorker, database: true });
    const db = platform.openDatabase?.(() => undefined);
    if (db) open.push(db);
    expect(existsSync(join(appData, DATABASE_FILE))).toBe(true);
  });

  it("is brought to the core's schema once when cores in two processes start together", async () => {
    const seed = connect();
    seed.exec("CREATE TABLE notes (text TEXT)");
    seed.run("INSERT INTO notes (text) VALUES (?)", ["kept"]);
    seed.close();
    open.splice(0);
    const children = [0, 1, 2].map(() => fixture.start({ mode: "database-core", userData: folder }, folder));
    await Promise.all(children.map((child) => child.message((message) => message === "ready", 10_000)));
    for (const child of children) child.send("go");
    const reports = await Promise.all(
      children.map((child) => child.message((message) => typeof message === "object" && message !== null, 20_000)),
    );
    expect(reports).toEqual([{ errors: [] }, { errors: [] }, { errors: [] }]);
    expect(readdirSync(folder).filter((name) => name.includes("backup"))).toEqual(["arcue-schema-0-backup.db"]);
    const db = connect();
    expect(value(db, "PRAGMA user_version")).toBeGreaterThan(0);
    expect(db.all("SELECT name FROM sqlite_master WHERE name IN ('project', 'chat') ORDER BY name")).toEqual([
      { name: "chat" },
      { name: "project" },
    ]);
    expect(db.all("SELECT name FROM project")).toEqual([{ name: "Main" }]);
    expect(db.all("SELECT text FROM notes")).toEqual([{ text: "kept" }]);
  });

  it("starts a core in the data folder and leaves the command line's output alone", async () => {
    const platform = new NodePlatform({
      appDataDir: fromNativePath(folder),
      startImportWorker: noWorker,
      database: true,
    });
    const core = await ArcueCore.start({ platform });
    core.dispose();
    expect(existsSync(file)).toBe(true);

    rmSync(file);
    const warns = join(folder, "warns.mjs");
    writeFileSync(
      warns,
      `const load = process.getBuiltinModule;
      process.getBuiltinModule = (id) => {
        if (id === "node:sqlite") {
          process.emitWarning("SQLite is an experimental feature and might change at any time", "ExperimentalWarning");
          process.emitWarning("Sound is an experimental feature and might change at any time", "ExperimentalWarning");
          process.emitWarning("SQLite is an experimental feature, said another program", "Warning");
        }
        return load.call(process, id);
      };`,
    );
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        pathToFileURL(warns).href,
        fixture.script,
        JSON.stringify({ mode: "database-hold", userData: folder, ms: 0 }),
      ],
      { env: outsideSessions(), encoding: "utf8" },
    );
    expect(child.status).toBe(0);
    expect(child.stdout).toBe("");
    const warnings = child.stderr.split("\n").filter((line) => line.startsWith("(node:"));
    expect(warnings.map((line) => line.replace(/^\(node:\d+\) /, ""))).toEqual([
      "ExperimentalWarning: Sound is an experimental feature and might change at any time",
      "Warning: SQLite is an experimental feature, said another program",
    ]);
  });
});

/** Writes over the header of the schema's page, which SQLite then can't read, and leaves the file's header alone. */
function damageSchemaPage(): void {
  const descriptor = openSync(file, "r+");
  try {
    writeSync(descriptor, Buffer.alloc(8, 0xff), 0, 8, 100);
  } finally {
    closeSync(descriptor);
  }
}

function movedAside(): string[] {
  return readdirSync(folder)
    .filter((name) => name.includes("-unreadable-"))
    .sort();
}

/** A small database's bytes, changed by `change`. */
function damaged(change: (bytes: Buffer) => Buffer): Buffer {
  const source = join(folder, "source.db");
  const db = openNodeDatabase(source, () => undefined);
  db.exec("PRAGMA journal_mode = DELETE");
  for (let index = 0; index < 40; index++) db.exec(`CREATE TABLE t${index} (a TEXT, b TEXT)`);
  db.close();
  const bytes = change(readFileSync(source));
  rmSync(source);
  return bytes;
}
