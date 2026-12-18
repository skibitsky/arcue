import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, type FileHandle, mkdir, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { AgentInstallError } from "@arcue/agents";
import {
  CODEX_PLATFORMS,
  CODEX_RELEASE,
  type CodexPackage,
  type CodexPlatform,
  type CodexRelease,
} from "./codex-release";
import { ArchiveError, extractTarGz } from "./untar";

/** The most a platform package may take to download, well above any Codex so far. */
const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;
/** A download that receives nothing for this long stops. */
const STALL_MS = 60_000;
/** How often progress is reported at most. */
const PROGRESS_MS = 200;
/** Downloads left by an Arcue that stopped midway are removed once this old. */
const STALE_DOWNLOAD_MS = 24 * 60 * 60_000;
/** How long a copy Arcue checks may take to say its version; one still running then counts as one that runs. */
const RUN_CHECK_MS = 10_000;

const TRIPLES: Record<CodexPlatform, string> = {
  "darwin-arm64": "aarch64-apple-darwin",
  "darwin-x64": "x86_64-apple-darwin",
  "linux-arm64": "aarch64-unknown-linux-musl",
  "linux-x64": "x86_64-unknown-linux-musl",
  "win32-arm64": "aarch64-pc-windows-msvc",
  "win32-x64": "x86_64-pc-windows-msvc",
};

export type Fetch = (url: string, init: { signal: AbortSignal; headers?: Record<string, string> }) => Promise<Response>;

export interface CodexInstallOptions {
  /** Where Arcue keeps its Codex: `agents/codex` in its data folder. */
  folder: string;
  fetch?: Fetch;
  progress?: (fraction: number | null, bytes?: number) => void;
  signal?: AbortSignal;
  release?: CodexRelease;
  platform?: string;
  /** How long a download may receive nothing before it stops. */
  stallMs?: number;
}

/** This computer's platform as Codex's packages name it, or null where Codex has no build. */
export function codexPlatform(platform: string = `${process.platform}-${process.arch}`): CodexPlatform | null {
  return CODEX_PLATFORMS.find((entry) => entry === platform) ?? null;
}

function binaryName(platform: CodexPlatform): string {
  return platform.startsWith("win32") ? "codex.exe" : "codex";
}

/**
 * The Codex Arcue downloaded before: the pinned version first when it is there, then any other an Arcue kept, the newest
 * first. An older one still runs until Codex reports it too old, so an update of Arcue never forces a download by itself.
 */
export async function installedCodex(
  folder: string,
  platform: string = `${process.platform}-${process.arch}`,
  pinned: string = CODEX_RELEASE.version,
): Promise<string[]> {
  const target = codexPlatform(platform);
  if (!target) return [];
  const names = await readdir(folder).catch(() => []);
  const suffix = `-${target}`;
  const versions = names
    .filter((name) => name.endsWith(suffix) && /^\d+\.\d+\.\d+-/.test(name))
    .map((name) => name.slice(0, -suffix.length))
    .sort((a, b) => Number(b === pinned) - Number(a === pinned) || compareVersions(b, a));
  const found: string[] = [];
  for (const version of versions) {
    const binary = join(folder, `${version}${suffix}`, "bin", binaryName(target));
    if (await isProgram(binary)) found.push(binary);
  }
  return found;
}

/**
 * Downloads the pinned Codex for this computer from the npm registry, checks it against the integrity the registry
 * signed, and unpacks it into its own folder, which appears whole or not at all. Resolves with the program's path.
 * Two Arcue processes that download at once both finish: the second keeps the first one's copy. A copy already there
 * stays unless its program can't run, as when it lost its permission to, which a new copy replaces.
 */
export async function installCodex(options: CodexInstallOptions): Promise<string> {
  const release = options.release ?? CODEX_RELEASE;
  const platform = codexPlatform(options.platform);
  const pinned = platform ? release.packages[platform] : undefined;
  if (!platform || !pinned) throw new AgentInstallError("other", "ChatGPT doesn't run on this computer.");
  const fetcher: Fetch = options.fetch ?? ((url, init) => fetch(url, init));
  const final = join(options.folder, `${release.version}-${platform}`);
  const binary = join(final, "bin", binaryName(platform));
  const there = await isProgram(binary);
  if (there && (platform !== codexPlatform() || (await runs(binary)))) return binary;
  const work = join(options.folder, `.download-${randomBytes(6).toString("hex")}`);
  try {
    await mkdir(options.folder, { recursive: true });
    await removeStale(options.folder);
    await mkdir(work);
  } catch (error) {
    throw fileProblem(error) ?? error;
  }
  try {
    const archive = join(work, "codex.tgz");
    await download(fetcher, pinned, archive, options);
    const unpacked = join(work, "package");
    try {
      await extractTarGz(archive, unpacked, { strip: "package/", maxBytes: pinned.unpackedSize + 1024 * 1024 });
    } catch (error) {
      if (error instanceof ArchiveError)
        throw new AgentInstallError("other", `Arcue couldn't unpack ChatGPT: ${error.message}`);
      throw error;
    }
    const vendor = join(unpacked, "vendor", TRIPLES[platform]);
    await checkLayout(vendor, release.version, platform);
    if (options.signal?.aborted) throw new AgentInstallError("network", "The download stopped.");
    await moveAside(final, binary, work, there);
    await place(vendor, final, binary);
    return binary;
  } catch (error) {
    if (error instanceof AgentInstallError) throw error;
    if (options.signal?.aborted) throw new AgentInstallError("network", "The download stopped.");
    throw fileProblem(error) ?? new AgentInstallError("other", `Arcue couldn't add ChatGPT: ${errorText(error)}`);
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function download(
  fetcher: Fetch,
  pinned: CodexPackage,
  file: string,
  options: CodexInstallOptions,
): Promise<void> {
  if (options.signal?.aborted) throw new AgentInstallError("network", "The download stopped.");
  const stall = new AbortController();
  const stop = () => stall.abort();
  const stallMs = options.stallMs ?? STALL_MS;
  options.signal?.addEventListener("abort", stop, { once: true });
  let timer = setTimeout(stop, stallMs);
  let handle: FileHandle | null = null;
  try {
    handle = await open(file, "w");
    const output = handle;
    let response: Response;
    try {
      response = await fetcher(pinned.url, { signal: stall.signal });
    } catch (error) {
      throw new AgentInstallError("network", `Arcue couldn't reach the npm registry: ${errorText(error)}`);
    }
    if (!response.ok || !response.body) {
      throw new AgentInstallError("network", `The download server answered ${response.status}.`);
    }
    const length = Number(response.headers.get("content-length"));
    const total = Number.isSafeInteger(length) && length > 0 ? length : null;
    const hash = createHash("sha512");
    let received = 0;
    let reported = 0;
    options.progress?.(total === null ? null : 0, total ?? undefined);
    try {
      for await (const chunk of response.body) {
        clearTimeout(timer);
        timer = setTimeout(stop, stallMs);
        const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        received += bytes.length;
        if (received > MAX_DOWNLOAD_BYTES)
          throw new AgentInstallError("other", "The ChatGPT download is larger than expected.");
        hash.update(bytes);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesWritten } = await output.write(bytes, offset, bytes.length - offset);
          offset += bytesWritten;
        }
        const now = Date.now();
        if (total !== null && now - reported >= PROGRESS_MS) {
          reported = now;
          options.progress?.(Math.min(received / total, 1), total);
        }
      }
    } catch (error) {
      if (error instanceof AgentInstallError) throw error;
      const disk = fileProblem(error);
      if (disk) throw disk;
      const reason = stall.signal.aborted && !options.signal?.aborted ? "It stopped receiving data." : errorText(error);
      throw new AgentInstallError("network", `The ChatGPT download stopped: ${reason}`);
    }
    const digest = `sha512-${hash.digest("base64")}`;
    if (digest !== pinned.integrity) {
      throw new AgentInstallError("other", "The ChatGPT download didn't match the version Arcue expects.");
    }
    options.progress?.(1, total ?? received);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", stop);
    await handle?.close();
  }
}

/** Checks that the unpacked folder is the build Arcue pinned, as its `codex-package.json` says. */
async function checkLayout(vendor: string, version: string, platform: CodexPlatform): Promise<void> {
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(join(vendor, "codex-package.json"), "utf8"));
  } catch {
    throw new AgentInstallError("other", "The ChatGPT download is missing a file Arcue expects.");
  }
  const fields = typeof manifest === "object" && manifest !== null ? (manifest as Record<string, unknown>) : {};
  const binary = join(vendor, "bin", binaryName(platform));
  const executable = await stat(binary).then(
    (info) => info.isFile(),
    () => false,
  );
  if (fields.version !== version || fields.target !== TRIPLES[platform] || !executable) {
    throw new AgentInstallError("other", "The ChatGPT download isn't the build Arcue expects.");
  }
}

/** How many times a finished download is moved into place, as antivirus software can hold new programs a moment. */
const PLACE_ATTEMPTS = 6;
const BUSY = new Set(["EPERM", "EBUSY", "EACCES"]);

/**
 * Moves a version's folder out of the way of a new copy when its program can't run: `broken` when it was there and
 * failed, else when it went missing, as to antivirus quarantine. A copy another Arcue placed meanwhile stays.
 */
async function moveAside(final: string, binary: string, work: string, broken: boolean): Promise<void> {
  const folder = await stat(final).then(
    () => true,
    () => false,
  );
  if (!folder || (!broken && (await isProgram(binary)))) return;
  await rename(final, join(work, "broken"));
}

/** Moves the unpacked Codex into place. Another Arcue that placed the same version first wins. */
async function place(vendor: string, final: string, binary: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(vendor, final);
      return;
    } catch (error) {
      if (await isProgram(binary)) return;
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (attempt >= PLACE_ATTEMPTS || !BUSY.has(code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
    }
  }
}

/** Whether a file is there that may run: on Windows any file, elsewhere one with permission to run. */
async function isProgram(path: string): Promise<boolean> {
  const file = await stat(path).then(
    (info) => info.isFile(),
    () => false,
  );
  if (!file || process.platform === "win32") return file;
  return access(path, fsConstants.X_OK).then(
    () => true,
    () => false,
  );
}

/**
 * Whether a program runs: it starts, and says its version without failing, or still runs after `RUN_CHECK_MS`, as a
 * first start the system checks can take long.
 */
function runs(binary: string): Promise<boolean> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(binary, ["--version"], { stdio: "ignore", windowsHide: true });
    } catch {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      resolve(true);
      child.kill();
    }, RUN_CHECK_MS);
    timer.unref();
    child.once("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
}

/** A plain reason for a failure of the disk rather than the network, such as a full disk, or null. */
function fileProblem(error: unknown): AgentInstallError | null {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOSPC" || code === "EDQUOT") {
    return new AgentInstallError("other", "There isn't enough free disk space for ChatGPT. It needs about 650 MB.");
  }
  if (code === "EACCES" || code === "EPERM" || code === "EROFS" || code === "ENOTDIR") {
    const path = (error as NodeJS.ErrnoException).path;
    return new AgentInstallError("other", `Arcue can't write to its data folder${path ? `: ${path}` : ""}.`);
  }
  return null;
}

/** Removes downloads an Arcue left when it stopped midway, once no download could still be writing them. */
async function removeStale(folder: string): Promise<void> {
  const names = await readdir(folder).catch(() => []);
  for (const name of names) {
    if (!name.startsWith(".download-")) continue;
    const path = join(folder, name);
    const modified = await stat(path).then(
      (info) => info.mtimeMs,
      () => Date.now(),
    );
    if (Date.now() - modified > STALE_DOWNLOAD_MS)
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
  }
}

function compareVersions(a: string, b: string): number {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let index = 0; index < 3; index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    const cause = error.cause instanceof Error ? ` (${error.cause.message})` : "";
    return `${error.message}${cause}`;
  }
  return String(error);
}
