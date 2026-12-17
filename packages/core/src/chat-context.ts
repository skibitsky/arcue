import type { Change, ComparisonStart, ViewState } from "@arcue/protocol";
import { type SceneDescription, skeletonNodes, viewLabel, visibleMeshes } from "@arcue/scene";
import { z } from "zod";
import { type RigType, rigType } from "./rig-type";
import { findClip, meshesOf } from "./scene-lookup";

const LISTED = 40;
/** Bones get a longer list: an agent needs the whole rig to name a part of it. */
const LISTED_BONES = 200;
/** How long a name from the model file may be as the agent reads it. */
const NAME_CHARS = 80;
/** How much of a model's path the agent reads. */
const PATH_CHARS = 1_000;
/** Who wrote a model's look, as the agent hears it. */
const LOOK_AUTHOR = "another model described it from screenshots";
/** How much of a model's look the agent reads. */
const LOOK_CHARS = 1_000;

const namesSchema = z.object({ count: z.number().int().nonnegative(), names: z.array(z.string()) });

/**
 * What Arcue tells an agent about a model, read from the loaded scene and its review: the facts a chat compares with
 * those of the version it told the agent of before, to tell it only what changed.
 */
export const modelFactsSchema = z.object({
  /** The height at rest in meters, rounded to centimeters; null when the model has no size. */
  height: z.number().nullable(),
  meshes: namesSchema,
  /** The triangles the default view draws. */
  triangles: z.number().int().nonnegative(),
  /** How many levels of detail its parts have; 1 without any. */
  lods: z.number().int().positive(),
  materials: namesSchema,
  textures: namesSchema,
  /** The bones, parents first. */
  bones: namesSchema,
  rig: z.enum(["humanoid", "four-legged", "other"]).nullable(),
  clips: z.object({
    count: z.number().int().nonnegative(),
    list: z.array(z.object({ name: z.string(), frames: z.number().int().nonnegative() })),
  }),
  /** The other files the model's composition loads, relative to its folder. */
  files: namesSchema,
  /** The comments sent in earlier rounds that are not resolved. */
  openComments: z.number().int().nonnegative(),
  /** A few sentences on what the model depicts, once Arcue has them. */
  look: z.string().nullable(),
});

export type ModelFacts = z.output<typeof modelFactsSchema>;

/** The facts the scene alone gives, which stay the same for a version. */
export type SceneFacts = Omit<ModelFacts, "files" | "openComments" | "look">;

const factsOfScene = new WeakMap<SceneDescription, SceneFacts>();

/** The facts of a loaded scene, so an agent need not read the file to learn its parts, rig and clips. */
export function sceneFacts(scene: SceneDescription): SceneFacts {
  let facts = factsOfScene.get(scene);
  if (facts === undefined) {
    facts = readFacts(scene);
    factsOfScene.set(scene, facts);
  }
  return facts;
}

function readFacts(scene: SceneDescription): SceneFacts {
  const meshes = meshesOf(scene).map(({ name }) => name);
  const triangles = [...visibleMeshes(scene.parts)].reduce(
    (sum, index) => sum + (scene.meshes[index]?.indices.length ?? 0) / 3,
    0,
  );
  const bones = skeletonNodes(scene);
  const height = scene.bounds.max[1] - scene.bounds.min[1];
  return {
    height: Number.isFinite(height) && height > 0 ? Math.round(height * 100) / 100 : null,
    meshes: names(meshes),
    triangles,
    lods: Math.max(1, ...scene.parts.map((part) => part.levels.length)),
    materials: names([...new Set(scene.materials.map((material) => material.name))]),
    textures: names([...new Set(scene.textures.map((texture) => texture.name))]),
    bones: names(
      bones.map((index) => scene.nodes[index]?.name ?? ""),
      LISTED_BONES,
    ),
    rig: rigType(scene.nodes, bones),
    clips: {
      count: scene.clips.length,
      list: scene.clips
        .slice(0, LISTED)
        .map((clip) => ({ name: clip.displayName, frames: Math.max(1, clip.frameCount) })),
    },
  };
}

/** The facts as lines for an agent that hasn't had them, after a line that names the model. */
export function describeFacts(name: string, facts: ModelFacts): string {
  const tall = facts.height === null ? "" : `, and stands ${facts.height.toFixed(2)} m tall`;
  const lods = facts.lods > 1 ? ` at LOD 0 of ${facts.lods} levels of detail` : "";
  const lines = [
    `${quotedName(name)}, as its file describes it:`,
    `The model has ${count(facts.meshes.count, "mesh", "meshes")}, ${count(facts.triangles, "triangle")}${lods} and ${count(facts.bones.count, "bone")}${tall}.`,
  ];
  if (facts.meshes.count > 0) lines.push(`Meshes: ${listed(facts.meshes)}.`);
  if (facts.bones.count > 0) lines.push(`Bones, parents first: ${listed(facts.bones)}.`);
  if (facts.rig !== null) lines.push(`Its rig is ${rigName(facts.rig)}.`);
  if (facts.materials.count > 0) lines.push(`Materials: ${listed(facts.materials)}.`);
  if (facts.textures.count > 0) lines.push(`Textures: ${listed(facts.textures)}.`);
  if (facts.clips.count > 0) lines.push(`Clips: ${clipList(facts)}.`);
  if (facts.files.count > 0) lines.push(`Its composition also loads ${listed(facts.files)}.`);
  if (facts.openComments > 0) {
    lines.push(
      `${count(facts.openComments, "comment")} sent before ${facts.openComments === 1 ? "is" : "are"} not resolved.`,
    );
  }
  if (facts.look !== null) lines.push(`How it looks, as ${LOOK_AUTHOR}: ${quotedLook(facts.look)}`);
  return lines.join("\n");
}

/** A model's look for an agent that heard of the model before it had one. */
export function describeLook(name: string, look: string): string {
  return `How ${quotedName(name)} looks, as ${LOOK_AUTHOR}: ${quotedLook(look)}`;
}

/** One line for each fact that differs between two versions of a model, empty when none does. */
export function describeChanges(before: ModelFacts, after: ModelFacts): string[] {
  const lines: string[] = [];
  if (before.height !== after.height) {
    lines.push(`Height: ${meters(after.height)} (was ${meters(before.height)}).`);
  }
  const named = (label: string, a: ModelFacts["meshes"], b: ModelFacts["meshes"]) => {
    const line = namesChange(a, b);
    if (line !== null) lines.push(`${label}: ${line}.`);
  };
  named("Meshes", before.meshes, after.meshes);
  if (before.triangles !== after.triangles) {
    lines.push(`Triangles: ${number(after.triangles)} (was ${number(before.triangles)}).`);
  }
  if (before.lods !== after.lods) lines.push(`Levels of detail: ${after.lods} (was ${before.lods}).`);
  named("Bones", before.bones, after.bones);
  if (before.rig !== after.rig) {
    lines.push(`Its rig is ${rigName(after.rig)} now (was ${rigName(before.rig)}).`);
  }
  named("Materials", before.materials, after.materials);
  named("Textures", before.textures, after.textures);
  const clips = clipsChange(before.clips, after.clips);
  if (clips !== null) lines.push(`Clips: ${clips}.`);
  named("Other files its composition loads", before.files, after.files);
  if (before.openComments !== after.openComments) {
    lines.push(`Comments sent before and not resolved: ${after.openComments} (was ${before.openComments}).`);
  }
  if (before.look !== null && after.look !== null && after.look !== before.look) {
    lines.push(`How it looks now, as ${LOOK_AUTHOR}: ${quotedLook(after.look)}`);
  }
  return lines;
}

/** The model on screen and what the person looks at, for each message. */
export function describeScreen(
  model: { name: string; path: string; version: string | null },
  scene: SceneDescription | null,
  view: ViewState | null,
  sent?: ComparisonStart,
): string {
  const starting = sent?.version ?? model.version;
  const version = starting === null ? "" : `, version ${starting.slice(0, 7)}`;
  const shown = `The person is looking at ${quotedName(model.name)} (${quotedPath(model.path)})${version}`;
  const seen = describeView(
    scene,
    sent ? { ...sent, display: view?.display ?? { mode: "lit", skeleton: false } } : view,
  );
  const current =
    starting !== model.version && model.version !== null
      ? ` The model has changed since they sent this. The latest version is ${model.version.slice(0, 7)}.`
      : "";
  return (seen === null ? `${shown}.` : `${shown}: ${seen}.`) + current;
}

/** The clip, frame and camera the person looks at, and how the model is drawn when it isn't the default; null before the window reported them. */
export function describeView(
  scene: SceneDescription | null,
  view: Pick<ViewState, "camera" | "clip" | "frame" | "display" | "unseen"> | null,
): string | null {
  if (view === null || view.unseen) return null;
  const clip = scene && view.clip !== null ? findClip(scene, view.clip) : null;
  const time = view.clip
    ? `clip ${quotedName(clip?.displayName ?? view.clip)} at frame ${view.frame}`
    : "the rest pose";
  const camera = viewLabel(view.camera.position, view.camera.target, view.camera.projection);
  const shown = [
    view.display.mode === "lit" ? null : `in ${view.display.mode}`,
    view.display.skeleton ? "with the skeleton shown" : null,
  ].filter((part) => part !== null);
  return `${time}, from the ${camera}${shown.length > 0 ? `, ${shown.join(" ")}` : ""}`;
}

/**
 * What made a model's changes, oldest first, as its change log says, in a line for the agent of the chat `chatId`; null
 * when it says nothing.
 */
export function describeHistory(changes: readonly Change[], chatId: string): string | null {
  const parts: string[] = [];
  for (const { cause } of changes) {
    let part: string | null;
    if (cause.kind === "outside") part = "outside Arcue, as by an export";
    else if (cause.kind === "arcue") part = "by the person in Arcue, who changed its composition";
    else if (cause.kind === "chat" && cause.chat === chatId) {
      part = cause.text.trim() === "" ? "by you" : `by you, for their message ${quotedName(cause.text)}`;
    } else if (cause.kind === "chat") part = "by another chat's agent";
    else part = null;
    if (part !== null && parts.at(-1) !== part) parts.push(part);
  }
  return parts.length === 0 ? null : `It was changed ${parts.join(", then ")}.`;
}

/** The models open in other tabs than the one the person looks at, by name and path, or that none is. */
export function describeOpen(models: readonly { name: string; path: string }[]): string {
  if (models.length === 0) return "No model is open in another tab.";
  const listed = models.map(({ name, path }) => `${quotedName(name)} (${quotedPath(path)})`);
  return `Open in other tabs: ${listed.join(", ")}.`;
}

/**
 * A name from the model file as the agent reads it: a JSON string on one line, without control characters, at most
 * `NAME_CHARS` long and with `<` and `>` escaped, so that a file can only name its parts, never add lines of its own to
 * what Arcue says or close its tags.
 */
export function quotedName(name: string): string {
  return quoted(name, NAME_CHARS);
}

/** A file's path as the agent reads it, quoted as a name is. */
export function quotedPath(path: string): string {
  return quoted(path, PATH_CHARS);
}

function quotedLook(look: string): string {
  return quoted(look, LOOK_CHARS);
}

function quoted(text: string, limit: number): string {
  return JSON.stringify(oneLine(text, limit)).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
}

/** Text on one line, without control or formatting characters, shortened to `limit` characters. */
export function oneLine(text: string, limit: number): string {
  const characters = [...text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim()];
  return characters.length > limit ? `${characters.slice(0, limit - 1).join("")}…` : characters.join("");
}

/** The names a fact keeps: all of them up to `limit`, and how many there are. */
export function names(all: readonly string[], limit = LISTED): ModelFacts["meshes"] {
  return { count: all.length, names: all.slice(0, limit) };
}

function count(value: number, one: string, many = `${one}s`): string {
  return `${number(value)} ${value === 1 ? one : many}`;
}

function number(value: number): string {
  return value.toLocaleString("en-US");
}

function meters(height: number | null): string {
  return height === null ? "none" : `${height.toFixed(2)} m`;
}

function rigName(rig: RigType | null): string {
  if (rig === null) return "none";
  return rig === "other" ? "neither humanoid nor four-legged" : rig;
}

/** The names in quotes, up to the ones the fact keeps, and how many more there are. */
function listed(
  { count: total, names: kept }: ModelFacts["meshes"],
  after: (index: number) => string = () => "",
): string {
  const shown = kept.map((name, index) => `${quotedName(name)}${after(index)}`).join(", ");
  return total > kept.length ? `${shown} and ${total - kept.length} more` : shown;
}

function clipList(facts: ModelFacts): string {
  const list = facts.clips.list;
  return listed({ count: facts.clips.count, names: list.map((clip) => clip.name) }, (index) =>
    frames(list[index]?.frames),
  );
}

function frames(count: number | undefined): string {
  return ` (frames 0–${Math.max(0, (count ?? 1) - 1)})`;
}

/** What changed in a list of names: the count, and the names added and removed when both lists hold all of them. */
function namesChange(before: ModelFacts["meshes"], after: ModelFacts["meshes"]): string | null {
  const whole = before.count === before.names.length && after.count === after.names.length;
  const added = whole ? after.names.filter((name) => !before.names.includes(name)) : [];
  const removed = whole ? before.names.filter((name) => !after.names.includes(name)) : [];
  if (before.count === after.count && added.length === 0 && removed.length === 0) {
    return whole || before.names.join("\n") === after.names.join("\n") ? null : `${number(after.count)}, some renamed`;
  }
  const parts = [
    before.count === after.count ? number(after.count) : `${number(after.count)} (was ${number(before.count)})`,
  ];
  if (added.length > 0) parts.push(`added ${added.map(quotedName).join(", ")}`);
  if (removed.length > 0) parts.push(`removed ${removed.map(quotedName).join(", ")}`);
  return parts.join("; ");
}

function clipsChange(before: ModelFacts["clips"], after: ModelFacts["clips"]): string | null {
  const parts: string[] = [];
  if (before.count !== after.count) parts.push(`${number(after.count)} (was ${number(before.count)})`);
  const earlier = new Map(before.list.map((clip) => [clip.name, clip.frames]));
  const later = new Map(after.list.map((clip) => [clip.name, clip.frames]));
  const whole = before.count === before.list.length && after.count === after.list.length;
  for (const [name, count] of later) {
    const was = earlier.get(name);
    if (was === undefined) {
      if (whole) parts.push(`added ${quotedName(name)}${frames(count)}`);
    } else if (was !== count) {
      parts.push(`${quotedName(name)} has frames 0–${Math.max(0, count - 1)} now (was 0–${Math.max(0, was - 1)})`);
    }
  }
  if (whole) for (const name of earlier.keys()) if (!later.has(name)) parts.push(`removed ${quotedName(name)}`);
  return parts.length === 0 ? null : parts.join("; ");
}

/** The Blenders Arcue found on this computer, newest first, by version and path; or that it found none. */
export function describeBlenders(installs: readonly { path: string; version: string }[]): string {
  const listed = installs
    .filter(({ version }) => /^\d+\.\d+(\.\d+)?$/.test(version))
    .map(({ path, version }) => `${version} at ${quotedPath(path)}`);
  if (listed.length === 0) return "Arcue found no Blender on this computer.";
  return `Blender on this computer: ${listed.join(", ")}.`;
}
