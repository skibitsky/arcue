import { z } from "zod";
import { agentProviderIdSchema } from "./agents";
import { commentIdSchema } from "./assets";

/** A SHA-256 of a file's bytes as 64 lowercase hex digits, which names the file's copy in the objects folder. */
export const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

/** The id of a chat: "chat_" and a lowercase ULID. */
export const chatIdSchema = z.string().regex(/^chat_[0-9a-hjkmnp-tv-z]{26}$/);

/** The id of a change: "change_" and a lowercase ULID. */
export const changeIdSchema = z.string().regex(/^change_[0-9a-hjkmnp-tv-z]{26}$/);

/** One file a version was built from, by its SHA-256, whose copy Arcue keeps while it keeps the version. */
export const changeFileSchema = z.object({
  /**
   * Relative to the model's folder, as composition prefixes write it, such as "Bug.fbx"; "composition.json" for the
   * model's composition file in its review folder.
   */
  file: z.string().min(1),
  sha256: sha256Schema,
  size: z.int().nonnegative(),
});

/**
 * The version of a change log's records. A build that adds a cause or a field raises it, so that an older build keeps a
 * newer record as it is, and every copy it names, instead of rewriting it without what it can't read.
 */
export const CHANGES_FORMAT = 1;

/** What made a change. */
export const changeCauseSchema = z.discriminatedUnion("kind", [
  /** The version on screen when Arcue started keeping the model's history: the original. */
  z.object({ kind: z.literal("opened") }),
  /** The files changed while no agent worked on the model in Arcue, as when it was exported from Blender. */
  z.object({ kind: z.literal("outside") }),
  /** Arcue changed the model's composition file, as a person asked it to in its window, or undid such a change. */
  z.object({ kind: z.literal("arcue") }),
  /** An agent's turn in a chat, from the person's message that started it to its end. */
  z.object({
    kind: z.literal("chat"),
    chat: chatIdSchema,
    /** The id of the person's message that started the turn. */
    message: z.string().min(1),
    /** What the message said. */
    text: z.string(),
    /** The comments the message carried, in their order. */
    comments: z.array(commentIdSchema),
    /** The review round that carried them. */
    round: z.int().positive().optional(),
    provider: agentProviderIdSchema,
  }),
]);

/**
 * One change of a model: the version on screen went from `from` to `to`. A model's change log keeps them oldest first,
 * one per line, in `changes/` in its review folder, and never rewrites a full log file. Several writes during one agent
 * turn are one change, its `to` the last of them.
 */
export const changeSchema = z.object({
  id: changeIdSchema,
  /** When Arcue recorded the change, or last moved its `to` on. */
  at: z.iso.datetime(),
  /** The version before the change; null for the original. */
  from: z.string().min(1).nullable(),
  to: z.string().min(1),
  /** Every file the `to` version was built from, the model first. */
  files: z.array(changeFileSchema).min(1),
  cause: changeCauseSchema,
});

/** One line of a change log: a change, and the `CHANGES_FORMAT` of the build that wrote it, which reads as 1 when absent. */
export const changeRecordSchema = changeSchema.extend({ format: z.int().positive().optional() });

/** A change as `changes.list` gives it, with whether Arcue can still show the versions on each side of it. */
export const changeEntrySchema = changeSchema.extend({
  /** Whether Arcue holds or kept the version before the change, and the version after it. */
  shows: z.object({ from: z.boolean(), to: z.boolean() }),
});

export type ChangeFile = z.output<typeof changeFileSchema>;
export type ChangeCause = z.output<typeof changeCauseSchema>;
export type Change = z.output<typeof changeSchema>;
export type ChangeEntry = z.output<typeof changeEntrySchema>;
