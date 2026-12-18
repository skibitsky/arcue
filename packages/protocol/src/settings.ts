import { z } from "zod";
import { agentProviderIdSchema } from "./agents";
import { authorSchema } from "./author";

/** How copied prompts and `round.json` state positions: the scene's meters, right-handed, Y up, or Blender's Z up. */
export const coordinateConventionSchema = z.enum(["y-up", "z-up-blender"]);

/** How the person set up one agent in Arcue. */
export const agentSettingsSchema = z.object({
  /**
   * True once the agent is set up to chat in Arcue; false after the person signed out in Arcue, which makes the next
   * sign-in Arcue's own. Left out, Arcue takes a sign-in the agent's other apps on this computer share.
   */
  connected: z.boolean().optional(),
  /** The model the agent uses, by its id; the agent's default when left out. */
  model: z.string().min(1).max(200).optional(),
  /** How hard the model thinks, by an effort's id, where the model offers it; the model's default when left out. */
  effort: z.string().min(1).max(100).optional(),
  /**
   * True when the agent signs in for Arcue alone, keeping its sign-in in Arcue's data folder; left out when it uses the
   * sign-in its other apps on this computer share.
   */
  ownSignIn: z.boolean().optional(),
});

/** How many versions of each model Arcue keeps by default, besides the original. */
export const DEFAULT_VERSIONS_KEPT = 50;

/** How much space the kept versions of each model take at most by default, in megabytes. */
export const DEFAULT_VERSIONS_LIMIT_MB = 2048;

/**
 * How many earlier versions of each model Arcue keeps copies of, newest first, and the space they may take. The
 * original version is always kept, outside both limits. Each is the default when left out.
 */
export const versionHistorySettingsSchema = z.object({
  maxVersionsPerModel: z.int().min(1).max(10_000).optional(),
  maxMegabytesPerModel: z.int().min(1).max(1_000_000).optional(),
});

/**
 * App settings, kept by the core in `settings.json` in the app data folder under these names, which say what each
 * setting is to a person or an agent who opens the file.
 */
export const settingsSchema = z.object({
  coordinates: coordinateConventionSchema,
  /** The name the core records as the author of what windows do. Without it, nothing names an author. */
  authorName: authorSchema.shape.name.optional(),
  agents: z.partialRecord(agentProviderIdSchema, agentSettingsSchema).optional(),
  versionHistory: versionHistorySettingsSchema.optional(),
  /** True once the person finished the desktop app's first-run setup: Blender and an agent. */
  setupDone: z.boolean().optional(),
});

export type CoordinateConvention = z.output<typeof coordinateConventionSchema>;
export type AgentSettings = z.output<typeof agentSettingsSchema>;
export type VersionHistorySettings = z.output<typeof versionHistorySettingsSchema>;
export type Settings = z.output<typeof settingsSchema>;
