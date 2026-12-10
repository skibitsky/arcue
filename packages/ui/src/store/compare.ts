import type { QueryOutput, ReviewFile } from "@arcue/protocol";
import { formatClock, formatDistance, plural } from "../format";

/**
 * What the compare menu and captions call each version: the time its file was exported, with seconds where two share
 * a minute, or the start of its id when the review has no record of it.
 */
export function versionNames(ids: readonly string[], review: ReviewFile | null): Map<string, string> {
  const choices = ids.map((id) => {
    const time = review?.versions.find((version) => version.id === id)?.fileModifiedAt;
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

/** "Body moved up to 3.1 cm · Cape added", "2 meshes moved up to 4.0 mm", or "Nothing moved". */
export function diffSummary(diff: QueryOutput<"scene.diff">): string {
  const moved = diff.meshes.filter((mesh) => mesh.change === "moved" || (mesh.change === "remeshed" && mesh.moved > 0));
  const remeshed = diff.meshes.filter((mesh) => mesh.change === "remeshed" && mesh.moved === 0);
  const added = diff.meshes.filter((mesh) => mesh.change === "added");
  const removed = diff.meshes.filter((mesh) => mesh.change === "removed");
  const parts: string[] = [];
  if (moved.length > 0) {
    const farthest = Math.max(...moved.map((mesh) => mesh.maxDistance));
    parts.push(`${meshesNamed(moved)} moved up to ${formatDistance(farthest)}`);
  }
  if (remeshed.length > 0) parts.push(`${meshesNamed(remeshed)} remeshed`);
  if (added.length > 0) parts.push(`${meshesNamed(added)} added`);
  if (removed.length > 0) parts.push(`${meshesNamed(removed)} removed`);
  return parts.length === 0 ? "Nothing moved" : parts.join(" · ");
}

function meshesNamed(meshes: readonly { mesh: string }[]): string {
  const [only] = meshes;
  if (meshes.length === 1 && only) return only.mesh.slice(only.mesh.lastIndexOf("/") + 1);
  return plural(meshes.length, "mesh", "meshes");
}
