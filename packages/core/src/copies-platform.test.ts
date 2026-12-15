import { describe, expect, it } from "vitest";
import { withCopies } from "./copies-platform";
import { MemoryPlatform } from "./memory-platform";

const OBJECT = "/work/game/.arcue/objects/body";

describe("the platform an earlier version saw", () => {
  it("shows the folders a copy was in where they are gone, and the copy in them", async () => {
    const platform = new MemoryPlatform({ files: { "/work/game/Art/Hero.fbx": "hero", [OBJECT]: "body" } });
    const earlier = withCopies(platform, new Map([["/work/game/Art/Textures/Body.png", OBJECT]]));
    expect(await earlier.stat("/work/game/Art/Textures")).toMatchObject({ kind: "directory" });
    expect(await earlier.exists("/work/game/Art/Textures")).toBe(true);
    expect(await earlier.list("/work/game/Art")).toEqual([
      { name: "Hero.fbx", kind: "file" },
      { name: "Textures", kind: "directory" },
    ]);
    expect(await earlier.list("/work/game/Art/Textures")).toEqual([{ name: "Body.png", kind: "file" }]);
    expect(await earlier.readText("/work/game/Art/Textures/Body.png")).toBe("body");
    expect(await earlier.stat("/work/game/Art/Other")).toBeNull();
  });

  it("hides the files the version did not have, but not their folders", async () => {
    const platform = new MemoryPlatform({ files: { "/work/game/Art/Textures/Spare.png": "spare", [OBJECT]: "body" } });
    const earlier = withCopies(platform, new Map([["/work/game/Art/Textures/Body.png", OBJECT]]), (path) =>
      path.endsWith(".png"),
    );
    expect(await earlier.stat("/work/game/Art/Textures/Spare.png")).toBeNull();
    expect(await earlier.list("/work/game/Art/Textures")).toEqual([{ name: "Body.png", kind: "file" }]);
    await expect(earlier.readFile("/work/game/Art/Textures/Spare.png")).rejects.toMatchObject({ code: "not-found" });
  });
});
