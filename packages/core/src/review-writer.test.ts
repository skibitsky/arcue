import { describe, expect, it } from "vitest";
import { locateReview, reviewFilePath } from "./review-store";
import { lockReviews } from "./review-writer";
import { HERO, HERO_REVIEW, RecordingPlatform, unlockedWrites } from "./test-support";

describe("lockReviews", () => {
  it("refuses a location that would put a review under a different lock", async () => {
    const platform = new RecordingPlatform({ files: { "/work/game/.git/HEAD": "ref" } });
    const location = await locateReview(platform, HERO);
    await expect(
      lockReviews(platform.forCore("core-1"), { ...location, workspaceRoot: "/other" }, async () => undefined),
    ).rejects.toMatchObject({ code: "internal" });
    expect(platform.log).toEqual([]);
  });

  it("keeps the lock until even an unawaited write that already started has finished", async () => {
    const platform = new RecordingPlatform({ files: { "/work/game/.git/HEAD": "ref" } });
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    platform.beforeWrite = async () => {
      writing.resolve();
      await release.promise;
    };
    const path = `${HERO_REVIEW}/composition.json`;
    const run = lockReviews(platform.forCore("core-1"), await locateReview(platform, HERO), async (writer) => {
      void writer.files.write(path, "{}");
    });
    await writing.promise;
    expect(platform.heldLocks()).toEqual([platform.lockKey("/work/game", "reviews")]);
    release.resolve();
    await run;
    await expect(platform.readText(path)).resolves.toBe("{}");
    expect(unlockedWrites(platform)).toEqual([]);
    expect(platform.heldLocks()).toEqual([]);
  });

  it("confines auxiliary files to the review without allowing writes to its own record", async () => {
    const platform = new RecordingPlatform({
      files: { "/work/game/.git/HEAD": "ref", [`${HERO_REVIEW}/review.json`]: "saved" },
      symlinks: { [`${HERO_REVIEW}/rounds`]: "/elsewhere" },
    });
    const location = await locateReview(platform, HERO);
    await lockReviews(platform.forCore("core-1"), location, async (writer) => {
      for (const path of [
        location.folder,
        reviewFilePath(location),
        `${HERO_REVIEW}/screenshots/../Review.json`,
        `${HERO_REVIEW}/../Other.fbx/composition.json`,
        `${HERO_REVIEW}/rounds/round-1/round.json`,
      ]) {
        await expect(writer.files.write(path, "wrong")).rejects.toMatchObject({ code: "conflict" });
        await expect(writer.files.remove(path)).rejects.toMatchObject({ code: "conflict" });
      }
    });
    expect(platform.log.map((entry) => entry.op)).toEqual(["lock", "unlock"]);
    await expect(platform.readText(reviewFilePath(location))).resolves.toBe("saved");
  });
});
