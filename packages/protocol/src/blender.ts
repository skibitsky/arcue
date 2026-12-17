import { z } from "zod";

/**
 * A Blender that chats' agents run, as the setup shows it: "found" on this computer, "downloaded" by Arcue into its own
 * folder, or "located" by the person.
 */
export const blenderInstallSchema = z.object({
  path: z.string(),
  /** Such as "5.2.6", or "5.2" when only the version's folder tells it. */
  version: z.string(),
  source: z.enum(["found", "downloaded", "located"]),
});

/** The Blender Arcue can download for this computer from blender.org. */
export const blenderDownloadSchema = z.object({
  /** Such as "5.2.6". */
  version: z.string(),
  /** How many bytes the download takes. */
  bytes: z.number().int().positive(),
});

/**
 * Where getting Blender for chats' agents stands. "checking" while Arcue first looks on this computer, "found" once it
 * knows a Blender, "missing" when it found none, "downloading" while it gets Blender from blender.org after the person
 * asked, "unpacking" while it sets the download up, and "failed" when the download stopped.
 */
export const blenderSetupSchema = z.object({
  state: z.enum(["checking", "found", "missing", "downloading", "unpacking", "failed"]),
  /** The Blenders Arcue knows, newest first. */
  installs: z.array(blenderInstallSchema),
  /** What Arcue can download here; null where blender.org has no build for this computer, such as Linux on Arm. */
  download: blenderDownloadSchema.nullable(),
  /** How many bytes of the download arrived, while it downloads and after it stopped; null before. */
  received: z.number().int().nonnegative().nullable(),
  /** Why the download stopped, in words for the person; null otherwise. */
  problem: z.string().nullable(),
});

export type BlenderInstallInfo = z.output<typeof blenderInstallSchema>;
export type BlenderDownload = z.output<typeof blenderDownloadSchema>;
export type BlenderSetup = z.output<typeof blenderSetupSchema>;
