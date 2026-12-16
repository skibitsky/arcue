import { createHash } from "node:crypto";

import { SESSION_VARIABLES } from "@arcue/platform-node/session-env";

export { outsideSessions } from "@arcue/platform-node/session-env";

/**
 * The view of the agent session a command runs for: the first of `--view` and the session variables that is set,
 * hashed into a short name. Subagents inherit the variables, so they reach their session's view. Null when none is set,
 * as for a person at a terminal.
 */
export function sessionView(env: NodeJS.ProcessEnv, given?: string): string | null {
  const identity = [given, ...SESSION_VARIABLES.map((name) => env[name])].find(
    (value) => value !== undefined && value !== "",
  );
  if (identity === undefined) return null;
  return createHash("sha256").update(identity).digest("hex").slice(0, 12);
}
