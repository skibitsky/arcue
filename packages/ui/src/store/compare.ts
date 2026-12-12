import type { ReviewFile } from "@arcue/protocol";
import { formatClock } from "../format";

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

/** The latest round sent at a version, or null. */
export function roundAt(id: string, review: ReviewFile | null): number | null {
  const rounds = review?.rounds.filter((round) => round.version === id) ?? [];
  return rounds.length === 0 ? null : Math.max(...rounds.map((round) => round.number));
}
