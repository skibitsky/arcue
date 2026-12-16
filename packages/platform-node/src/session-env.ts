/**
 * The environment variables that name the agent session a command runs for, in the order they are taken. Codex sets
 * CODEX_SESSION_ID to its conversation's root thread, which the conversation's subagents share; releases before it set
 * only CODEX_THREAD_ID, which differs for each subagent.
 */
export const SESSION_VARIABLES = [
  "ARCUE_VIEW",
  "CLAUDE_CODE_SESSION_ID",
  "CODEX_SESSION_ID",
  "CODEX_THREAD_ID",
] as const;

/** A copy of the environment without the variables that name an agent session, for a process that belongs to none. */
export function outsideSessions(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...env };
  for (const name of SESSION_VARIABLES) delete copy[name];
  return copy;
}

/** A test process gets its own Arcue data, no provider overrides and no conflicting terminal color options. */
export function arcueTestEnv(userData: string, given: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const clean = outsideSessions(given);
  const vars = Object.entries(clean).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined && !/^(?:ARCUE_|CODEX_|FAKE_CODEX_|ELECTRON_RUN_AS_NODE$|FORCE_COLOR$)/i.test(entry[0]),
  );
  return {
    ...Object.fromEntries(vars),
    ARCUE_USER_DATA: userData,
    ARCUE_UPDATE_URL: "off",
    ARCUE_DISABLE_BLENDER: "1",
  };
}
