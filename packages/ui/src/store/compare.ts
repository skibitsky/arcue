import type { ChangeCause, ChangeEntry, ReviewFile } from "@arcue/protocol";
import { formatClock, plural } from "../format";

/**
 * When a version's file was exported: the time the core read when it last loaded the version, in the summary's
 * `exportedAt`, else the one the review recorded first, or null.
 */
export function versionExportedAt(
  id: string,
  exportedAt: Readonly<Record<string, string>> | undefined,
  review: ReviewFile | null,
): string | null {
  return exportedAt?.[id] ?? review?.versions.find((version) => version.id === id)?.fileModifiedAt ?? null;
}

/**
 * What the compare menu and captions call each version: the time its file was exported, as `versionExportedAt` gives
 * it, with seconds where two share a minute, or the start of its id when the time is not known.
 */
export function versionNames(
  ids: readonly string[],
  exportedAt: Readonly<Record<string, string>> | undefined,
  review: ReviewFile | null,
): Map<string, string> {
  const choices = ids.map((id) => {
    const time = versionExportedAt(id, exportedAt, review);
    if (!time) return [id.slice(0, 7)];
    const date = new Date(time);
    const seconds = formatClock(date, true);
    return [formatClock(date), seconds, `${seconds} ${id.slice(0, 7)}`];
  });
  return new Map(
    ids.map((id, index) => {
      const own = choices[index] ?? [id];
      const name =
        own.find(
          (label, level) => !choices.some((other, at) => at !== index && (other[level] ?? other.at(-1)) === label),
        ) ?? id;
      return [id, name];
    }),
  );
}

/** What the history and the compare picker call a change: the message that asked for it, or where it came from. */
export function changeTitle(cause: ChangeCause): string {
  switch (cause.kind) {
    case "opened":
      return "Original";
    case "outside":
      return "Edited outside Arcue";
    case "arcue":
      return "Changed in Arcue";
    case "chat": {
      const line = cause.text
        .split("\n")
        .map((part) => part.trim())
        .find((part) => part !== "");
      if (line) return line;
      return cause.comments.length > 0 ? plural(cause.comments.length, "comment") : "Chat";
    }
  }
}

/**
 * The version to compare the one on screen with first: the one before its latest change, else the newest earlier
 * version Arcue can show, else one it still holds from this run, or null.
 */
export function previousVersion(
  entries: readonly ChangeEntry[],
  shown: string | null,
  held: readonly string[],
): string | null {
  if (shown === null) return null;
  const latest = entries.find((entry) => entry.to === shown);
  const from = latest?.from ?? null;
  if (from !== null && from !== shown && (latest?.shows.from || held.includes(from))) return from;
  for (const entry of entries) if (entry.to !== shown && (entry.shows.to || held.includes(entry.to))) return entry.to;
  return held.find((version) => version !== shown) ?? null;
}

export interface VersionChoice {
  version: string;
  /** The change that made the version, or how it is known when no change records it. */
  title: string;
  /** When the version was made, or null. */
  at: string | null;
  /** Whether Arcue can still show it. */
  available: boolean;
}

/**
 * The versions the one on screen can be compared with, newest first: each version the changes read so far made, named
 * after its newest change, then the versions Arcue holds that no change names, by export time.
 */
export function versionChoices(
  entries: readonly ChangeEntry[],
  shown: string | null,
  held: readonly string[],
  compared: string | null,
  exportedAt: Readonly<Record<string, string>> | undefined,
  review: ReviewFile | null,
): VersionChoice[] {
  const choices: VersionChoice[] = [];
  const seen = new Set<string>(shown === null ? [] : [shown]);
  for (const entry of entries) {
    if (seen.has(entry.to)) continue;
    seen.add(entry.to);
    choices.push({
      version: entry.to,
      title: changeTitle(entry.cause),
      at: entry.at,
      available: entry.shows.to || held.includes(entry.to),
    });
  }
  const rest = [...held, ...(compared === null ? [] : [compared])].filter((version) => !seen.has(version));
  const names = versionNames([...new Set(rest)], exportedAt, review);
  for (const [version, name] of names) {
    choices.push({
      version,
      title: `Exported ${name}`,
      at: versionExportedAt(version, exportedAt, review),
      available: true,
    });
  }
  return choices;
}

/** What a caption calls the version on one side of a comparison. */
export function versionTitle(
  version: string,
  entries: readonly ChangeEntry[],
  exportedAt: Readonly<Record<string, string>> | undefined,
  review: ReviewFile | null,
): string {
  const entry = entries.find((candidate) => candidate.to === version);
  if (entry) return changeTitle(entry.cause);
  return `Exported ${versionNames([version], exportedAt, review).get(version) ?? version.slice(0, 7)}`;
}
