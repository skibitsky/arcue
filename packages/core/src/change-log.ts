import { CHANGES_FORMAT, type Change, changeRecordSchema } from "@arcue/protocol";
import { joinPath } from "./paths";
import type { Platform } from "./platform";
import { checkReviewPath, type ReviewLocation } from "./review-store";
import type { ReviewWriter } from "./review-writer";

/** The folder in a review folder that keeps the model's change log. */
export const CHANGES_FOLDER = "changes";

/** How many changes one log file holds before the next starts a new file. A full file is never written again. */
export const CHANGES_PER_FILE = 64;

/** A page shows at least this many changes when the log has them, so a nearly empty newest file brings the one before. */
const PAGE_LEAST = 16;

const FILE_NAME = /^(\d{6,})\.jsonl$/;

/** One file of the log: the number of the change it starts with, and its lines, a change each. */
export interface LogFile {
  start: number;
  lines: string[];
}

export function changesFolder(location: ReviewLocation): string {
  return joinPath(location.folder, CHANGES_FOLDER);
}

function fileName(start: number): string {
  return `${String(start).padStart(6, "0")}.jsonl`;
}

/** The first change of each log file, ascending. Other files in the folder never count. */
export async function logFiles(platform: Platform, folder: string): Promise<number[]> {
  const stat = await platform.stat(folder);
  if (stat?.kind !== "directory") return [];
  return (await platform.list(folder))
    .flatMap((entry) => {
      const match = entry.kind === "file" ? FILE_NAME.exec(entry.name) : null;
      return match?.[1] === undefined ? [] : [Number(match[1])];
    })
    .sort((a, b) => a - b);
}

export async function readLogFile(platform: Platform, folder: string, start: number): Promise<LogFile> {
  const path = joinPath(folder, fileName(start));
  const stat = await platform.stat(path);
  if (stat?.kind !== "file") return { start, lines: [] };
  const text = await platform.readText(path);
  return { start, lines: text.split(/\r?\n/).filter((line) => line.trim() !== "") };
}

/**
 * The change a line records, or null for a line this build can't read in full: one in a newer `CHANGES_FORMAT`, which
 * may hold fields this build would drop, or one that is not a change it knows.
 */
export function parseChange(line: string): Change | null {
  try {
    const parsed = changeRecordSchema.safeParse(JSON.parse(line));
    if (!parsed.success) return null;
    const { format, ...change } = parsed.data;
    return (format ?? 1) > CHANGES_FORMAT ? null : change;
  } catch {
    return null;
  }
}

/** The line that records a change, in this build's format. */
function lineOf(change: Change): string {
  return JSON.stringify({ format: CHANGES_FORMAT, ...change });
}

function changesOf(file: LogFile): Change[] {
  return file.lines.flatMap((line) => {
    const change = parseChange(line);
    return change ? [change] : [];
  });
}

/** The newest change the log records that this build can read, and the newest file, null when the log is empty. */
export async function latestChange(
  platform: Platform,
  folder: string,
): Promise<{ change: Change | null; newest: LogFile | null }> {
  const starts = await logFiles(platform, folder);
  let newest: LogFile | null = null;
  for (let index = starts.length - 1; index >= 0; index--) {
    const start = starts[index];
    if (start === undefined) continue;
    const file = await readLogFile(platform, folder, start);
    newest ??= file;
    const change = changesOf(file).at(-1);
    if (change) return { change, newest };
  }
  return { change: null, newest };
}

/** The first change the log records that this build can read: the original, unless its record is gone. */
export async function firstChange(platform: Platform, folder: string): Promise<Change | null> {
  for (const start of await logFiles(platform, folder)) {
    const change = changesOf(await readLogFile(platform, folder, start))[0];
    if (change) return change;
  }
  return null;
}

/**
 * Writes a change into the log: "append" adds it, in a new file once the newest is full; "replace" puts it in place of
 * the newest line, which must record the same change in a format this build reads; "drop" removes the newest line,
 * which must record it. Only the newest file is ever written. Returns what undoes the write inside the same lock.
 */
export async function writeChange(
  platform: Platform,
  writer: ReviewWriter,
  change: Change,
  mode: "append" | "replace" | "drop",
): Promise<() => Promise<void>> {
  const folder = changesFolder(writer.location);
  await checkReviewPath(platform, writer.location, folder);
  const starts = await logFiles(platform, folder);
  const last = starts.at(-1);
  const newest = last === undefined ? null : await readLogFile(platform, folder, last);
  const line = lineOf(change);
  let file: LogFile;
  if (mode === "append") {
    file =
      newest === null
        ? { start: 0, lines: [line] }
        : newest.lines.length >= CHANGES_PER_FILE
          ? { start: newest.start + newest.lines.length, lines: [line] }
          : { start: newest.start, lines: [...newest.lines, line] };
  } else {
    const previous = newest?.lines.at(-1);
    if (!newest || previous === undefined || parseChange(previous)?.id !== change.id) {
      throw new Error(`The newest change in ${folder} is not ${change.id}.`);
    }
    file = {
      start: newest.start,
      lines: mode === "replace" ? [...newest.lines.slice(0, -1), line] : newest.lines.slice(0, -1),
    };
  }
  const path = joinPath(folder, fileName(file.start));
  const before = newest !== null && newest.start === file.start ? newest : null;
  const save = (value: LogFile | null) =>
    value?.lines.length ? writer.files.write(path, `${value.lines.join("\n")}\n`) : writer.files.remove(path);
  await save(file);
  return () => save(before);
}

/**
 * A page of the log, newest first: the newest file before the cursor, and the file before it too when the page would
 * hold fewer than a few changes. `earlier` is the cursor of the page before it, or null at the start of the log.
 * `previous` is the change just before the page, which tells what the page's oldest change started from.
 */
export async function changesPage(
  platform: Platform,
  folder: string,
  before: number | null,
): Promise<{ changes: Change[]; earlier: number | null; previous: Change | null }> {
  const starts = (await logFiles(platform, folder)).filter((start) => before === null || start < before);
  const changes: Change[] = [];
  let index = starts.length - 1;
  while (index >= 0 && (changes.length === 0 || changes.length < PAGE_LEAST)) {
    const start = starts[index];
    index--;
    if (start === undefined) continue;
    changes.unshift(...changesOf(await readLogFile(platform, folder, start)));
  }
  const earlierStart = index >= 0 ? starts[index + 1] : undefined;
  let previous: Change | null = null;
  if (index >= 0) {
    const start = starts[index];
    if (start !== undefined) previous = changesOf(await readLogFile(platform, folder, start)).at(-1) ?? null;
  }
  return { changes: changes.reverse(), earlier: earlierStart ?? null, previous };
}

/**
 * What a collection of copies needs of a line: the version it ends at and the objects it names. A line this build
 * can't read, as one a newer Arcue wrote, ends at no version it knows and keeps every object it mentions.
 */
export interface LogRecord {
  to: string | null;
  objects: string[];
}

const OBJECT_MENTION = /[0-9a-f]{64}/g;

export function recordOf(line: string): LogRecord {
  const change = parseChange(line);
  if (change) return { to: change.to, objects: change.files.map((file) => file.sha256) };
  return { to: null, objects: line.match(OBJECT_MENTION) ?? [] };
}

/** Every line of the log as a collection reads it, newest first. */
export async function* recordsNewestFirst(platform: Platform, folder: string): AsyncGenerator<LogRecord> {
  const starts = await logFiles(platform, folder);
  for (let index = starts.length - 1; index >= 0; index--) {
    const start = starts[index];
    if (start === undefined) continue;
    const { lines } = await readLogFile(platform, folder, start);
    for (let at = lines.length - 1; at >= 0; at--) {
      const line = lines[at];
      if (line !== undefined) yield recordOf(line);
    }
  }
}

/** Every change of the log, newest first, a file at a time, for as long as the caller goes on. */
export async function* changesNewestFirst(platform: Platform, folder: string): AsyncGenerator<Change> {
  const starts = await logFiles(platform, folder);
  for (let index = starts.length - 1; index >= 0; index--) {
    const start = starts[index];
    if (start === undefined) continue;
    const changes = changesOf(await readLogFile(platform, folder, start));
    for (let at = changes.length - 1; at >= 0; at--) {
      const change = changes[at];
      if (change) yield change;
    }
  }
}
