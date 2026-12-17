import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, constants as fsConstants } from "node:fs";
import { access, type FileHandle, mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import { constants as osConstants, setPriority } from "node:os";
import { join, win32 } from "node:path";
import { BlenderInstallError } from "@arcue/core";
import {
  BLENDER_FILES,
  BLENDER_PLATFORMS,
  BLENDER_RELEASE,
  type BlenderFile,
  type BlenderPlatform,
  type BlenderRelease,
} from "./blender-release";
import type { Fetch } from "./codex-install";

/** A download that receives nothing for this long stops. */
const STALL_MS = 60_000;
/** How often progress is reported at most. */
const PROGRESS_MS = 200;
/** Unpacking left by an Arcue that stopped midway is removed once this old. */
const STALE_UNPACK_MS = 24 * 60 * 60_000;
/** How many times a finished install is moved into place, as antivirus software can hold new programs a moment. */
const PLACE_ATTEMPTS = 6;
/** Unpacking that takes longer than this stops, as a system tool that hangs would otherwise hold the download. */
const UNPACK_MS = 20 * 60_000;
const BUSY = new Set(["EPERM", "EBUSY", "EACCES"]);

export type BlenderFetch = Fetch;

/** Unpacks a verified download into an empty folder, stopping when `signal` aborts. */
export type BlenderUnpacker = (
  archive: string,
  into: string,
  platform: BlenderPlatform,
  signal?: AbortSignal,
) => Promise<void>;

export interface BlenderInstallOptions {
  /** Where Arcue keeps the Blender it downloads: `blender` in its data folder. */
  folder: string;
  fetch?: BlenderFetch;
  /** How many of the download's bytes arrived, of how many. */
  progress?: (received: number, total: number) => void;
  signal?: AbortSignal;
  release?: BlenderRelease;
  platform?: string;
  /** How long a download may receive nothing before it stops. */
  stallMs?: number;
  /** Unpacks the download; the system's own tools by default. */
  unpack?: BlenderUnpacker;
}

/** This computer's platform as Arcue's Blender pins name it, or null where blender.org has no build. */
export function blenderPlatform(platform: string = `${process.platform}-${process.arch}`): BlenderPlatform | null {
  return BLENDER_PLATFORMS.find((entry) => entry === platform) ?? null;
}

/** The folder a release's install takes in Arcue's Blender folder, named as blender.org names its download. */
export function blenderInstallFolder(folder: string, release: BlenderRelease, platform: BlenderPlatform): string {
  return join(folder, `blender-${release.version}-${BLENDER_FILES[platform].name}`);
}

/** The program of an install Arcue unpacked. */
export function blenderProgramIn(install: string, platform: BlenderPlatform): string {
  if (platform.startsWith("darwin")) return join(install, "Blender.app", "Contents", "MacOS", "Blender");
  return join(install, platform.startsWith("win32") ? "blender.exe" : "blender");
}

/** How many bytes of the release's download Arcue keeps from a download that stopped. */
export async function partialBlenderBytes(
  folder: string,
  release: BlenderRelease = BLENDER_RELEASE,
  platform: string = `${process.platform}-${process.arch}`,
): Promise<number> {
  const target = blenderPlatform(platform);
  if (!target) return 0;
  const size = (await stat(partialPath(folder, release, target)).catch(() => null))?.size ?? 0;
  return Math.min(size, release.files[target].bytes);
}

/**
 * Downloads the pinned Blender for this computer from blender.org, checks it against the SHA-256 Arcue pins, and
 * unpacks it into its own folder, which appears whole or not at all. Resolves with the program's path. A download that
 * stopped picks up where it was, and an install already there stays.
 */
export async function installBlender(options: BlenderInstallOptions): Promise<string> {
  const release = options.release ?? BLENDER_RELEASE;
  const platform = blenderPlatform(options.platform);
  if (!platform) throw new BlenderInstallError("unsupported", "blender.org has no Blender for this computer.");
  const file = release.files[platform];
  const final = blenderInstallFolder(options.folder, release, platform);
  const program = blenderProgramIn(final, platform);
  if (await isWhole(final, release, platform)) return program;
  const partial = partialPath(options.folder, release, platform);
  try {
    await mkdir(options.folder, { recursive: true });
    await removeStale(options.folder, partial);
  } catch (error) {
    throw fileProblem(error) ?? error;
  }
  const fetcher: BlenderFetch = options.fetch ?? ((url, init) => fetch(url, init));
  try {
    await download(fetcher, file, partial, options);
  } catch (error) {
    if (error instanceof BlenderInstallError) throw error;
    if (options.signal?.aborted) throw cancelled();
    throw (
      fileProblem(error) ?? new BlenderInstallError("other", `Arcue couldn't download Blender: ${errorText(error)}`)
    );
  }
  const work = join(options.folder, `.unpack-${randomBytes(6).toString("hex")}`);
  try {
    await mkdir(work);
    const unpacked = join(work, "unpacked");
    await mkdir(unpacked);
    try {
      await (options.unpack ?? systemUnpack)(partial, unpacked, platform, options.signal);
    } catch (error) {
      if (options.signal?.aborted) throw cancelled();
      throw (
        fileProblem(error) ?? new BlenderInstallError("other", `Arcue couldn't unpack Blender: ${errorText(error)}`)
      );
    }
    if (options.signal?.aborted) throw cancelled();
    const root = await installRoot(unpacked, platform);
    if (root === null || !(await isWhole(root, release, platform))) {
      throw new BlenderInstallError("other", "The Blender download isn't the build Arcue expects.");
    }
    if (options.signal?.aborted) throw cancelled();
    await place(root, final, work, release, platform);
    await rm(partial, { force: true }).catch(() => undefined);
    return program;
  } catch (error) {
    if (error instanceof BlenderInstallError) throw error;
    throw fileProblem(error) ?? new BlenderInstallError("other", `Arcue couldn't set up Blender: ${errorText(error)}`);
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

function partialPath(folder: string, release: BlenderRelease, platform: BlenderPlatform): string {
  const { name, extension } = BLENDER_FILES[platform];
  return join(folder, `.download-blender-${release.version}-${name}${extension}`);
}

function cancelled(): BlenderInstallError {
  return new BlenderInstallError("cancelled", "The download stopped.");
}

/**
 * Downloads the file into `partial`, after the bytes a stopped download left there when blender.org can send the
 * rest, and checks the whole against its pinned SHA-256. A file that doesn't match is removed, so the next download
 * starts afresh.
 */
async function download(
  fetcher: BlenderFetch,
  file: BlenderFile,
  partial: string,
  options: BlenderInstallOptions,
): Promise<void> {
  if (options.signal?.aborted) throw cancelled();
  let start = (await stat(partial).catch(() => null))?.size ?? 0;
  if (start > file.bytes) {
    await rm(partial, { force: true });
    start = 0;
  }
  let hash = createHash("sha256");
  if (start > 0) {
    for await (const chunk of createReadStream(partial)) {
      if (options.signal?.aborted) throw cancelled();
      hash.update(chunk as Buffer);
    }
  }
  if (options.signal?.aborted) throw cancelled();
  let received = start;
  if (start < file.bytes) {
    const stall = new AbortController();
    const stop = () => stall.abort();
    const stallMs = options.stallMs ?? STALL_MS;
    options.signal?.addEventListener("abort", stop, { once: true });
    let timer = setTimeout(stop, stallMs);
    let handle: FileHandle | null = null;
    try {
      let response: Response;
      try {
        const headers: Record<string, string> = start > 0 ? { Range: `bytes=${start}-` } : {};
        response = await fetcher(file.url, { signal: stall.signal, headers });
      } catch (error) {
        if (options.signal?.aborted) throw cancelled();
        throw new BlenderInstallError("network", `Arcue couldn't reach blender.org: ${errorText(error)}`);
      }
      const resumes = start > 0 && response.status === 206 && rangeStart(response) === start;
      if (!resumes) {
        if (response.status === 416 || (start > 0 && response.status === 206)) {
          await response.body?.cancel().catch(() => undefined);
          await rm(partial, { force: true });
          throw new BlenderInstallError("network", "blender.org couldn't pick up the download. Try again.");
        }
        if (!response.ok || response.status !== 200) {
          await response.body?.cancel().catch(() => undefined);
          throw new BlenderInstallError("network", `blender.org answered ${response.status} for Blender.`);
        }
        const length = response.headers.get("content-length");
        if (start > 0 && length !== null && Number(length) !== file.bytes) {
          await response.body?.cancel().catch(() => undefined);
          throw new BlenderInstallError("network", "blender.org sent something other than Blender. Try again.");
        }
        start = 0;
        received = 0;
        hash = createHash("sha256");
      }
      if (!response.body) throw new BlenderInstallError("network", "blender.org sent no download.");
      try {
        handle = await open(partial, resumes ? "a" : "w");
      } catch (error) {
        throw fileProblem(error) ?? error;
      }
      let reported = 0;
      options.progress?.(received, file.bytes);
      try {
        for await (const chunk of response.body) {
          clearTimeout(timer);
          timer = setTimeout(stop, stallMs);
          const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
          received += bytes.length;
          if (received > file.bytes) {
            throw new BlenderInstallError("other", "The Blender download is larger than expected.");
          }
          hash.update(bytes);
          let offset = 0;
          while (offset < bytes.length) {
            const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset);
            offset += bytesWritten;
          }
          const now = Date.now();
          if (now - reported >= PROGRESS_MS) {
            reported = now;
            options.progress?.(received, file.bytes);
          }
        }
      } catch (error) {
        if (error instanceof BlenderInstallError) throw error;
        if (options.signal?.aborted) throw cancelled();
        const disk = fileProblem(error);
        if (disk) throw disk;
        const reason = stall.signal.aborted ? "It stopped receiving data." : errorText(error);
        throw new BlenderInstallError("network", `The Blender download stopped: ${reason}`);
      }
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", stop);
      await handle?.close();
    }
  }
  if (received !== file.bytes) throw new BlenderInstallError("network", "The Blender download stopped early.");
  if (hash.digest("hex") !== file.sha256) {
    await rm(partial, { force: true }).catch(() => undefined);
    throw new BlenderInstallError("other", "The Blender download didn't match the version Arcue expects.");
  }
  options.progress?.(file.bytes, file.bytes);
}

/** Where a partial response starts, from its Content-Range, or null without one. */
function rangeStart(response: Response): number | null {
  const start = Number(/^bytes (\d+)-/.exec(response.headers.get("content-range") ?? "")?.[1]);
  return Number.isSafeInteger(start) ? start : null;
}

/**
 * Unpacks with the tools the system has: `tar` for Linux's `.tar.xz`, Windows' own `tar.exe` for its `.zip`, and on
 * macOS `hdiutil` to open the disk image and `ditto` to copy Blender's app out of it.
 */
async function systemUnpack(
  archive: string,
  into: string,
  platform: BlenderPlatform,
  signal?: AbortSignal,
): Promise<void> {
  if (platform.startsWith("linux")) {
    await run("tar", ["-xJf", archive, "-C", into], { signal });
    return;
  }
  if (platform.startsWith("win32")) {
    const root = process.env.SystemRoot || process.env.windir || "C:\\Windows";
    await run(win32.join(root, "System32", "tar.exe"), ["-xf", archive, "-C", into], { signal });
    return;
  }
  const mount = join(into, ".mount");
  await mkdir(mount);
  try {
    await run("/usr/bin/hdiutil", ["attach", "-nobrowse", "-readonly", "-noautoopen", "-mountpoint", mount, archive], {
      input: "Y\n",
      signal,
    });
    await run("/usr/bin/ditto", [join(mount, "Blender.app"), join(into, "Blender.app")], { signal });
  } finally {
    await run("/usr/bin/hdiutil", ["detach", mount, "-force"]).catch(() => undefined);
    await rm(mount, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** The unpacked install's folder: the one folder the archive holds, or for macOS the folder with Blender's app. */
async function installRoot(unpacked: string, platform: BlenderPlatform): Promise<string | null> {
  if (platform.startsWith("darwin")) return unpacked;
  const entries = (await readdir(unpacked, { withFileTypes: true })).filter((entry) => !entry.name.startsWith("."));
  const [only] = entries;
  return entries.length === 1 && only?.isDirectory() ? join(unpacked, only.name) : null;
}

/** Moves the unpacked install into place. A whole one already there stays; a broken one is moved aside first. */
async function place(root: string, final: string, work: string, release: BlenderRelease, platform: BlenderPlatform) {
  if (await isWhole(final, release, platform)) return;
  const there = await stat(final).then(
    () => true,
    () => false,
  );
  if (there) await rename(final, join(work, "broken"));
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(root, final);
      return;
    } catch (error) {
      if (await isWhole(final, release, platform)) return;
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (attempt >= PLACE_ATTEMPTS || !BUSY.has(code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
    }
  }
}

/**
 * Whether an install folder holds the whole release: its program, and the version's folder with Blender's own files
 * beside it, or on macOS the app's Info.plist, as Arcue needs to tell it is Blender.
 */
async function isWhole(folder: string, release: BlenderRelease, platform: BlenderPlatform): Promise<boolean> {
  if (!(await isProgram(blenderProgramIn(folder, platform), platform))) return false;
  if (platform.startsWith("darwin")) return isFile(join(folder, "Blender.app", "Contents", "Info.plist"));
  const short = release.version.split(".").slice(0, 2).join(".");
  return (await isFolder(join(folder, short, "datafiles"))) || (await isFolder(join(folder, short, "scripts")));
}

async function isFile(path: string): Promise<boolean> {
  return stat(path).then(
    (info) => info.isFile(),
    () => false,
  );
}

async function isFolder(path: string): Promise<boolean> {
  return stat(path).then(
    (info) => info.isDirectory(),
    () => false,
  );
}

/** Whether a file is there that may run: on Windows any file, elsewhere one with permission to run. */
async function isProgram(path: string, platform: BlenderPlatform): Promise<boolean> {
  const file = await stat(path).then(
    (info) => info.isFile(),
    () => false,
  );
  if (!file || platform.startsWith("win32")) return file;
  return access(path, fsConstants.X_OK).then(
    () => true,
    () => false,
  );
}

/**
 * Runs a system tool at below-normal priority, with no window, and rejects with what it said when it fails. It ends the
 * tool when `signal` aborts or the tool takes too long.
 */
function run(
  command: string,
  args: readonly string[],
  options: { input?: string; signal?: AbortSignal | undefined } = {},
): Promise<void> {
  const { input, signal } = options;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(cancelled());
      return;
    }
    let child: ChildProcess;
    try {
      child = spawn(command, args, { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
    } catch (error) {
      reject(error);
      return;
    }
    let ended: Error | null = null;
    const end = (why: Error) => {
      ended ??= why;
      child.kill();
    };
    const onAbort = () => end(cancelled());
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => end(new Error(`${command} took too long.`)), UNPACK_MS);
    const settle = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    let said = "";
    child.once("spawn", () => {
      if (child.pid === undefined) return;
      try {
        setPriority(child.pid, osConstants.priority.PRIORITY_BELOW_NORMAL);
      } catch {
        // A system that refuses a lower priority runs it at normal priority.
      }
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input ?? "");
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (said.length < 4000) said += chunk;
    });
    child.once("error", (error) => {
      settle();
      reject(error);
    });
    child.once("close", (code) => {
      settle();
      if (ended !== null) reject(ended);
      else if (code === 0) resolve();
      else reject(new Error(said.trim().split("\n").at(-1) || `${command} ended with ${code}.`));
    });
  });
}

/** A plain reason for a failure of the disk rather than the network, such as a full disk, or null. */
function fileProblem(error: unknown): BlenderInstallError | null {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  const text = error instanceof Error ? error.message : "";
  if (code === "ENOSPC" || code === "EDQUOT" || /no space left/i.test(text)) {
    return new BlenderInstallError("other", "There isn't enough free disk space for Blender. It needs about 2 GB.");
  }
  if (code === "EACCES" || code === "EPERM" || code === "EROFS" || code === "ENOTDIR") {
    const path = (error as NodeJS.ErrnoException).path;
    return new BlenderInstallError("other", `Arcue can't write to its data folder${path ? `: ${path}` : ""}.`);
  }
  return null;
}

/**
 * Removes unpacking an Arcue left when it stopped midway, once nothing could still be writing it, and what stopped
 * downloads of other Blender versions left, as Arcue downloads only the one it pins.
 */
async function removeStale(folder: string, partial: string): Promise<void> {
  const names = await readdir(folder).catch(() => []);
  for (const name of names) {
    const path = join(folder, name);
    if (name.startsWith(".download-blender-") && path !== partial) {
      await rm(path, { force: true }).catch(() => undefined);
      continue;
    }
    if (!name.startsWith(".unpack-")) continue;
    const modified = await stat(path).then(
      (info) => info.mtimeMs,
      () => Date.now(),
    );
    if (Date.now() - modified > STALE_UNPACK_MS) {
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    const cause = error.cause instanceof Error ? ` (${error.cause.message})` : "";
    return `${error.message}${cause}`;
  }
  return String(error);
}
