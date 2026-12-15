import { afterEach, describe, expect, it } from "vitest";
import { ArcueDatabase, MIGRATIONS } from "./database";
import { openTestDatabase, testDatabaseFile } from "./test-database";
import { startSecondCore, startTestCore } from "./test-support";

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
    const db = ArcueDatabase.open(openTestDatabase(newFile()), () => undefined);
    expect(db.readOnly).toBeNull();
    expect(db.get("PRAGMA user_version")).toEqual({ user_version: MIGRATIONS.length });
    db.close();
  });

  it("opens a database a newer build changed read only", () => {
    const path = newFile();
    const raw = openTestDatabase(path);
    raw.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`);
    raw.close();
    const logged: string[] = [];
    const db = ArcueDatabase.open(openTestDatabase(path), (message) => logged.push(message));
    expect(db.readOnly).toMatch(/newer version of Arcue/);
    expect(() => db.transaction(() => undefined)).toThrow(/newer version of Arcue/);
    expect(logged).toHaveLength(1);
    db.close();
  });

  it("undoes a transaction that throws", () => {
    const db = ArcueDatabase.open(openTestDatabase(newFile()), () => undefined);
    expect(() =>
      db.transaction((sql) => {
        sql.run("INSERT INTO project (id, name, created_at) VALUES (?, ?, ?)", ["proj_1", "Main", 1]);
        throw new Error("no");
      }),
    ).toThrow("no");
    expect(db.all("SELECT id FROM project")).toEqual([]);
    db.close();
  });

  it("is shared by a test's two cores", async () => {
    const test = await startTestCore({}, { database: true });
    const second = await startSecondCore(test);
    await test.core.shutdown();
    await second.core.shutdown();
  });
});
