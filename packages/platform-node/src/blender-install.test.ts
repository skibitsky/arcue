import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlenderInstallError } from "@arcue/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  type BlenderFetch,
  type BlenderUnpacker,
  blenderInstallFolder,
  blenderPlatform,
  installBlender,
  partialBlenderBytes,
} from "./blender-install";
import { BLENDER_RELEASE, type BlenderRelease } from "./blender-release";

const folders: string[] = [];

async function tempFolder(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "arcue-blender-install-"));
  folders.push(folder);
  return folder;
}

afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

/** Bytes that stand for the download: the fake unpacker below doesn't read them. */
const DOWNLOAD = randomBytes(96 * 1024);
const URL = "https://download.blender.org/release/Blender5.2/blender-5.2.6-linux-x64.tar.xz";

function releaseOf(download: Buffer): BlenderRelease {
  const sha256 = createHash("sha256").update(download).digest("hex");
  return {
    version: "5.2.6",
    files: { ...BLENDER_RELEASE.files, "linux-x64": { url: URL, sha256, bytes: download.length } },
  };
}

/** Unpacks as blender.org's Linux archive does: one folder holding the program and its version's folder. */
const unpackLinux: BlenderUnpacker = async (_archive, into) => {
  const root = join(into, "blender-5.2.6-linux-x64");
  await mkdir(join(root, "5.2", "datafiles"), { recursive: true });
  await writeFile(join(root, "blender"), "#!/bin/sh\n");
  await chmod(join(root, "blender"), 0o755);
};

interface Serving {
  status?: number;
  /** Stops sending after this many bytes, until the request is stopped. */
  stallAfter?: number;
  /** Fails the connection after this many bytes. */
  failAfter?: number;
  /** Answers a Range request with 206 from this byte, or ignores it when false. */
  ranges?: boolean;
}

/** Serves the download in chunks, as blender.org would, and records each request's Range. */
function serving(download: Buffer, options: Serving = {}) {
  const ranges: (string | undefined)[] = [];
  const fetch: BlenderFetch = async (_url, init) => {
    const range = init.headers?.Range;
    ranges.push(range);
    const from = range && options.ranges !== false ? Number(/bytes=(\d+)-/.exec(range)?.[1]) : 0;
    let sent = from;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (options.failAfter !== undefined && sent >= options.failAfter) {
          controller.error(new TypeError("terminated"));
          return;
        }
        if (options.stallAfter !== undefined && sent >= options.stallAfter) {
          return new Promise<void>((resolve) => {
            const fail = () => {
              controller.error(new Error("This operation was aborted"));
              resolve();
            };
            if (init.signal.aborted) fail();
            else init.signal.addEventListener("abort", fail);
          });
        }
        if (sent >= download.length) {
          controller.close();
          return;
        }
        const chunk = download.subarray(sent, sent + 4096);
        sent += chunk.length;
        controller.enqueue(new Uint8Array(chunk));
      },
    });
    if (options.status && options.status !== 200) return new Response(null, { status: options.status });
    if (from > 0) {
      return new Response(body, {
        status: 206,
        headers: { "content-range": `bytes ${from}-${download.length - 1}/${download.length}` },
      });
    }
    return new Response(body, { status: 200, headers: { "content-length": String(download.length) } });
  };
  return { fetch, ranges };
}

describe("installBlender", () => {
  it("downloads, checks and unpacks the pinned Blender into its own folder, reporting the progress", async () => {
    const folder = await tempFolder();
    const release = releaseOf(DOWNLOAD);
    const { fetch, ranges } = serving(DOWNLOAD);
    const progress: [number, number][] = [];
    const program = await installBlender({
      folder,
      fetch,
      release,
      platform: "linux-x64",
      unpack: unpackLinux,
      progress: (received, total) => progress.push([received, total]),
    });
    expect(program).toBe(join(folder, "blender-5.2.6-linux-x64", "blender"));
    expect(ranges).toEqual([undefined]);
    expect(progress[0]).toEqual([0, DOWNLOAD.length]);
    expect(progress.at(-1)).toEqual([DOWNLOAD.length, DOWNLOAD.length]);
    expect(await readdir(folder)).toEqual(["blender-5.2.6-linux-x64"]);
    expect(await installBlender({ folder, fetch, release, platform: "linux-x64", unpack: unpackLinux })).toBe(program);
    expect(ranges).toHaveLength(1);
  });

  it("picks up a download that stopped where it was", async () => {
    const folder = await tempFolder();
    const release = releaseOf(DOWNLOAD);
    const first = await installBlender({
      folder,
      fetch: serving(DOWNLOAD, { failAfter: 40_960 }).fetch,
      release,
      platform: "linux-x64",
      unpack: unpackLinux,
    }).catch((error: unknown) => error);
    expect(first).toBeInstanceOf(BlenderInstallError);
    expect(first).toMatchObject({ reason: "network" });
    expect(await partialBlenderBytes(folder, release, "linux-x64")).toBe(40_960);

    const { fetch, ranges } = serving(DOWNLOAD);
    const progress: number[] = [];
    const program = await installBlender({
      folder,
      fetch,
      release,
      platform: "linux-x64",
      unpack: unpackLinux,
      progress: (received) => progress.push(received),
    });
    expect(ranges).toEqual(["bytes=40960-"]);
    expect(progress[0]).toBe(40_960);
    expect(program).toBe(join(folder, "blender-5.2.6-linux-x64", "blender"));
    expect(await partialBlenderBytes(folder, release, "linux-x64")).toBe(0);
  });

  it("starts afresh when blender.org sends the whole file instead of the rest", async () => {
    const folder = await tempFolder();
    const release = releaseOf(DOWNLOAD);
    await writeFile(join(folder, ".download-blender-5.2.6-linux-x64.tar.xz"), DOWNLOAD.subarray(0, 8192));
    const { fetch, ranges } = serving(DOWNLOAD, { ranges: false });
    await installBlender({ folder, fetch, release, platform: "linux-x64", unpack: unpackLinux });
    expect(ranges).toEqual(["bytes=8192-"]);
    expect(await readdir(folder)).toEqual(["blender-5.2.6-linux-x64"]);
  });

  it("refuses a download that doesn't match the pinned checksum and keeps none of it", async () => {
    const folder = await tempFolder();
    const release = releaseOf(DOWNLOAD);
    const other = Buffer.from(DOWNLOAD);
    other[100] = (other[100] ?? 0) ^ 1;
    const failure = await installBlender({
      folder,
      fetch: serving(other).fetch,
      release,
      platform: "linux-x64",
      unpack: unpackLinux,
    }).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      reason: "other",
      message: "The Blender download didn't match the version Arcue expects.",
    });
    expect(await readdir(folder)).toEqual([]);
  });

  it("reports the network when blender.org can't be reached, answers an error or stops sending", async () => {
    const folder = await tempFolder();
    const release = releaseOf(DOWNLOAD);
    const options = { folder, release, platform: "linux-x64", unpack: unpackLinux };
    const offline: BlenderFetch = () => Promise.reject(new TypeError("fetch failed"));
    await expect(installBlender({ ...options, fetch: offline })).rejects.toMatchObject({ reason: "network" });
    await expect(installBlender({ ...options, fetch: serving(DOWNLOAD, { status: 503 }).fetch })).rejects.toMatchObject(
      { reason: "network", message: "blender.org answered 503 for Blender." },
    );
    await expect(
      installBlender({ ...options, fetch: serving(DOWNLOAD, { stallAfter: 8192 }).fetch, stallMs: 50 }),
    ).rejects.toMatchObject({ reason: "network", message: "The Blender download stopped: It stopped receiving data." });
    expect(await partialBlenderBytes(folder, release, "linux-x64")).toBe(8192);
  });

  it("stops when asked and keeps what arrived for later", async () => {
    const folder = await tempFolder();
    const release = releaseOf(DOWNLOAD);
    const controller = new AbortController();
    const installing = installBlender({
      folder,
      fetch: serving(DOWNLOAD, { stallAfter: 12_288 }).fetch,
      release,
      platform: "linux-x64",
      unpack: unpackLinux,
      signal: controller.signal,
      progress: (received) => {
        if (received >= 12_288) controller.abort();
      },
    });
    setTimeout(() => controller.abort(), 200);
    await expect(installing).rejects.toMatchObject({ reason: "cancelled" });
    expect(await partialBlenderBytes(folder, release, "linux-x64")).toBeGreaterThan(0);
    expect((await readdir(folder)).filter((name) => name.startsWith(".unpack-"))).toEqual([]);
  });

  it("refuses an archive that doesn't hold Blender, and leaves no unpacking behind", async () => {
    const folder = await tempFolder();
    const release = releaseOf(DOWNLOAD);
    const unpackWrong: BlenderUnpacker = async (_archive, into) => {
      await writeFile(join(into, "readme.txt"), "");
    };
    await expect(
      installBlender({ folder, fetch: serving(DOWNLOAD).fetch, release, platform: "linux-x64", unpack: unpackWrong }),
    ).rejects.toMatchObject({ reason: "other", message: "The Blender download isn't the build Arcue expects." });
    expect(await readdir(folder)).toEqual([".download-blender-5.2.6-linux-x64.tar.xz"]);
  });

  it("says when blender.org has no Blender for this computer", async () => {
    const folder = await tempFolder();
    expect(blenderPlatform("linux-arm64")).toBeNull();
    expect(blenderPlatform("darwin-x64")).toBeNull();
    await expect(installBlender({ folder, platform: "linux-arm64" })).rejects.toMatchObject({ reason: "unsupported" });
  });

  it("replaces an install whose program or version's folder went missing", async () => {
    const folder = await tempFolder();
    const release = releaseOf(DOWNLOAD);
    const install = blenderInstallFolder(folder, release, "linux-x64");
    await mkdir(join(install, "5.2"), { recursive: true });
    const options = { folder, fetch: serving(DOWNLOAD).fetch, release, platform: "linux-x64", unpack: unpackLinux };
    const program = await installBlender(options);
    expect((await readdir(install)).sort()).toEqual(["5.2", "blender"]);
    expect((await stat(program)).isFile()).toBe(true);

    await rm(join(install, "5.2"), { recursive: true });
    await installBlender(options);
    expect(await readdir(join(install, "5.2"))).toEqual(["datafiles"]);
  });

  it("stops unpacking when asked, and keeps the download for the next try", async () => {
    const folder = await tempFolder();
    const controller = new AbortController();
    const unpackSlowly: BlenderUnpacker = (_archive, _into, _platform, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("tar was ended")));
        controller.abort();
      });
    await expect(
      installBlender({
        folder,
        fetch: serving(DOWNLOAD).fetch,
        release: releaseOf(DOWNLOAD),
        platform: "linux-x64",
        unpack: unpackSlowly,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ reason: "cancelled" });
    expect(await readdir(folder)).toEqual([".download-blender-5.2.6-linux-x64.tar.xz"]);
  });

  it("keeps the download that stopped when blender.org answers a resume with something else", async () => {
    const folder = await tempFolder();
    const partial = join(folder, ".download-blender-5.2.6-linux-x64.tar.xz");
    await writeFile(partial, DOWNLOAD.subarray(0, 8192));
    const page = new TextEncoder().encode("<html>Down for maintenance</html>");
    const fetch: BlenderFetch = async () =>
      new Response(page, { status: 200, headers: { "content-length": String(page.length) } });
    await expect(
      installBlender({ folder, fetch, release: releaseOf(DOWNLOAD), platform: "linux-x64", unpack: unpackLinux }),
    ).rejects.toMatchObject({ reason: "network" });
    expect((await stat(partial)).size).toBe(8192);
  });

  it("removes what stopped downloads of other Blender versions left", async () => {
    const folder = await tempFolder();
    await writeFile(join(folder, ".download-blender-5.2.5-linux-x64.tar.xz"), "old");
    await installBlender({
      folder,
      fetch: serving(DOWNLOAD).fetch,
      release: releaseOf(DOWNLOAD),
      platform: "linux-x64",
      unpack: unpackLinux,
    });
    expect(await readdir(folder)).toEqual(["blender-5.2.6-linux-x64"]);
  });

  it.runIf(process.platform === "linux")("unpacks blender.org's Linux archive with the system's tar", async () => {
    const folder = await tempFolder();
    const source = await tempFolder();
    const root = join(source, "blender-5.2.6-linux-x64");
    await mkdir(join(root, "lib"), { recursive: true });
    await mkdir(join(root, "5.2", "scripts"), { recursive: true });
    await writeFile(join(root, "blender"), "#!/bin/sh\necho Blender 5.2.6\n");
    await chmod(join(root, "blender"), 0o755);
    await writeFile(join(root, "lib", "libcycles.so.5"), "cycles");
    execFileSync("ln", ["-s", "libcycles.so.5", join(root, "lib", "libcycles.so")]);
    const archive = join(source, "blender.tar.xz");
    execFileSync("tar", ["-cJf", archive, "-C", source, "blender-5.2.6-linux-x64"]);
    const download = await readFile(archive);
    const program = await installBlender({
      folder,
      fetch: serving(download).fetch,
      release: releaseOf(download),
      platform: "linux-x64",
    });
    expect(execFileSync(program, { encoding: "utf8" })).toBe("Blender 5.2.6\n");
    expect(await readFile(join(folder, "blender-5.2.6-linux-x64", "lib", "libcycles.so"), "utf8")).toBe("cycles");
  });
});
