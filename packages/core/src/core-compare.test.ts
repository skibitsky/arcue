import { describe, expect, it } from "vitest";
import { HELD_VERSIONS, shareTextures } from "./open-asset";
import type { FakeAssetSpec, TestCore } from "./test-support";
import { fakeAsset, fakeScene, HERO, heroFiles, heroSpec, openAsset, startTestCore } from "./test-support";

async function exportVersion(test: TestCore, assetId: string, spec: FakeAssetSpec): Promise<string> {
  await test.platform.writeFile(HERO, fakeAsset(spec));
  return (await test.core.client.execute("asset.reload", { assetId })).version;
}

async function earlierVersions(test: TestCore): Promise<string[] | undefined> {
  const { assets } = await test.core.client.query("asset.list", {});
  return assets[0]?.earlierVersions;
}

const raised = (z: number): FakeAssetSpec => ({ ...heroSpec, meshes: [{ name: "Body", grid: 3, offset: [0, 0, z] }] });

describe("earlier versions", () => {
  it("holds the versions an asset showed before, latest first, and their scenes", async () => {
    const test = await startTestCore(heroFiles());
    const assetId = await openAsset(test);
    const { version: first } = await test.core.client.query("scene.get", { assetId });
    expect(await earlierVersions(test)).toBeUndefined();

    const second = await exportVersion(test, assetId, raised(0.1));
    const third = await exportVersion(test, assetId, raised(0.2));
    expect(await earlierVersions(test)).toEqual([second, first]);

    const earlier = await test.core.client.query("scene.get", { assetId, version: first });
    expect(earlier.version).toBe(first);
    expect(earlier.scene.meshes[0]?.restPositions[2]).toBe(0);
    await expect(test.core.client.query("scene.get", { assetId })).resolves.toMatchObject({ version: third });
  });

  it(`holds the last ${HELD_VERSIONS} and reads an older one back from its copies`, async () => {
    const test = await startTestCore(heroFiles());
    const assetId = await openAsset(test);
    const { version: first, scene: original } = await test.core.client.query("scene.get", { assetId });
    const versions = [first];
    for (let step = 1; step <= HELD_VERSIONS + 1; step++)
      versions.push(await exportVersion(test, assetId, raised(step / 10)));
    expect(await earlierVersions(test)).toEqual(versions.slice(1, -1).reverse());
    const read = await test.core.client.query("scene.get", { assetId, version: first });
    expect(read.version).toBe(first);
    expect(read.scene.meshes[0]?.positions).toEqual(original.meshes[0]?.positions);
    expect(await earlierVersions(test)).toContain(first);
  });

  it("takes a version back off the list when its file comes back", async () => {
    const test = await startTestCore(heroFiles());
    const assetId = await openAsset(test);
    const { version: first } = await test.core.client.query("scene.get", { assetId });
    const second = await exportVersion(test, assetId, raised(0.1));
    await expect(exportVersion(test, assetId, heroSpec)).resolves.toBe(first);
    expect(await earlierVersions(test)).toEqual([second]);

    const versions = [first, second];
    for (let step = 2; step <= HELD_VERSIONS; step++)
      versions.push(await exportVersion(test, assetId, raised(step / 10)));
    await expect(exportVersion(test, assetId, raised(0.1))).resolves.toBe(second);
    expect(await earlierVersions(test)).toEqual([...versions.filter((version) => version !== second)].reverse());
  });

  it("tells when the file was written for each version as it last loaded, also for a version that came back", async () => {
    const test = await startTestCore(heroFiles());
    const assetId = await openAsset(test);
    const { version: first } = await test.core.client.query("scene.get", { assetId });
    test.clock.advance(60_000);
    const second = await exportVersion(test, assetId, raised(0.1));
    test.clock.advance(60_000);
    await exportVersion(test, assetId, heroSpec);
    const { assets } = await test.core.client.query("asset.list", {});
    const times = assets[0]?.exportedAt ?? {};
    expect(Object.keys(times).sort()).toEqual([first, second].sort());
    expect(Date.parse(times[first] ?? "")).toBeGreaterThan(Date.parse(times[second] ?? ""));
  });

  it("tells what moved between an earlier version and the one on screen", async () => {
    const test = await startTestCore(heroFiles());
    const assetId = await openAsset(test);
    const { version: first } = await test.core.client.query("scene.get", { assetId });
    const second = await exportVersion(test, assetId, {
      ...heroSpec,
      meshes: [
        { name: "Body", grid: 3, offset: [0, 0, 0.25] },
        { name: "Cape", grid: 2 },
      ],
    });

    const diff = await test.core.client.query("scene.diff", { assetId, from: first });
    expect(diff).toEqual({
      from: first,
      to: second,
      threshold: expect.any(Number),
      meshes: [
        { mesh: "Hero/Body", change: "moved", vertices: 9, moved: 9, maxDistance: 0.25 },
        { mesh: "Hero/Cape", change: "added", vertices: 4, moved: 4, maxDistance: 0 },
      ],
    });
    const drawn = await test.core.client.query("scene.diff", { assetId, from: first, to: second, distances: true });
    expect(drawn.meshes[0]?.newer).toEqual(new Float32Array(9).fill(0.25));
    expect(drawn.meshes[1]).toMatchObject({ older: null, newer: null });
    await expect(test.core.client.query("scene.diff", { assetId, from: second, to: first })).resolves.toMatchObject({
      meshes: [
        { mesh: "Hero/Body", change: "moved" },
        { mesh: "Hero/Cape", change: "removed" },
      ],
    });
    await expect(test.core.client.query("scene.diff", { assetId, from: "0000000000000000" })).rejects.toMatchObject({
      code: "not-found",
    });
  });

  it("forgets the earlier versions when the asset closes", async () => {
    const test = await startTestCore(heroFiles());
    const assetId = await openAsset(test);
    await exportVersion(test, assetId, raised(0.1));
    await test.core.client.execute("asset.close", { assetId });
    const reopened = await openAsset(test);
    expect(await earlierVersions(test)).toBeUndefined();
    await expect(test.core.client.query("scene.get", { assetId: reopened })).resolves.toBeDefined();
  });

  it("keeps one copy of an image that did not change between versions", () => {
    const image = (bytes: number[]) => ({
      name: "skin.png",
      mimeType: "image/png",
      bytes: Uint8Array.from(bytes),
      storedPath: "skin.png",
      foundPath: "skin.png",
    });
    const older = { ...fakeScene(heroSpec), textures: [image([1, 2, 3])] };
    const newer = { ...fakeScene(heroSpec), textures: [image([1, 2, 3]), image([4, 5])] };
    shareTextures(newer, [older]);
    expect(newer.textures[0]?.bytes).toBe(older.textures[0]?.bytes);
    expect(newer.textures[1]?.bytes).toEqual(Uint8Array.of(4, 5));
  });
});
