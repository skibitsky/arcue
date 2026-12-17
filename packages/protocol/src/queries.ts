import type { SceneDescription } from "@arcue/scene";
import { z } from "zod";
import {
  agentStatusSchema,
  chatIdSchema,
  chatItemSchema,
  chatMessageIdSchema,
  chatStateSchema,
  chatSummarySchema,
  comparisonStartSchema,
} from "./agents";
import { indexSchema } from "./anchors";
import { assetIdSchema, assetSummarySchema, bytesSchema, commentIdSchema } from "./assets";
import { blenderSetupSchema } from "./blender";
import { changeEntrySchema } from "./changes";
import { fileRoleSchema, textureSlotSchema } from "./composition";
import type { QueryDefinition } from "./definitions";
import { query } from "./definitions";
import { assetWarningSchema } from "./import-warning";
import { assetInspectionSchema } from "./inspect";
import { partSummarySchema } from "./parts";
import { reviewCandidateSchema } from "./relink";
import { reviewFileSchema } from "./review";
import { settingsSchema } from "./settings";
import { viewStateSchema } from "./view-state";

const assetRef = { assetId: assetIdSchema };

/** Not validated: a scene is large typed data that the core itself produced. */
export const sceneDescriptionSchema = z.custom<SceneDescription>();

const versionIdSchema = z.string().min(1);
const poseSchema = z.object({ clip: z.string().min(1), frame: indexSchema });

/** Numbers the transports carry as a Float32Array. */
export const float32Schema = z.custom<Float32Array>((value) => value instanceof Float32Array, "Expected numbers.");

/** How one mesh changed between two versions, as `scene.diff` lists it. */
export const meshDiffSchema = z.object({
  /** The mesh's node path; a mesh from another file of a composition has that file as a prefix. */
  mesh: z.string().min(1),
  change: z.enum(["same", "moved", "remeshed", "added", "removed"]),
  /** Source vertices of the newer mesh, or of the older one when it was removed. */
  vertices: z.int().nonnegative(),
  /**
   * Vertices that moved: of the newer mesh while it keeps its triangles; of either version, off the other's surface,
   * when it was remeshed; all of an added or removed mesh's.
   */
  moved: z.int().nonnegative(),
  /** The farthest a vertex moved, in meters; 0 for an added or removed mesh. */
  maxDistance: z.number().nonnegative(),
  /**
   * With `distances`: how far each source vertex of the older mesh is from the newer mesh, and each of the newer from
   * the older; null for the side without the mesh.
   */
  older: float32Schema.nullable().optional(),
  newer: float32Schema.nullable().optional(),
});

/** A material's texture slot as `scene.materials` lists it. */
export const materialSlotSchema = z.object({
  slot: textureSlotSchema,
  /** "set" shows an image, "missing" names one that was not found, "empty" has none. */
  state: z.enum(["set", "missing", "empty"]),
  /** The image's path as the model's file or the composition file writes it; null for an empty slot. */
  path: z.string().nullable(),
  /** The composition file sets this slot. */
  overridden: z.boolean(),
});

export const materialSlotsSchema = z.object({
  material: z.string(),
  slots: z.array(materialSlotSchema),
});

export const queries = {
  "agent.status": query({
    description:
      "Where each agent this host runs stands: installed, signed in, its usage and any problem. Empty where agents don't run, as in a browser.",
    input: z.object({}),
    output: z.object({ providers: z.array(agentStatusSchema) }),
  }),
  "blender.setup": query({
    description:
      "Where getting Blender for chats' agents stands: the Blenders Arcue knows, what it can download for this computer, and a download's progress. Null where this host doesn't look for Blender, as in a browser.",
    input: z.object({}),
    output: z.object({ setup: blenderSetupSchema.nullable() }),
  }),
  "chat.get": query({
    description:
      "An agent chat, with its latest part of the conversation. A chat id no chat has yet reads as an empty new chat.",
    input: z.object({ chatId: chatIdSchema }),
    output: chatStateSchema,
  }),
  "chat.earlier": query({
    description:
      "The part of an agent chat before a cursor that chat.get or an earlier page gave as `earlier`, oldest first, with the cursor of the part before it, or null at the start. A cursor from a conversation the chat no longer has reads nothing.",
    input: z.object({ chatId: chatIdSchema, before: z.string() }),
    output: z.object({ items: z.array(chatItemSchema), earlier: z.string().nullable() }),
  }),
  "chat.comparison": query({
    description:
      "Get the starting version, camera and pose of a turn on this model. Give the originating user message id, or omit it during the chat's current turn on the model.",
    input: z.object({ ...assetRef, chatId: chatIdSchema, message: chatMessageIdSchema.optional() }),
    output: comparisonStartSchema.extend({
      chatId: chatIdSchema,
      message: chatMessageIdSchema,
      asset: z.string().min(1),
    }),
  }),
  "chat.list": query({
    description:
      "The agent chats, the one that changed last first, a page at a time, without the deleted ones. search keeps the chats whose name, first message or models' names hold it. Without before it gives the first page; before takes the cursor a page gave as `next`, which is null after the last page.",
    input: z.object({ before: z.string().max(200).optional(), search: z.string().max(200).optional() }),
    output: z.object({ chats: z.array(chatSummarySchema), next: z.string().nullable() }),
  }),
  "changes.list": query({
    description:
      "The asset's changes, newest first: each time the version on screen changed, with what caused it, a page at a time. Without before it gives the newest page; before takes the cursor a page gave as `earlier`, which is null once the page reaches the original.",
    input: z.object({ ...assetRef, before: z.string().optional() }),
    output: z.object({ changes: z.array(changeEntrySchema), earlier: z.string().nullable() }),
  }),
  "asset.list": query({
    description: "List the open assets.",
    input: z.object({}),
    output: z.object({ assets: z.array(assetSummarySchema) }),
  }),
  "review.get": query({
    description: "Get an asset's review data: comments, queue, rounds and versions.",
    input: z.object(assetRef),
    output: reviewFileSchema,
  }),
  "review.candidates": query({
    description:
      "List earlier reviews that may belong to the asset because its file was renamed or moved, best first: the model each was made for, which is gone, its comment count, when it last loaded, and whether the bytes, the Unity GUID or only the meshes match. Arcue looks for them when it opens a file that has no review yet, and moves a single review with the same bytes or GUID by itself. review.relink moves one onto the asset.",
    input: z.object(assetRef),
    output: z.object({ candidates: z.array(reviewCandidateSchema) }),
  }),
  "viewState.get": query({
    description: "Get the view state a window last reported for an asset, or null before the first report.",
    input: z.object(assetRef),
    output: viewStateSchema.nullable(),
  }),
  "comment.screenshot": query({
    description: "Get a comment's screenshot as PNG bytes, or null when it has none.",
    input: z.object({ ...assetRef, commentId: commentIdSchema }),
    output: bytesSchema.nullable(),
  }),
  "settings.get": query({
    description: "Get the app settings.",
    input: z.object({}),
    output: settingsSchema,
  }),
  "scene.get": query({
    description:
      "Get the parsed scene of the asset version on screen, with that version's id, or of an earlier version: one asset.list names in earlierVersions, or one changes.list shows.",
    input: z.object({ ...assetRef, version: versionIdSchema.optional() }),
    output: z.object({ version: z.string().min(1), scene: sceneDescriptionSchema }),
  }),
  "scene.diff": query({
    description:
      "Compare two versions at rest, or at the same clip and frame with pose. Each mesh is matched by node path. Reports additions, removals, remeshing, how many source vertices moved and their maximum distance in meters. A remeshed mesh is measured to the other surface. distances adds per-vertex distances.",
    input: z.object({
      ...assetRef,
      from: versionIdSchema,
      to: versionIdSchema.optional(),
      distances: z.boolean().optional(),
      pose: poseSchema.optional(),
    }),
    output: z.object({
      from: versionIdSchema,
      to: versionIdSchema,
      pose: poseSchema.optional(),
      /** Distances up to this many meters count as unmoved. */
      threshold: z.number().nonnegative(),
      meshes: z.array(meshDiffSchema),
    }),
  }),
  "scene.parts": query({
    description:
      'List the parts of the asset version on screen: meshes, LOD groups with their levels, collision helpers and sockets, with the triangles of each level. Parts from another file of a composition have ids like "Shells.fbx//Boulder1".',
    input: z.object(assetRef),
    output: z.object({ parts: z.array(partSummarySchema) }),
  }),
  "scene.materials": query({
    description:
      "List the materials of the asset version on screen, each once by name, with the texture slots that have an image or miss one, and always the base color slot. A slot the composition file sets is marked overridden; material.setTexture with a null file restores the file's own texture.",
    input: z.object(assetRef),
    output: z.object({ materials: z.array(materialSlotsSchema) }),
  }),
  "warning.list": query({
    description:
      "List the import warnings of the asset version on screen, errors first, each with its id, whether it was dismissed, the comment made from it and the command that fixes it.",
    input: z.object(assetRef),
    output: z.object({ warnings: z.array(assetWarningSchema) }),
  }),
  "warning.prompt": query({
    description:
      "Get a prompt that asks a coding agent to fix the asset's import warnings that are not dismissed: one instruction line, then one numbered entry per warning.",
    input: z.object(assetRef),
    output: z.object({ prompt: z.string() }),
  }),
  "composition.fileRoles": query({
    description:
      'Tell how a file would join the asset\'s view: the role composition.addFile gives it without one, then every other role it can take. A file with meshes can be a "set" file. A file with clips can be an "animation" file when it has no meshes, or when most bones they key are the model\'s bones by name.',
    input: z.object({ ...assetRef, file: z.string().min(1) }),
    output: z.object({ role: fileRoleSchema, roles: z.array(fileRoleSchema).min(1) }),
  }),
  "asset.inspect": query({
    description:
      "Import a file without opening it and summarize it: format, exporter, axes, height, meshes, parts, bones, materials, textures, clips and warnings. A model is composed with its composition file as opening it would be.",
    input: z.object({ path: z.string().min(1) }),
    output: assetInspectionSchema,
  }),
} satisfies Record<string, QueryDefinition>;

export type Queries = typeof queries;
export type QueryName = keyof Queries;
export type QueryInput<Name extends QueryName> = z.input<Queries[Name]["input"]>;
export type QueryArgs<Name extends QueryName> = z.output<Queries[Name]["input"]>;
export type QueryOutput<Name extends QueryName> = z.output<Queries[Name]["output"]>;

export function isQueryName(name: string): name is QueryName {
  return Object.hasOwn(queries, name);
}
