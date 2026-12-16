import { ArcueError } from "@arcue/protocol";
import { CHANGES_FOLDER, firstChange, logFiles, recordsNewestFirst } from "./change-log";
import { insideWithoutLinks } from "./links";
import { joinPath } from "./paths";
import type { Platform } from "./platform";
import type { ReviewLocation } from "./review-store";
import { ARCUE_FOLDER, OBJECTS_FOLDER } from "./review-store";
import type { ReviewWriter } from "./review-writer";

/** How old an object must be before a collection may remove it, so one written for a change not yet recorded stays. */
export const OBJECT_GRACE_MS = 60 * 60 * 1000;

const OBJECT_NAME = /^[0-9a-f]{64}$/;

/** A copy that a write left behind when it stopped half way, which no log names. */
const LEFT_BEHIND = /^\.[0-9a-f]{64}\..+\.tmp$/;

/** The folders inside a review folder that never hold other review folders. */
const REVIEW_PARTS = new Set(["chat", CHANGES_FOLDER, "rounds", "screenshots"]);

/**
 * Where copies of the files of earlier versions go, named by their SHA-256: `.arcue/objects` in the repository, or
 * `objects` in app data for models outside any repository. One folder serves every model under the same reviews root.
 */
export function objectsFolder(platform: Platform, location: ReviewLocation): string {
  return location.workspaceRoot === null
    ? joinPath(platform.appDataDir, OBJECTS_FOLDER)
    : joinPath(location.workspaceRoot, ARCUE_FOLDER, OBJECTS_FOLDER);
}

/**
 * The objects folder where Arcue keeps copies, or null where it keeps none: on a platform that forgets its files when
 * the host stops, and where the folder, or one above it, is a link, which Arcue neither writes through nor collects.
 */
export async function copiesFolder(platform: Platform, location: ReviewLocation): Promise<string | null> {
  if (platform.transient) return null;
  const folder = objectsFolder(platform, location);
  return (await insideWithoutLinks(platform, location.workspaceRoot ?? platform.appDataDir, folder)) ? folder : null;
}

export async function sha256Of(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** How many versions of each model to keep besides the original, and how much space they may take, in bytes. */
export interface KeepLimits {
  versions: number;
  bytes: number;
}

/**
 * The objects a model's change log keeps: the files of its newest versions, newest first, while they stay within the
 * limits, and of its original. The newest version is kept whatever its size. A version whose files are all kept already
 * counts against neither limit. Every object a line this build can't read mentions is kept too.
 */
export async function keptObjects(
  platform: Platform,
  changes: string,
  limits: KeepLimits,
  size: (sha256: string) => number,
): Promise<Set<string>> {
  const kept = new Set<string>();
  const versions = new Set<string>();
  let bytes = 0;
  let full = false;
  for await (const record of recordsNewestFirst(platform, changes)) {
    if (record.to === null) {
      for (const sha256 of record.objects) kept.add(sha256);
      continue;
    }
    if (full || versions.has(record.to)) continue;
    const added = [...new Set(record.objects)].filter((sha256) => !kept.has(sha256));
    const more = added.reduce((total, sha256) => total + size(sha256), 0);
    if (versions.size > 0 && (versions.size >= limits.versions || bytes + more > limits.bytes)) {
      full = true;
      continue;
    }
    versions.add(record.to);
    bytes += more;
    for (const sha256 of added) kept.add(sha256);
  }
  const original = await firstChange(platform, changes);
  if (original) for (const file of original.files) kept.add(file.sha256);
  return kept;
}

/**
 * The change logs under a reviews root: each review folder's `changes` folder that holds a log. A folder that can't be
 * listed rejects, other than one that is gone, so a collection never misses the logs inside it.
 */
export async function changeLogsUnder(platform: Platform, root: string): Promise<string[]> {
  const logs: string[] = [];
  const visit = async (folder: string): Promise<void> => {
    const entries = await platform.list(folder).catch((error: unknown) => {
      if (error instanceof ArcueError && error.code === "not-found") return [];
      throw error;
    });
    const review = entries.some((entry) => entry.kind === "file" && entry.name === "review.json");
    for (const entry of entries) {
      if (entry.kind !== "directory") continue;
      const path = joinPath(folder, entry.name);
      if (review && entry.name === CHANGES_FOLDER) {
        if ((await logFiles(platform, path)).length > 0) logs.push(path);
      } else if (!review || !REVIEW_PARTS.has(entry.name)) {
        await visit(path);
      }
    }
  };
  await visit(root);
  return logs;
}

/**
 * Removes the objects no change log under the reviews root keeps, once they are older than `OBJECT_GRACE_MS`. The
 * caller holds the root's reviews lock. Returns how many it removed. A log it can't read rejects, and removes nothing.
 */
export async function collectObjects(platform: Platform, writer: ReviewWriter, limits: KeepLimits): Promise<number> {
  const location = writer.location;
  const folder = await copiesFolder(platform, location);
  if (folder === null || (await platform.stat(folder))?.kind !== "directory") return 0;
  const sizes = new Map<string, number>();
  const objects: string[] = [];
  const leftBehind: string[] = [];
  for (const entry of await platform.list(folder)) {
    if (entry.kind !== "file") continue;
    if (OBJECT_NAME.test(entry.name)) objects.push(entry.name);
    else if (LEFT_BEHIND.test(entry.name)) leftBehind.push(entry.name);
  }
  const size = (sha256: string) => sizes.get(sha256) ?? 0;
  for (const name of objects) sizes.set(name, (await platform.stat(joinPath(folder, name)))?.size ?? 0);
  const kept = new Set<string>();
  for (const log of await changeLogsUnder(platform, location.root)) {
    for (const sha256 of await keptObjects(platform, log, limits, size)) kept.add(sha256);
  }
  const now = platform.clock.now();
  let removed = 0;
  for (const name of [...objects, ...leftBehind]) {
    if (kept.has(name)) continue;
    const path = joinPath(folder, name);
    const stat = await platform.stat(path);
    if (stat?.kind !== "file" || now - stat.modifiedMs < OBJECT_GRACE_MS) continue;
    await writer.removeObject(name);
    removed++;
  }
  return removed;
}
