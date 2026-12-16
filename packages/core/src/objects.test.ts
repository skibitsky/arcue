import { CHANGES_FORMAT, type Change } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import { changesFolder, writeChange } from "./change-log";
import { ManualClock } from "./manual-clock";
import { MemoryPlatform } from "./memory-platform";
import {
  changeLogsUnder,
  collectObjects as collectLocked,
  type KeepLimits,
  keptObjects,
  OBJECT_GRACE_MS,
  sha256Of,
} from "./objects";
import type { DirectoryEntry } from "./platform";
import { type ReviewLocation, reviewLocationIn } from "./review-store";
import { lockReviews } from "./review-writer";

const ROOT = "/work/game";
const sha = (letter: string) => letter.repeat(64);

function change(number: number, files: string[]): Change {
  return {
    id: `change_${String(number).padStart(26, "0")}`,
    at: new Date(Date.UTC(2026, 11, 15, 12, number)).toISOString(),
    from: number === 0 ? null : `v${number - 1}`,
    to: `v${number}`,
    files: files.map((letter, index) => ({
      file: index === 0 ? "Hero.fbx" : `T${letter}.png`,
      sha256: sha(letter),
      size: 1,
    })),
    cause: number === 0 ? { kind: "opened" } : { kind: "outside" },
  };
}

function at(name: string): ReviewLocation {
  const location = reviewLocationIn("/app-data", ROOT, `${ROOT}/${name}`);
  if (!location) throw new Error(`${name} is outside the repository.`);
  return location;
}

async function log(platform: MemoryPlatform, location: ReviewLocation, versions: string[][]): Promise<void> {
  await lockReviews(platform, location, async (writer) => {
    for (const [number, files] of versions.entries())
      await writeChange(platform, writer, change(number, files), "append");
  });
}

function collectObjects(platform: MemoryPlatform, location: ReviewLocation, limits: KeepLimits) {
  return lockReviews(platform, location, (writer) => collectLocked(platform, writer, limits));
}

/** Fails to list one folder, once, as a busy or locked folder does. */
class FlakyList extends MemoryPlatform {
  failing: string | null = null;

  override async list(path: string): Promise<DirectoryEntry[]> {
    if (path === this.failing) {
      this.failing = null;
      throw new Error("EBUSY: resource busy or locked, scandir");
    }
    return super.list(path);
  }
}

async function names(platform: MemoryPlatform, folder: string): Promise<string[]> {
  return (await platform.list(folder)).map((entry) => entry.name).sort();
}

describe("copies of earlier versions", () => {
  it("names a copy by the SHA-256 of its bytes", async () => {
    expect(await sha256Of(new TextEncoder().encode("abc") as Uint8Array<ArrayBuffer>)).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("keeps the newest versions within the limits, and the original whatever they say", async () => {
    const platform = new MemoryPlatform();
    const location = at("Hero.fbx");
    const folder = changesFolder(location);
    await log(platform, location, [
      ["a", "1"],
      ["b", "1"],
      ["c", "1"],
      ["d", "2"],
      ["e", "2"],
    ]);
    const sizes: Record<string, number> = { [sha("a")]: 5, [sha("b")]: 5, [sha("c")]: 5, [sha("d")]: 5, [sha("e")]: 5 };
    const size = (value: string) => sizes[value] ?? 1;
    const many = { versions: 100, bytes: 1000 };
    expect([...(await keptObjects(platform, folder, many, size))].sort()).toEqual(
      ["a", "b", "c", "d", "e", "1", "2"].map(sha).sort(),
    );
    expect([...(await keptObjects(platform, folder, { versions: 2, bytes: 1000 }, size))].sort()).toEqual(
      ["a", "d", "e", "1", "2"].map(sha).sort(),
    );
    expect([...(await keptObjects(platform, folder, { versions: 100, bytes: 11 }, size))].sort()).toEqual(
      ["a", "d", "e", "1", "2"].map(sha).sort(),
    );
    expect([...(await keptObjects(platform, folder, { versions: 1, bytes: 1 }, size))].sort()).toEqual(
      ["a", "e", "1", "2"].map(sha).sort(),
    );
  });

  it("counts a version that comes back once", async () => {
    const platform = new MemoryPlatform();
    const location = at("Hero.fbx");
    const folder = changesFolder(location);
    await log(platform, location, [["a"], ["b"], ["c"]]);
    await lockReviews(platform, location, (writer) =>
      writeChange(platform, writer, { ...change(3, ["b"]), to: "v1" }, "append"),
    );
    expect([...(await keptObjects(platform, folder, { versions: 2, bytes: 1000 }, () => 1))].sort()).toEqual(
      ["a", "b", "c"].map(sha).sort(),
    );
  });

  it("counts the bytes of a version's files that are copies of each other once", async () => {
    const platform = new MemoryPlatform();
    const location = at("Hero.fbx");
    const folder = changesFolder(location);
    await log(platform, location, [["a"], ["b"], ["c"]]);
    await lockReviews(platform, location, (writer) =>
      writeChange(
        platform,
        writer,
        {
          ...change(3, ["d"]),
          files: [
            { file: "Hero.fbx", sha256: sha("d"), size: 1 },
            { file: "Left.png", sha256: sha("e"), size: 6 },
            { file: "Right.png", sha256: sha("e"), size: 6 },
          ],
        },
        "append",
      ),
    );
    const size = (value: string) => (value === sha("e") ? 6 : 1);
    expect([...(await keptObjects(platform, folder, { versions: 100, bytes: 9 }, size))].sort()).toEqual(
      ["a", "b", "c", "d", "e"].map(sha).sort(),
    );
  });

  it("finds the logs of every review folder under a root, also in a folder named like a review's own", async () => {
    const platform = new MemoryPlatform();
    const reviews = `${ROOT}/.arcue/reviews`;
    await log(platform, at("Hero.fbx"), [["a"]]);
    await platform.writeFile(`${reviews}/Hero.fbx/review.json`, "{}");
    await log(platform, at("chat/Bug.fbx"), [["b"]]);
    await platform.writeFile(`${reviews}/chat/Bug.fbx/review.json`, "{}");
    await platform.writeFile(`${reviews}/Hero.fbx/chat/000000.jsonl`, "{}");
    expect((await changeLogsUnder(platform, reviews)).sort()).toEqual(
      [`${reviews}/Hero.fbx/changes`, `${reviews}/chat/Bug.fbx/changes`].sort(),
    );
  });

  it("removes the copies no log keeps once they are an hour old", async () => {
    const clock = new ManualClock(Date.UTC(2026, 11, 15));
    const platform = new MemoryPlatform({ clock });
    const location = at("Hero.fbx");
    await log(platform, location, [["a"], ["b"], ["c"]]);
    await platform.writeFile(`${location.folder}/review.json`, "{}");
    for (const letter of ["a", "b", "c", "f"])
      await platform.writeFile(`${ROOT}/.arcue/objects/${sha(letter)}`, letter);
    await platform.writeFile(`${ROOT}/.arcue/objects/notes.txt`, "kept");
    const limits = { versions: 1, bytes: 1000 };
    expect(await collectObjects(platform, location, limits)).toBe(0);
    clock.advance(OBJECT_GRACE_MS);
    expect(await collectObjects(platform, location, limits)).toBe(2);
    expect((await platform.list(`${ROOT}/.arcue/objects`)).map((entry) => entry.name).sort()).toEqual(
      [sha("a"), sha("c"), "notes.txt"].sort(),
    );
  });

  it("keeps every copy a line it can't read mentions, and clears what a stopped write left behind", async () => {
    const clock = new ManualClock(Date.UTC(2026, 11, 15));
    const platform = new MemoryPlatform({ clock });
    const location = at("Hero.fbx");
    const changes = `${location.folder}/changes`;
    await log(platform, location, [["a"], ["b"], ["c"]]);
    const newer = { id: "change_x", kind: "merge", parts: [{ sha256: sha("d") }, { sha256: sha("e") }] };
    const lines = (await platform.readText(`${changes}/000000.jsonl`)).trimEnd();
    await platform.writeFile(`${changes}/000000.jsonl`, `${lines}\n${JSON.stringify(newer)}\n`);
    await platform.writeFile(`${location.folder}/review.json`, "{}");
    for (const letter of ["a", "b", "c", "d", "e"])
      await platform.writeFile(`${ROOT}/.arcue/objects/${sha(letter)}`, letter);
    await platform.writeFile(`${ROOT}/.arcue/objects/.${sha("f")}.0f3a.tmp`, "half");
    clock.advance(OBJECT_GRACE_MS);
    expect(await collectObjects(platform, location, { versions: 1, bytes: 1000 })).toBe(2);
    expect((await platform.list(`${ROOT}/.arcue/objects`)).map((entry) => entry.name).sort()).toEqual(
      [sha("a"), sha("c"), sha("d"), sha("e")].sort(),
    );
  });

  it("removes nothing when a folder under the reviews root can't be listed", async () => {
    const clock = new ManualClock(Date.UTC(2026, 11, 15));
    const platform = new FlakyList({ clock });
    const hero = at("Hero.fbx");
    const bug = at("Bug/Bug.fbx");
    for (const [location, letter] of [
      [hero, "a"],
      [bug, "b"],
    ] as const) {
      await log(platform, location, [[letter]]);
      await platform.writeFile(`${location.folder}/review.json`, "{}");
      await platform.writeFile(`${ROOT}/.arcue/objects/${sha(letter)}`, letter);
    }
    clock.advance(OBJECT_GRACE_MS);
    platform.failing = `${ROOT}/.arcue/reviews/Bug`;
    await expect(collectObjects(platform, hero, { versions: 50, bytes: 1e12 })).rejects.toThrow("EBUSY");
    platform.failing = `${ROOT}/.arcue/reviews`;
    await expect(collectObjects(platform, hero, { versions: 50, bytes: 1e12 })).rejects.toThrow("EBUSY");
    expect(await names(platform, `${ROOT}/.arcue/objects`)).toEqual([sha("a"), sha("b")].sort());
  });

  it("keeps every copy a newer Arcue's line mentions, also in fields this build does not know", async () => {
    const clock = new ManualClock(Date.UTC(2026, 11, 15));
    const platform = new MemoryPlatform({ clock });
    const location = at("Hero.fbx");
    const changes = `${location.folder}/changes`;
    await log(platform, location, [["a"]]);
    const newer = {
      format: CHANGES_FORMAT + 1,
      ...change(1, ["b"]),
      before: [{ file: "Hero.blend", sha256: sha("c"), size: 1 }],
    };
    const lines = (await platform.readText(`${changes}/000000.jsonl`)).trimEnd();
    await platform.writeFile(`${changes}/000000.jsonl`, `${lines}\n${JSON.stringify(newer)}\n`);
    await platform.writeFile(`${location.folder}/review.json`, "{}");
    for (const letter of ["a", "b", "c"]) await platform.writeFile(`${ROOT}/.arcue/objects/${sha(letter)}`, letter);
    clock.advance(OBJECT_GRACE_MS);
    expect(await collectObjects(platform, location, { versions: 1, bytes: 1000 })).toBe(0);
  });

  it("collects nothing in an objects folder reached through a link", async () => {
    const clock = new ManualClock(Date.UTC(2026, 11, 15));
    const platform = new MemoryPlatform({ clock, symlinks: { [`${ROOT}/.arcue/objects`]: "/disk2/objects" } });
    const location = at("Hero.fbx");
    await log(platform, location, [["a"]]);
    await platform.writeFile(`${location.folder}/review.json`, "{}");
    await platform.writeFile(`/disk2/objects/${sha("f")}`, "f");
    clock.advance(OBJECT_GRACE_MS);
    expect(await collectObjects(platform, location, { versions: 1, bytes: 1000 })).toBe(0);
    expect(await names(platform, "/disk2/objects")).toEqual([sha("f")]);
  });
});
