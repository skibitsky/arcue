import { z } from "zod";

export const assetIdSchema = z.string().min(1);

/**
 * The permanent key of a model as this build gives it: "asset_" and a lowercase ULID. Its `review.json` keeps it, so it
 * follows the model's review through renames, while an asset id names a tab only while it is open.
 */
export const assetKeySchema = z.string().regex(/^asset_[0-9a-hjkmnp-tv-z]{26}$/);

/**
 * A comment id as a regular expression source: "c" and 26 lowercase ULID digits, such as
 * "c01m4gp93004tff59tdwh9edd1r", or "c" and a number for comments made before ids were random, such as "c7".
 */
export const COMMENT_ID_PATTERN = "c(?:[0-9a-hjkmnp-tv-z]{26}|\\d+)";

/** A comment id, never reused within the asset. */
export const commentIdSchema = z.string().regex(new RegExp(`^${COMMENT_ID_PATTERN}$`));

export const bytesSchema = z.custom<Uint8Array>((value) => value instanceof Uint8Array, "Expected bytes.");

export const assetStatusSchema = z.enum(["loading", "ready", "failed"]);

export const assetSummarySchema = z.object({
  assetId: assetIdSchema,
  /** The model's permanent key, once a chat used it; see `assetKeySchema`. */
  key: z.string().min(1).optional(),
  /** Absolute path of the asset file. */
  path: z.string().min(1),
  name: z.string(),
  status: assetStatusSchema,
  /** Id of the version on screen, or null before the first successful load. */
  version: z.string().nullable(),
  /** Why the latest load failed; the previous version stays on screen. */
  error: z.string().nullable(),
  /** Absolute path of the model's composition file while the version on screen applies it. */
  composition: z.string().min(1).optional(),
  /**
   * Ids of other versions the core still holds from this run, latest shown first, which view.compare can show beside
   * the version on screen. Absent when there is none.
   */
  earlierVersions: z.array(z.string().min(1)).optional(),
  /**
   * One of `earlierVersions` that a comparison starts from: the version on screen when the agent started on the
   * person's latest message in Arcue's chat. Absent when Arcue no longer holds it.
   */
  baseline: z.string().min(1).optional(),
  /**
   * With `earlierVersions`: when the model file was last written for the version on screen and each earlier version, as
   * the core read it while loading that version in this run, by version id.
   */
  exportedAt: z.record(z.string().min(1), z.iso.datetime()).optional(),
});

export type AssetStatus = z.output<typeof assetStatusSchema>;
export type AssetSummary = z.output<typeof assetSummarySchema>;
