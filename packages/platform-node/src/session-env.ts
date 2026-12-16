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
