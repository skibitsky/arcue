import type { ViewState } from "@arcue/protocol";
import { type SceneDescription, viewLabel, visibleMeshes } from "@arcue/scene";
import { findClip, meshesOf } from "./scene-lookup";

const LISTED = 40;
/** Bones get a longer list: an agent needs the whole rig to name a part of it. */
const LISTED_BONES = 200;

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
  if (meshes.length > 0) lines.push(`Meshes: ${listed(meshes.map(({ name }) => `"${name}"`))}.`);
  if (bones.length > 0)
    lines.push(
      `Bones, parents first: ${listed(
        bones.map((name) => `"${name}"`),
        LISTED_BONES,
      )}.`,
    );
  if (materials.length > 0) lines.push(`Materials: ${listed(materials.map((name) => `"${name}"`))}.`);
  if (scene.clips.length > 0) {
    const clips = scene.clips.map((clip) => `"${clip.displayName}" (frames 0–${Math.max(0, clip.frameCount - 1)})`);
    lines.push(`Clips: ${listed(clips)}.`);
  }
  return lines.join("\n");
}

/** What the person looks at, for a message that carries no pinned comments. Null before the window reported it. */
export function describeView(scene: SceneDescription | null, view: ViewState | null): string | null {
  if (view === null) return null;
  const clip = scene && view.clip !== null ? findClip(scene, view.clip) : null;
  const time = clip ? `clip "${clip.displayName}" at frame ${view.frame}` : "the rest pose";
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

function listed(names: readonly string[], limit = LISTED): string {
  const shown = names.slice(0, limit).join(", ");
  return names.length > limit ? `${shown} and ${names.length - limit} more` : shown;
}
