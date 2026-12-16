import { CHANGES_FORMAT, type Change } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import {
  CHANGES_PER_FILE,
  changesFolder,
  changesNewestFirst,
  changesPage,
  firstChange,
  latestChange,
  logFiles,
  parseChange,
  readLogFile,
  writeChange,
} from "./change-log";
import { MemoryPlatform } from "./memory-platform";
import { lockReviews } from "./review-writer";

const hero = {
  workspaceRoot: "/work/game",
  root: "/work/game/.arcue/reviews",
  folder: "/work/game/.arcue/reviews/Assets/Hero.fbx",
  assetPath: "Assets/Hero.fbx",
};
const FOLDER = changesFolder(hero);
const SHA = "a".repeat(64);

function change(number: number, cause: Change["cause"] = { kind: "outside" }): Change {
  return {
    id: `change_${String(number).padStart(26, "0")}`,
    at: new Date(Date.UTC(2026, 11, 15, 12, 0, number % 60)).toISOString(),
    from: number === 0 ? null : `v${number - 1}`,
    to: `v${number}`,
    files: [{ file: "Hero.fbx", sha256: SHA, size: 10 }],
    cause: number === 0 ? { kind: "opened" } : cause,
  };
}

async function appendAll(platform: MemoryPlatform, count: number): Promise<void> {
  await lockReviews(platform, hero, async (writer) => {
    for (let number = 0; number < count; number++) await writeChange(platform, writer, change(number), "append");
  });
}

describe("the change log", () => {
  it("appends changes into files of a fixed size, and reads the newest back", async () => {
    const platform = new MemoryPlatform();
    expect(await latestChange(platform, FOLDER)).toEqual({ change: null, newest: null });
    await appendAll(platform, CHANGES_PER_FILE + 3);
    expect(await logFiles(platform, FOLDER)).toEqual([0, CHANGES_PER_FILE]);
    expect((await readLogFile(platform, FOLDER, 0)).lines).toHaveLength(CHANGES_PER_FILE);
    expect((await latestChange(platform, FOLDER)).change?.to).toBe(`v${CHANGES_PER_FILE + 2}`);
    expect((await firstChange(platform, FOLDER))?.cause).toEqual({ kind: "opened" });
  });

  it("replaces or drops only the newest change, and undoes either", async () => {
    const platform = new MemoryPlatform();
    await appendAll(platform, 2);
    const moved = { ...change(1), to: "v9" };
    await lockReviews(platform, hero, async (writer) => {
      const undo = await writeChange(platform, writer, moved, "replace");
      expect((await latestChange(platform, FOLDER)).change?.to).toBe("v9");
      await undo();
      expect((await latestChange(platform, FOLDER)).change?.to).toBe("v1");
      await expect(writeChange(platform, writer, change(0), "drop")).rejects.toThrow("is not");
      const undoDrop = await writeChange(platform, writer, change(1), "drop");
      expect((await latestChange(platform, FOLDER)).change?.to).toBe("v0");
      await undoDrop();
      expect((await latestChange(platform, FOLDER)).change?.to).toBe("v1");
    });
  });

  it("does not undo a change after the writer's lock was released and another change appended", async () => {
    const platform = new MemoryPlatform();
    const staleUndo = await lockReviews(platform, hero, (writer) => writeChange(platform, writer, change(0), "append"));
    await lockReviews(platform, hero, (writer) => writeChange(platform, writer, change(1), "append"));
    await expect(staleUndo()).rejects.toMatchObject({ code: "internal" });
    expect((await readLogFile(platform, FOLDER, 0)).lines).toHaveLength(2);
  });

  it("removes a new file when its append is undone, and a file its drop emptied", async () => {
    const platform = new MemoryPlatform();
    await appendAll(platform, CHANGES_PER_FILE);
    await lockReviews(platform, hero, async (writer) => {
      const undo = await writeChange(platform, writer, change(CHANGES_PER_FILE), "append");
      expect(await logFiles(platform, FOLDER)).toEqual([0, CHANGES_PER_FILE]);
      await undo();
      expect(await logFiles(platform, FOLDER)).toEqual([0]);
      await writeChange(platform, writer, change(CHANGES_PER_FILE), "append");
      await writeChange(platform, writer, change(CHANGES_PER_FILE), "drop");
      expect(await logFiles(platform, FOLDER)).toEqual([0]);
    });
  });

  it("pages newest first a file at a time, bringing the file before a nearly empty newest one", async () => {
    const platform = new MemoryPlatform();
    await appendAll(platform, CHANGES_PER_FILE * 3 + 4);
    const first = await changesPage(platform, FOLDER, null);
    expect(first.changes.map((entry) => entry.to)).toEqual(
      Array.from({ length: CHANGES_PER_FILE + 4 }, (_, index) => `v${CHANGES_PER_FILE * 3 + 3 - index}`),
    );
    expect(first.earlier).toBe(CHANGES_PER_FILE * 2);
    expect(first.previous?.to).toBe(`v${CHANGES_PER_FILE * 2 - 1}`);
    const second = await changesPage(platform, FOLDER, first.earlier);
    expect(second.changes).toHaveLength(CHANGES_PER_FILE);
    expect(second.earlier).toBe(CHANGES_PER_FILE);
    const last = await changesPage(platform, FOLDER, CHANGES_PER_FILE);
    expect(last.changes.at(-1)?.cause).toEqual({ kind: "opened" });
    expect(last.earlier).toBeNull();
    expect(last.previous).toBeNull();
  });

  it("keeps lines it cannot read, as a newer Arcue's, and reads past them", async () => {
    const platform = new MemoryPlatform();
    await appendAll(platform, 2);
    const unknown = JSON.stringify({ ...change(2), cause: { kind: "merge", from: ["v0", "v1"] } });
    await platform.writeFile(
      `${FOLDER}/000000.jsonl`,
      `${(await platform.readText(`${FOLDER}/000000.jsonl`)).trimEnd()}\r\n${unknown}\r\n`,
    );
    expect((await latestChange(platform, FOLDER)).change?.to).toBe("v1");
    await lockReviews(platform, hero, (writer) => writeChange(platform, writer, change(3), "append"));
    const lines = (await readLogFile(platform, FOLDER, 0)).lines;
    expect(lines).toHaveLength(4);
    expect(lines[2]).toBe(unknown);
    const all: string[] = [];
    for await (const entry of changesNewestFirst(platform, FOLDER)) all.push(entry.to);
    expect(all).toEqual(["v3", "v1", "v0"]);
  });

  it("never counts other files in the folder", async () => {
    const platform = new MemoryPlatform();
    await appendAll(platform, 1);
    await platform.writeFile(`${FOLDER}/notes.txt`, "hi");
    await platform.writeFile(`${FOLDER}/12.jsonl`, JSON.stringify(change(5)));
    expect(await logFiles(platform, FOLDER)).toEqual([0]);
  });

  it("writes its format on each line, and never rewrites a line in a newer one", async () => {
    const platform = new MemoryPlatform();
    await appendAll(platform, 1);
    const [line] = (await readLogFile(platform, FOLDER, 0)).lines;
    expect(JSON.parse(line ?? "")).toMatchObject({ format: CHANGES_FORMAT, to: "v0" });
    expect(parseChange(JSON.stringify(change(0)))).toEqual(change(0));
    const newer = JSON.stringify({ ...change(1), format: CHANGES_FORMAT + 1, parts: ["Hero.blend"] });
    await platform.writeFile(`${FOLDER}/000000.jsonl`, `${line}\n${newer}\n`);
    expect(parseChange(newer)).toBeNull();
    expect((await latestChange(platform, FOLDER)).change?.to).toBe("v0");
    await lockReviews(platform, hero, async (writer) => {
      await expect(writeChange(platform, writer, { ...change(1), to: "v9" }, "replace")).rejects.toThrow("is not");
      await expect(writeChange(platform, writer, change(1), "drop")).rejects.toThrow("is not");
    });
    expect((await readLogFile(platform, FOLDER, 0)).lines).toEqual([line, newer]);
  });
});
