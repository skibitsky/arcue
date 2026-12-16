import type { CameraAnchor } from "@arcue/scene";
import { z } from "zod";
import { chatIdSchema } from "./agents";
import { cameraAnchorSchema, frameRangeSchema, indexSchema, spatialAnchorSchema, timeSelectionSchema } from "./anchors";

export const displayModeSchema = z.enum(["lit", "clay", "wireframe"]);

/** A part's stable id: the node path of its mesh, LOD group or socket, as `ScenePart.id` gives it. */
export const partIdSchema = z.string().min(1);

/**
 * Which parts a view shows. `hidden` and `shown` list only parts whose visibility differs from their default: models
 * show and collision helpers hide by default. An isolated part is the only part shown. `lod` picks the LOD level; a
 * part without that level shows its nearest lower one.
 */
export const partViewSchema = z.object({
  hidden: z.array(partIdSchema),
  shown: z.array(partIdSchema),
  isolated: partIdSchema.nullable(),
  lod: indexSchema,
});

/**
 * A comment box that was open, with what it held, so the tab opens it again after a restart, a reload or a move. A
 * "new" box writes a new draft, an "edit" box changes the draft `commentId` names, and a "reopen" box returns that
 * sent or resolved comment to the queue. `anchorVersion` is the asset version the target was picked on, and
 * `timeEdited` and `targetEdited` say what an edit box changed.
 */
export const savedBoxSchema = z.object({
  mode: z.enum(["new", "edit", "reopen"]),
  commentId: z.string().min(1).nullable(),
  time: timeSelectionSchema,
  restPose: z.boolean(),
  target: spatialAnchorSchema.nullable(),
  targetBone: z.string().min(1).nullable(),
  followUpRound: indexSchema.nullable(),
  text: z.string().max(100_000),
  anchorVersion: z.string().min(1).nullable(),
  timeEdited: z.boolean(),
  targetEdited: z.boolean(),
  needsRepick: z.boolean(),
});

/** The layout menu's arrangements: one pane, two side by side, two stacked, or four, two by two. */
export const viewLayoutSchema = z.enum(["single", "columns", "rows", "quad"]);

/** How a split lays out its two parts: side by side, or stacked. */
export const splitAxisSchema = z.enum(["columns", "rows"]);

/** The most panes a view splits into. */
export const MAX_PANES = 8;

/**
 * A view split in two, as Ghostty splits a terminal: each part is a pane or another split. `share` is the first part's
 * share of the width for columns, or of the height for rows.
 */
export interface PaneSplit<Pane> {
  split: SplitAxis;
  share: number;
  first: PaneTree<Pane>;
  second: PaneTree<Pane>;
}

/** A pane, or a split into two parts. Panes are counted first part before second, which runs left to right and down. */
export type PaneTree<Pane> = Pane | PaneSplit<Pane>;

export function isPaneSplit<Pane>(tree: PaneTree<Pane>): tree is PaneSplit<Pane> {
  return typeof tree === "object" && tree !== null && "split" in tree && "first" in tree && "second" in tree;
}

/** A tree's panes, in order. */
export function paneLeaves<Pane>(tree: PaneTree<Pane>): Pane[] {
  return isPaneSplit(tree) ? [...paneLeaves(tree.first), ...paneLeaves(tree.second)] : [tree];
}

const cameraSplitSchema: z.ZodType<PaneSplit<CameraAnchor>> = z.lazy(() =>
  z.object({
    split: splitAxisSchema,
    share: z.number().min(0).max(1),
    first: z.union([cameraSplitSchema, cameraAnchorSchema]),
    second: z.union([cameraSplitSchema, cameraAnchorSchema]),
  }),
);

/** Whether a value nests splits deeper than a tree of `MAX_PANES` panes can, looked at before it is parsed. */
function tooDeep(value: unknown, depth = 0): boolean {
  if (typeof value !== "object" || value === null || !("first" in value) || !("second" in value)) return false;
  return depth >= MAX_PANES || tooDeep(value.first, depth + 1) || tooDeep(value.second, depth + 1);
}

/**
 * A view split into panes, each with its own camera. `focused` is the pane that camera commands act on; the view state's
 * `camera` is its camera.
 */
export const splitViewSchema = z
  .object({
    panes: z.preprocess((value, context) => {
      if (tooDeep(value)) context.issues.push({ code: "custom", message: "The panes nest too deep.", input: value });
      return value;
    }, cameraSplitSchema),
    focused: indexSchema,
  })
  .refine((split) => paneLeaves(split.panes).length <= MAX_PANES, `A view has at most ${MAX_PANES} panes.`)
  .refine((split) => split.focused < paneLeaves(split.panes).length, "The focused pane must be one of the panes.");

/**
 * An earlier version shown beside the version on screen, in two panes side by side with one camera, the earlier on
 * the left. `heatmap` tints where the versions differ.
 */
export const compareViewSchema = z.object({
  version: z.string().min(1),
  heatmap: z.boolean(),
});

/** The most ghosts on each side of the frame on screen. */
export const MAX_GHOSTS = 8;
/** The most poses spread across a range. */
export const MAX_GHOST_POSES = 12;
export const MAX_GHOST_STEP = 60;

/**
 * Ghosts: see-through poses of the clip at other frames, earlier ones teal and later ones lilac. "around" draws `before`
 * poses before the frame on screen and `after` poses after it, `step` frames apart, and hides them while the clip
 * plays; a null step is about a tenth of a second at the clip's frame rate. "across" spreads `poses` poses evenly over
 * the selected range, or the whole clip, and keeps them while it plays.
 */
export const ghostSettingsSchema = z.object({
  mode: z.enum(["around", "across"]),
  before: z.int().min(0).max(MAX_GHOSTS),
  after: z.int().min(0).max(MAX_GHOSTS),
  step: z.int().min(1).max(MAX_GHOST_STEP).nullable(),
  poses: z.int().min(2).max(MAX_GHOST_POSES),
});

/** The ghost settings of a view, and whether it shows them. */
export const ghostViewSchema = ghostSettingsSchema.extend({ shown: z.boolean() });

export const DEFAULT_GHOSTS: GhostView = { shown: false, mode: "around", before: 2, after: 2, step: null, poses: 5 };

/** The frames ghosts showed, ascending: those before the frame on screen and those after it. */
export const ghostFramesSchema = z.object({
  before: z.array(indexSchema).max(MAX_GHOST_POSES),
  after: z.array(indexSchema).max(MAX_GHOST_POSES),
});

/** What a window shows for one asset. The core keeps the latest report so a window can be rebuilt after a crash. */
export const viewStateSchema = z.object({
  camera: cameraAnchorSchema,
  /** The clip's name in the file, or null for the rest pose. */
  clip: z.string().min(1).nullable(),
  frame: indexSchema,
  range: frameRangeSchema.nullable(),
  display: z.object({
    mode: displayModeSchema,
    skeleton: z.boolean(),
  }),
  parts: partViewSchema.default(() => ({ hidden: [], shown: [], isolated: null, lod: 0 })),
  /** The outline drawer is open. It shows only for models with parts or added files to list. */
  outlineOpen: z.boolean().default(false),
  /** The person dismissed the offer to continue an earlier review, so the tab never offers one again. */
  relinkOfferDismissed: z.boolean().optional(),
  /** The comment box open in the tab. */
  box: savedBoxSchema.optional(),
  /** Text typed in the tab's field for a comment without a pin, which is no comment yet. */
  note: z.string().max(100_000).optional(),
  /**
   * True when the tab never showed the model, as while it loaded or after it failed to load: only what the person typed
   * and the comment box count, and the rest stands in for a view it never had.
   */
  unseen: z.literal(true).optional(),
  /** Text typed in the tab's field for the model's new file name, without its extension, while the field is open. */
  rename: z.string().max(1_000).optional().catch(undefined),
  /** The panes of a split view. Absent for a single pane; panes that do not parse leave a single one. */
  split: splitViewSchema.optional().catch(undefined),
  /** The earlier version shown beside this one. It lasts only while the core holds that version. */
  compare: compareViewSchema.optional().catch(undefined),
  /** The ghosts and their settings. Absent is `DEFAULT_GHOSTS`. */
  ghosts: ghostViewSchema.optional().catch(undefined),
});

const pathSchema = z.string().min(1).max(4096);

export const savedTabSchema = z.object({
  /** The model's path, which opens the same asset again. */
  path: pathSchema,
  view: viewStateSchema.nullable(),
});

/** The most chats whose unsent text a window keeps. */
export const MAX_CHAT_DRAFTS = 50;

/**
 * A window's asset tabs, in order, the index of the active one, the agent chat it shows, and the text typed in its
 * chats that is not sent yet, as in a chat's box, its answers to the agent or its name.
 */
export const windowTabsSchema = z.object({
  tabs: z.array(savedTabSchema).max(500),
  active: z.int().min(0).nullable(),
  /** The chat beside the tabs; null or left out for a new chat. */
  chat: chatIdSchema.nullable().optional(),
  /** The new chat the window named last, while it has unsent text and another chat shows: New chat goes back to it. */
  newChat: chatIdSchema.optional().catch(undefined),
  /** Text typed in a chat's box and not sent yet, by chat. Drafts that do not parse are dropped. */
  drafts: z
    .record(chatIdSchema, z.string().min(1).max(100_000))
    .refine((drafts) => Object.keys(drafts).length <= MAX_CHAT_DRAFTS)
    .optional()
    .catch(undefined),
  /**
   * Answers typed or chosen for the agent's questions and not sent yet, by chat, then by the request's item id and the
   * question's id. Answers to questions that hide what is typed, such as a password, stay out.
   */
  answers: z
    .record(chatIdSchema, z.record(z.string().min(1), z.record(z.string().min(1), z.string().max(10_000))))
    .refine((answers) => Object.keys(answers).length <= MAX_CHAT_DRAFTS)
    .optional()
    .catch(undefined),
  /** A chat's name as the person types it, before they name the chat with it. */
  renaming: z
    .object({ chatId: chatIdSchema, name: z.string().max(200) })
    .optional()
    .catch(undefined),
});

export type DisplayMode = z.output<typeof displayModeSchema>;
export type ViewLayout = z.output<typeof viewLayoutSchema>;
export type SplitAxis = z.output<typeof splitAxisSchema>;
export type SplitView = z.output<typeof splitViewSchema>;
export type CompareView = z.output<typeof compareViewSchema>;
export type GhostSettings = z.output<typeof ghostSettingsSchema>;
export type GhostView = z.output<typeof ghostViewSchema>;
export type GhostFrames = z.output<typeof ghostFramesSchema>;
export type SavedBox = z.output<typeof savedBoxSchema>;
export type PartView = z.output<typeof partViewSchema>;
export type ViewState = z.output<typeof viewStateSchema>;
export type SavedTab = z.output<typeof savedTabSchema>;
export type WindowTabs = z.output<typeof windowTabsSchema>;
