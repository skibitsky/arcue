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

/** App settings, kept by the core. */
export const settingsSchema = z.object({
  coordinates: coordinateConventionSchema,
  /** The name the core records as the author of what windows do. Without it, nothing names an author. */
  authorName: authorSchema.shape.name.optional(),
  agents: z.partialRecord(agentProviderIdSchema, agentSettingsSchema).optional(),
});

export type CoordinateConvention = z.output<typeof coordinateConventionSchema>;
export type AgentSettings = z.output<typeof agentSettingsSchema>;
export type Settings = z.output<typeof settingsSchema>;
