import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentInstallError, MINIMUM_CODEX_VERSION } from "@arcue/agents";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Fetch, installCodex, installedCodex } from "./codex-install";
import { CODEX_PLATFORMS, CODEX_RELEASE, type CodexRelease } from "./codex-release";
import { tarGz } from "./test-archives";

const folders: string[] = [];

async function tempFolder(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "arcue-codex-install-"));
  folders.push(folder);
  return folder;
}

afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

const TRIPLE = "x86_64-unknown-linux-musl";

function codexPackage(manifest: Record<string, unknown> = {}): Buffer {
  return tarGz([
    {
      name: `package/vendor/${TRIPLE}/codex-package.json`,
      data: JSON.stringify({ version: "0.177.4", target: TRIPLE, entrypoint: "bin/codex", ...manifest }),
    },
    { name: `package/vendor/${TRIPLE}/bin/codex`, data: "#!/bin/sh\necho codex\n", mode: 0o755 },
    { name: `package/vendor/${TRIPLE}/codex-path/rg`, data: "rg", mode: 0o755 },
    { name: `package/vendor/${TRIPLE}/codex-resources/voice.bin`, data: FILLER },
    { name: "package/package.json", data: "{}" },
  ]);
}

/** Bytes gzip can't shrink, so the archive takes several chunks to send. */
const FILLER = randomBytes(64 * 1024);

function releaseOf(archive: Buffer): CodexRelease {
  const integrity = `sha512-${createHash("sha512").update(archive).digest("base64")}`;
  const entry = {
    url: "https://registry.npmjs.org/@openai/codex/-/codex-0.177.4-linux-x64.tgz",
    integrity,
    unpackedSize: 10_000,
  };
  return { version: "0.177.4", packages: { ...CODEX_RELEASE.packages, "linux-x64": entry } };
}

/** Serves the archive in chunks, as the registry would. */
function serving(archive: Buffer, options: { status?: number; length?: boolean; stallAfter?: number } = {}) {
  const calls: string[] = [];
  const fetch: Fetch = async (url, init) => {
    calls.push(url);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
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
        if (sent >= archive.length) {
          controller.close();
          return;
        }
        const chunk = archive.subarray(sent, sent + 4096);
        sent += chunk.length;
        controller.enqueue(new Uint8Array(chunk));
      },
      cancel() {},
    });
    const headers: Record<string, string> =
      options.length === false ? {} : { "content-length": String(archive.length) };
    return new Response(options.status && options.status !== 200 ? null : body, {
      status: options.status ?? 200,
      headers,
    });
  };
  return { fetch, calls };
}

describe("installCodex", () => {
  it("downloads, checks and unpacks the pinned Codex into its own folder, reporting the progress", async () => {
    const folder = await tempFolder();
    const archive = codexPackage();
    const progress: (number | null)[] = [];
    const { fetch, calls } = serving(archive);
    const binary = await installCodex({
      folder,
      fetch,
      release: releaseOf(archive),
      platform: "linux-x64",
      progress: (fraction) => progress.push(fraction),
    });
    expect(binary).toBe(join(folder, "0.177.4-linux-x64", "bin", "codex"));
    expect(calls).toEqual(["https://registry.npmjs.org/@openai/codex/-/codex-0.177.4-linux-x64.tgz"]);
    expect(progress[0]).toBe(0);
    expect(progress.at(-1)).toBe(1);
    expect((await readdir(folder)).sort()).toEqual(["0.177.4-linux-x64"]);
    expect(await installedCodex(folder, "linux-x64")).toEqual([binary]);
    expect(await installCodex({ folder, fetch, release: releaseOf(archive), platform: "linux-x64" })).toBe(binary);
    expect(calls).toHaveLength(1);
  });

  it("replaces a copy whose program went missing, as after antivirus quarantine", async () => {
    const folder = await tempFolder();
    const archive = codexPackage();
    await mkdir(join(folder, "0.177.4-linux-x64", "codex-path"), { recursive: true });
    await writeFile(join(folder, "0.177.4-linux-x64", "codex-path", "rg"), "rg");
    const { fetch } = serving(archive);
    const binary = await installCodex({ folder, fetch, release: releaseOf(archive), platform: "linux-x64" });
    expect(binary).toBe(join(folder, "0.177.4-linux-x64", "bin", "codex"));
    expect((await readdir(folder)).sort()).toEqual(["0.177.4-linux-x64"]);
  });

  it("says when the data folder can't be written, not that the network failed", async () => {
    const folder = await tempFolder();
    const blocked = join(folder, "file");
    await writeFile(blocked, "");
    const archive = codexPackage();
    const { fetch } = serving(archive);
    const failure = installCodex({
      folder: join(blocked, "codex"),
      fetch,
      release: releaseOf(archive),
      platform: "linux-x64",
    });
    await expect(failure).rejects.toBeInstanceOf(AgentInstallError);
    await expect(failure).rejects.toMatchObject({ reason: "other" });
  });

  it("refuses a download that doesn't match the pinned integrity and leaves nothing behind", async () => {
    const folder = await tempFolder();
    const release = releaseOf(codexPackage());
    const { fetch } = serving(codexPackage({ extra: true }));
    const failure = await installCodex({ folder, fetch, release, platform: "linux-x64" }).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(AgentInstallError);
    expect(failure).toMatchObject({
      reason: "other",
      message: "The ChatGPT download didn't match the version Arcue expects.",
    });
    expect(await readdir(folder)).toEqual([]);
  });

  it("refuses a package that isn't the pinned build", async () => {
    const folder = await tempFolder();
    const archive = codexPackage({ version: "0.150.0" });
    const { fetch } = serving(archive);
    await expect(installCodex({ folder, fetch, release: releaseOf(archive), platform: "linux-x64" })).rejects.toThrow(
      "isn't the build Arcue expects",
    );
    expect(await readdir(folder)).toEqual([]);
  });

  it("reports the network when the registry can't be reached, answers an error or stops sending", async () => {
    const folder = await tempFolder();
    const archive = codexPackage();
    const release = releaseOf(archive);
    const offline: Fetch = () => Promise.reject(new TypeError("fetch failed"));
    await expect(installCodex({ folder, fetch: offline, release, platform: "linux-x64" })).rejects.toMatchObject({
      reason: "network",
    });
    await expect(
      installCodex({ folder, fetch: serving(archive, { status: 503 }).fetch, release, platform: "linux-x64" }),
    ).rejects.toMatchObject({ reason: "network", message: "The download server answered 503." });
    await expect(
      installCodex({
        folder,
        fetch: serving(archive, { stallAfter: 8192 }).fetch,
        release,
        platform: "linux-x64",
        stallMs: 50,
      }),
    ).rejects.toMatchObject({ reason: "network", message: "The ChatGPT download stopped: It stopped receiving data." });
    expect(await readdir(folder)).toEqual([]);
  });

  it("stops when asked, and reports no share while the size is unknown", async () => {
    const folder = await tempFolder();
    const archive = codexPackage();
    const controller = new AbortController();
    const progress: (number | null)[] = [];
    const installing = installCodex({
      folder,
      fetch: serving(archive, { stallAfter: 4096, length: false }).fetch,
      release: releaseOf(archive),
      platform: "linux-x64",
      signal: controller.signal,
      progress: (fraction) => progress.push(fraction),
    });
    setTimeout(() => controller.abort(), 20);
    await expect(installing).rejects.toMatchObject({ reason: "network" });
    expect(progress).toEqual([null]);
  });

  it("places nothing when asked to stop once the download arrived", async () => {
    const folder = await tempFolder();
    const archive = codexPackage();
    const controller = new AbortController();
    const installing = installCodex({
      folder,
      fetch: serving(archive).fetch,
      release: releaseOf(archive),
      platform: "linux-x64",
      signal: controller.signal,
      progress: (fraction) => {
        if (fraction === 1) controller.abort();
      },
    });
    await expect(installing).rejects.toMatchObject({ reason: "network", message: "The download stopped." });
    expect(await readdir(folder)).toEqual([]);
    expect(await installedCodex(folder, "linux-x64")).toEqual([]);
  });

  it("stops at once, without reaching the registry, when asked to before the download starts", async () => {
    const folder = await tempFolder();
    const archive = codexPackage();
    const { fetch, calls } = serving(archive);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await expect(
        installCodex({
          folder,
          fetch,
          release: releaseOf(archive),
          platform: "linux-x64",
          signal: AbortSignal.abort(),
        }),
      ).rejects.toMatchObject({ reason: "network", message: "The download stopped." });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    expect(calls).toEqual([]);
    expect(await readdir(folder)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("replaces a copy whose program lost its permission to run", async () => {
    const folder = await tempFolder();
    const archive = codexPackage();
    const binary = join(folder, "0.177.4-linux-x64", "bin", "codex");
    await mkdir(join(binary, ".."), { recursive: true });
    await writeFile(binary, "#!/bin/sh\necho codex\n", { mode: 0o644 });
    const { fetch, calls } = serving(archive);
    expect(await installCodex({ folder, fetch, release: releaseOf(archive), platform: "linux-x64" })).toBe(binary);
    expect(calls).toHaveLength(1);
    expect((await stat(binary)).mode & 0o111).not.toBe(0);
    expect(await readdir(folder)).toEqual(["0.177.4-linux-x64"]);
  });

  it.runIf(process.platform === "linux" && process.arch === "x64")(
    "replaces a copy whose program fails to start, and keeps one that starts",
    async () => {
      const folder = await tempFolder();
      const archive = codexPackage();
      const binary = join(folder, "0.177.4-linux-x64", "bin", "codex");
      await mkdir(join(binary, ".."), { recursive: true });
      await writeFile(binary, "\x7fELF, cut short", { mode: 0o755 });
      const { fetch, calls } = serving(archive);
      const release = releaseOf(archive);
      expect(await installCodex({ folder, fetch, release, platform: "linux-x64" })).toBe(binary);
      expect(await readFile(binary, "utf8")).toBe("#!/bin/sh\necho codex\n");
      expect(await installCodex({ folder, fetch, release, platform: "linux-x64" })).toBe(binary);
      expect(calls).toHaveLength(1);
    },
  );

  it("lets two downloads at once both finish with one copy", async () => {
    const folder = await tempFolder();
    const archive = codexPackage();
    const release = releaseOf(archive);
    const [first, second] = await Promise.all([
      installCodex({ folder, fetch: serving(archive).fetch, release, platform: "linux-x64" }),
      installCodex({ folder, fetch: serving(archive).fetch, release, platform: "linux-x64" }),
    ]);
    expect(first).toBe(second);
    expect(await readdir(folder)).toEqual(["0.177.4-linux-x64"]);
  });

  it("refuses a platform Codex has no build for", async () => {
    await expect(installCodex({ folder: await tempFolder(), platform: "freebsd-x64" })).rejects.toThrow(
      "ChatGPT doesn't run on this computer.",
    );
  });
});

describe("installedCodex", () => {
  it("lists the downloaded copies for this platform, the pinned one first, then newest first, skipping incomplete ones", async () => {
    const folder = await tempFolder();
    for (const name of ["0.9.0-linux-x64", "0.177.4-linux-x64", "0.180.1-linux-x64", "0.190.0-darwin-arm64"]) {
      await mkdir(join(folder, name, "bin"), { recursive: true });
      await writeFile(join(folder, name, "bin", "codex"), "", { mode: 0o755 });
    }
    await mkdir(join(folder, "0.200.0-linux-x64"));
    if (process.platform !== "win32") {
      await mkdir(join(folder, "0.210.0-linux-x64", "bin"), { recursive: true });
      await writeFile(join(folder, "0.210.0-linux-x64", "bin", "codex"), "", { mode: 0o644 });
    }
    await mkdir(join(folder, ".download-abc"));
    expect(await installedCodex(folder, "linux-x64", "0.177.4")).toEqual(
      ["0.177.4", "0.180.1", "0.9.0"].map((version) => join(folder, `${version}-linux-x64`, "bin", "codex")),
    );
    expect(await installedCodex(folder, "linux-x64", "0.300.0")).toEqual(
      ["0.180.1", "0.177.4", "0.9.0"].map((version) => join(folder, `${version}-linux-x64`, "bin", "codex")),
    );
    expect(await installedCodex(join(folder, "nothing"), "linux-x64")).toEqual([]);
  });
});

describe("CODEX_RELEASE", () => {
  it("pins a version Arcue supports for every platform, from the npm registry with sha512", () => {
    const [major = 0, minor = 0, patch = 0] = CODEX_RELEASE.version.split(".").map(Number);
    const [minMajor = 0, minMinor = 0, minPatch = 0] = MINIMUM_CODEX_VERSION.split(".").map(Number);
    expect(major * 1e6 + minor * 1e3 + patch).toBeGreaterThanOrEqual(minMajor * 1e6 + minMinor * 1e3 + minPatch);
    for (const platform of CODEX_PLATFORMS) {
      const pinned = CODEX_RELEASE.packages[platform];
      expect(pinned.url).toBe(
        `https://registry.npmjs.org/@openai/codex/-/codex-${CODEX_RELEASE.version}-${platform}.tgz`,
      );
      expect(pinned.integrity).toMatch(/^sha512-[A-Za-z0-9+/]{86}==$/);
      expect(pinned.unpackedSize).toBeGreaterThan(0);
    }
  });
});
