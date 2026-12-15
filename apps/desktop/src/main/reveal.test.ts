import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fromNativePath } from "@arcue/platform-node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { revealModel } from "./reveal";

describe("revealModel", () => {
  let folder: string;
  let shown: string[];
  const show = (native: string) => {
    shown.push(native);
  };

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "arcue-reveal-"));
    shown = [];
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  it("shows a model file at its native path", async () => {
    const model = join(folder, "Hero.fbx");
    await writeFile(model, "fbx");
    await expect(revealModel(fromNativePath(model), show)).resolves.toBe(true);
    expect(shown).toEqual([model]);
  });

  it("shows nothing for a relative path, another kind of file, a folder or a missing file", async () => {
    await writeFile(join(folder, "notes.txt"), "notes");
    await mkdir(join(folder, "Folder.fbx"));
    await writeFile(join(folder, "Hero.fbx"), "fbx");
    await expect(revealModel("Hero.fbx", show)).resolves.toBe(false);
    for (const path of [join(folder, "notes.txt"), join(folder, "Folder.fbx"), join(folder, "Missing.fbx")]) {
      await expect(revealModel(fromNativePath(path), show)).resolves.toBe(false);
    }
    expect(shown).toEqual([]);
  });
});
