import { stat } from "node:fs/promises";
import { join } from "node:path";
import { ARCUE_CHAT_HIDDEN_TOOLS, ARCUE_TOOL_TITLES } from "@arcue/protocol";
import type { AgentTools } from "../shared/core-messages";
import { appCommand } from "./command-line";

export interface AgentToolsPlace {
  /** The app's program. */
  execPath: string;
  /** The unpackaged app's folder in the workspace, beside the command line the workspace built. */
  appPath: string;
  packaged: boolean;
  platform: NodeJS.Platform;
  userData: string;
}

/**
 * Arcue's tools for agent chats: `arcue mcp` kept to this app's core and data folder, run by the app's own arcue
 * command, or in an unpackaged app by the workspace's built command line on the app's Node. The chat sends rounds
 * itself, so the agent doesn't get `send_round`.
 */
export function agentTools(place: AgentToolsPlace): AgentTools {
  const args = ["mcp", "--core", "desktop"];
  const common = { name: "arcue", hidden: [...ARCUE_CHAT_HIDDEN_TOOLS], titles: ARCUE_TOOL_TITLES };
  if (place.packaged) {
    return {
      ...common,
      command: appCommand(place.execPath, place.platform),
      args,
      env: { ARCUE_USER_DATA: place.userData },
    };
  }
  return {
    ...common,
    command: place.execPath,
    args: [join(place.appPath, "..", "cli", "dist", "arcue.js"), ...args],
    env: { ELECTRON_RUN_AS_NODE: "1", ARCUE_USER_DATA: place.userData },
  };
}

/** The tools when their command is there, as it is unless an unpackaged app's workspace hasn't built it. */
export async function availableAgentTools(place: AgentToolsPlace): Promise<AgentTools | null> {
  const tools = agentTools(place);
  const program = place.packaged ? tools.command : tools.args[0];
  if (!program) return null;
  return (await stat(program).then(
    (found) => found.isFile() && found.size > 0,
    () => false,
  ))
    ? tools
    : null;
}
