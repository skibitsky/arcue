import type { BlenderSetup } from "@arcue/protocol";
import { ArcueError } from "@arcue/protocol";
import { describe, expect, it, vi } from "vitest";
import { BlenderInstallError } from "./blender-setup";
import type { BlenderHost, BlenderInstall, BlenderOffer } from "./platform";
import { startTestCore } from "./test-support";

const FOUND = "/Applications/Blender.app/Contents/MacOS/Blender";
const DOWNLOADED = "/data/blender/blender-5.2.6-macos-arm64/Blender.app/Contents/MacOS/Blender";
const OFFER: BlenderOffer = { version: "5.2.6", bytes: 1000 };

interface Download {
  progress(received: number, total: number): void;
  signal: AbortSignal;
  resolve(install: BlenderInstall): void;
  reject(error: unknown): void;
}

/** A host whose search, downloads and kept bytes the test drives. */
class FakeBlender implements BlenderHost {
  known: BlenderInstall[] | null = [];
  offer: BlenderOffer | null = OFFER;
  noOffer: string | null = null;
  kept = 0;
  downloads: Download[] = [];
  remembered: { path: string; outside: readonly string[]; by: string | undefined }[] = [];
  #searched: Promise<void> = Promise.resolve();

  find(): void {}

  installs(): Promise<readonly BlenderInstall[] | null> {
    return Promise.resolve(this.known);
  }

  /**
   * Holds the search until the returned function ends it with what it found. Meanwhile it knows `remembered`: nothing
   * before its first search, or what it remembered from the last time.
   */
  searching(remembered: BlenderInstall[] | null = null): (found: BlenderInstall[]) => void {
    this.known = remembered;
    let end: () => void = () => undefined;
    this.#searched = new Promise((resolve) => {
      end = resolve;
    });
    return (found) => {
      this.known = found;
      end();
    };
  }

  searched(): Promise<void> {
    return this.#searched;
  }

  async remember(path: string, outside: readonly string[], by?: "agent" | "person"): Promise<BlenderInstall> {
    this.remembered.push({ path, outside, by });
    if (!path.endsWith("Blender")) throw new ArcueError("invalid-input", `Arcue can't tell that ${path} is Blender.`);
    const install: BlenderInstall = { path, version: "4.2.3", source: "located" };
    this.known = [...(this.known ?? []), install];
    return install;
  }

  partial(): Promise<number> {
    return Promise.resolve(this.kept);
  }

  install(options: { progress(received: number, total: number): void; signal: AbortSignal }): Promise<BlenderInstall> {
    return new Promise((resolve, reject) => {
      this.downloads.push({ ...options, resolve, reject });
      options.signal.addEventListener("abort", () =>
        reject(new BlenderInstallError("cancelled", "The download stopped.")),
      );
    });
  }
}

async function setup(host: FakeBlender | null) {
  const test = await startTestCore({}, host ? { agents: { createProviders: () => [], blender: host } } : {});
  const seen: BlenderSetup[] = [];
  test.core.client.subscribe("blender.changed", ({ setup }) => seen.push(setup));
  const current = async () => (await test.core.client.query("blender.setup", {})).setup;
  const last = () => seen.at(-1)?.state;
  return { ...test, seen, current, last };
}

describe("blender.setup", () => {
  it("is null where Arcue doesn't look for Blender", async () => {
    const test = await setup(null);

    await expect(test.current()).resolves.toBeNull();
    await expect(test.core.client.execute("blender.download", {})).rejects.toMatchObject({ code: "unavailable" });
  });

  it("looks until the first search ends, then shows the Blenders it found", async () => {
    const host = new FakeBlender();
    const end = host.searching();
    const test = await setup(host);

    const answer = test.current();
    await vi.waitFor(() => expect(test.last()).toBe("checking"));
    end([{ path: FOUND, version: "5.3.1" }]);

    const found = { path: FOUND, version: "5.3.1", source: "found" };
    await expect(answer).resolves.toEqual({
      state: "found",
      installs: [found],
      download: OFFER,
      received: null,
      problem: null,
    });
    expect(test.seen.map(({ state }) => state)).toEqual(["checking", "found"]);
  });

  it("waits for the search when what it remembered names no Blender, as when one was installed since", async () => {
    const host = new FakeBlender();
    const end = host.searching([]);
    const test = await setup(host);

    const answer = test.current();
    await vi.waitFor(() => expect(test.last()).toBe("checking"));
    end([{ path: FOUND, version: "5.3.1" }]);

    await expect(answer).resolves.toMatchObject({ state: "found" });
    expect(test.seen.map(({ state }) => state)).toEqual(["checking", "found"]);
  });

  it("downloads only when asked, with its progress, and shows the download once it is there", async () => {
    const host = new FakeBlender();
    host.kept = 200;
    const test = await setup(host);
    await expect(test.current()).resolves.toMatchObject({ state: "missing", download: OFFER, received: null });
    expect(host.downloads).toEqual([]);

    await test.core.client.execute("blender.download", {});
    await test.core.client.execute("blender.download", {});
    await vi.waitFor(() => expect(host.downloads).toHaveLength(1));
    await vi.waitFor(() => expect(test.seen.at(-1)).toMatchObject({ state: "downloading", received: 200 }));
    const download = host.downloads[0];
    download?.progress(600, 1000);
    await expect(test.current()).resolves.toMatchObject({ state: "downloading", received: 600 });
    download?.progress(1000, 1000);
    expect(test.last()).toBe("unpacking");
    host.known = [{ path: DOWNLOADED, version: "5.2.6", source: "downloaded" }];
    download?.resolve({ path: DOWNLOADED, version: "5.2.6", source: "downloaded" });

    await vi.waitFor(() => expect(test.last()).toBe("found"));
    expect(test.seen.at(-1)?.installs).toEqual([{ path: DOWNLOADED, version: "5.2.6", source: "downloaded" }]);
  });

  it("says when a download stopped, picks up from what arrived, and goes back to missing when cancelled", async () => {
    const host = new FakeBlender();
    const test = await setup(host);
    await test.current();

    await test.core.client.execute("blender.download", {});
    await vi.waitFor(() => expect(host.downloads).toHaveLength(1));
    host.downloads[0]?.progress(400, 1000);
    host.kept = 400;
    host.downloads[0]?.reject(new BlenderInstallError("network", "The Blender download stopped: terminated"));
    await vi.waitFor(() => expect(test.last()).toBe("failed"));
    const failed = {
      state: "failed",
      installs: [],
      download: OFFER,
      received: 400,
      problem: "The download stopped. Check your connection.",
    };
    expect(test.seen.at(-1)).toEqual(failed);
    await expect(test.current()).resolves.toEqual(failed);

    await test.core.client.execute("blender.download", {});
    expect(test.seen.at(-1)).toMatchObject({ state: "downloading", received: 400, problem: null });
    await vi.waitFor(() => expect(host.downloads).toHaveLength(2));
    await test.core.client.execute("blender.cancelDownload", {});
    await vi.waitFor(() => expect(test.last()).toBe("missing"));

    await test.core.client.execute("blender.download", {});
    await vi.waitFor(() => expect(host.downloads).toHaveLength(3));
    host.downloads[2]?.reject(new BlenderInstallError("other", "There isn't enough free disk space for Blender."));
    await vi.waitFor(() =>
      expect(test.seen.at(-1)).toMatchObject({
        state: "failed",
        problem: "There isn't enough free disk space for Blender.",
      }),
    );
  });

  it("keeps a Blender the person shows Arcue, checked as an agent's is", async () => {
    const host = new FakeBlender();
    const test = await setup(host);
    await test.current();

    await expect(test.core.client.execute("blender.locate", { path: "/opt/tools/bin/ls" })).rejects.toMatchObject({
      code: "invalid-input",
    });
    await expect(
      test.core.client.execute("blender.locate", { path: " /Volumes/Tools/Blender 4.2.app/Contents/MacOS/Blender " }),
    ).resolves.toEqual({ path: "/Volumes/Tools/Blender 4.2.app/Contents/MacOS/Blender", version: "4.2.3" });

    expect(host.remembered.map(({ by }) => by)).toEqual(["person", "person"]);
    expect(test.seen.at(-1)).toMatchObject({
      state: "found",
      installs: [
        { path: "/Volumes/Tools/Blender 4.2.app/Contents/MacOS/Blender", version: "4.2.3", source: "located" },
      ],
    });
  });

  it("says why there is nothing to download for this computer", async () => {
    const host = new FakeBlender();
    host.offer = null;
    host.noOffer = "Blender has no download for Linux on Arm.";
    const test = await setup(host);

    await expect(test.current()).resolves.toEqual({
      state: "missing",
      installs: [],
      download: null,
      received: null,
      problem: "Blender has no download for Linux on Arm.",
    });
    await expect(test.core.client.execute("blender.download", {})).rejects.toMatchObject({
      code: "unavailable",
      message: "Blender has no download for Linux on Arm.",
    });
  });

  it("stops the download when the core stops", async () => {
    const host = new FakeBlender();
    const test = await setup(host);
    await test.current();
    await test.core.client.execute("blender.download", {});
    await vi.waitFor(() => expect(host.downloads).toHaveLength(1));

    test.core.dispose();

    expect(host.downloads[0]?.signal.aborted).toBe(true);
  });
});
