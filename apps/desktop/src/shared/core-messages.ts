import { z } from "zod";

/** An MCP server whose tools agent chats give their agent without asking. */
const agentToolsSchema = z.object({
  name: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()),
  env: z.record(z.string(), z.string()),
  /** Tools the agent doesn't get. */
  hidden: z.array(z.string()),
  /** What each tool did, in words for people, by tool name. */
  titles: z.record(z.string(), z.string()).optional(),
});

/** Messages from the main process to the core's utility process. */
export const toCoreSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("start"),
    userData: z.string().min(1),
    logFile: z.string().min(1),
    /** The app's version, which agents add to their requests. */
    version: z.string().min(1).optional(),
    /** Arcue's own tools for agent chats; none when the app has no command line to serve them. */
    tools: agentToolsSchema.optional(),
  }),
  /** Carries one port of a channel to a window. */
  z.object({ type: z.literal("connect"), connection: z.string().min(1).max(200) }),
  z.object({ type: z.literal("clipboard-done"), id: z.int().positive(), ok: z.boolean() }),
  /** Closes the bridge, lets the changes in flight finish saving, and exits. */
  z.object({ type: z.literal("stop") }),
]);

/** Messages from the core's utility process to the main process. */
export const fromCoreSchema = z.discriminatedUnion("type", [
  /** `socket` is null when the bridge for the command line could not start. */
  z.object({ type: z.literal("started"), socket: z.string().min(1).nullable() }),
  z.object({ type: z.literal("failed"), message: z.string() }),
  /**
   * Another core that cannot run beside this one answers at `bridge.json` or `serve.json`, so this one stopped before
   * it served a window: another Arcue app ("same"), or a core that takes no review locks ("unshared"). `older` says
   * whether that core comes from a build before cores ran side by side.
   */
  z.object({
    type: z.literal("already-running"),
    pid: z.int().positive(),
    url: z.string().nullable(),
    reason: z.enum(["same", "unshared"]),
    older: z.boolean(),
  }),
  /** A bridge opened an asset while no window was connected. */
  z.object({ type: z.literal("need-window") }),
  z.object({ type: z.literal("clipboard"), id: z.int().positive(), text: z.string().max(10_000_000) }),
]);

export type ToCore = z.output<typeof toCoreSchema>;
export type AgentTools = z.output<typeof agentToolsSchema>;
export type FromCore = z.output<typeof fromCoreSchema>;
