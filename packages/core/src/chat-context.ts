import type { ViewState } from "@arcue/protocol";
import { type SceneDescription, viewLabel, visibleMeshes } from "@arcue/scene";
import { findClip, meshesOf } from "./scene-lookup";

const LISTED = 40;
/** Bones get a longer list: an agent needs the whole rig to name a part of it. */
const LISTED_BONES = 200;
/** How long a name from the model file may be as the agent reads it. */
const NAME_CHARS = 80;

/** A few lines on the model for the agent, so it need not read the file to learn its parts and clips. */
export function describeModel(scene: SceneDescription): string {
  const meshes = meshesOf(scene);
  const shown = [...visibleMeshes(scene.parts)];
  const triangles = shown.reduce((sum, index) => sum + (scene.meshes[index]?.indices.length ?? 0) / 3, 0);
  const levels = Math.max(1, ...scene.parts.map((part) => part.levels.length));
  const lods = levels > 1 ? ` at LOD 0 of ${levels} levels of detail` : "";
  const bones = scene.nodes.filter((node) => node.kind === "bone").map((node) => node.name);
  const materials = [...new Set(scene.materials.map((material) => material.name))];
  const height = scene.bounds.max[1] - scene.bounds.min[1];
  const tall = Number.isFinite(height) && height > 0 ? `, and stands ${height.toFixed(2)} m tall` : "";
  const lines = [
    `The model has ${count(meshes.length, "mesh", "meshes")}, ${count(triangles, "triangle")}${lods} and ${count(bones.length, "bone")}${tall}.`,
  ];
  if (meshes.length > 0) lines.push(`Meshes: ${listed(meshes.map(({ name }) => name))}.`);
  if (bones.length > 0) lines.push(`Bones, parents first: ${listed(bones, LISTED_BONES)}.`);
  if (materials.length > 0) lines.push(`Materials: ${listed(materials)}.`);
  if (scene.clips.length > 0) {
    const frames = (index: number) => ` (frames 0–${Math.max(0, (scene.clips[index]?.frameCount ?? 1) - 1)})`;
    lines.push(
      `Clips: ${listed(
        scene.clips.map((clip) => clip.displayName),
        LISTED,
        frames,
      )}.`,
    );
  }
  return lines.join("\n");
}

/** What the person looks at, for a message that carries no pinned comments. Null before the window reported it. */
export function describeView(scene: SceneDescription | null, view: ViewState | null): string | null {
  if (view === null || view.unseen) return null;
  const clip = scene && view.clip !== null ? findClip(scene, view.clip) : null;
  const time = clip ? `clip ${quotedName(clip.displayName)} at frame ${view.frame}` : "the rest pose";
  const camera = viewLabel(view.camera.position, view.camera.target, view.camera.projection);
  const shown = [
    view.display.mode === "lit" ? null : `in ${view.display.mode}`,
    view.display.skeleton ? "with the skeleton shown" : null,
  ].filter((part) => part !== null);
  return `The person is looking at ${time}, from the ${camera}${shown.length > 0 ? `, ${shown.join(" ")}` : ""}.`;
}

function count(value: number, one: string, many = `${one}s`): string {
  return `${value.toLocaleString("en-US")} ${value === 1 ? one : many}`;
}

/**
 * A name from the model file as the agent reads it: in quotes, on one line, without control characters and at most
 * `NAME_CHARS` long, so that a file can only name its parts, never add lines of its own to what Arcue says.
 */
export function quotedName(name: string): string {
  return JSON.stringify(oneLine(name, NAME_CHARS));
}

/** Text on one line, without control or formatting characters, shortened to `limit` characters. */
export function oneLine(text: string, limit: number): string {
  const characters = [...text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim()];
  return characters.length > limit ? `${characters.slice(0, limit - 1).join("")}…` : characters.join("");
}

/** The names in quotes, each followed by what `after` says of it, up to `limit` of them. */
function listed(names: readonly string[], limit = LISTED, after: (index: number) => string = () => ""): string {
  const shown = names
    .slice(0, limit)
    .map((name, index) => `${quotedName(name)}${after(index)}`)
    .join(", ");
  return names.length > limit ? `${shown} and ${names.length - limit} more` : shown;
}
