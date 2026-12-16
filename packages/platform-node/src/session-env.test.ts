import { expect, it } from "vitest";
import { arcueTestEnv } from "./session-env";

it("isolates tests from an agent session, installed providers and the runner's terminal settings", () => {
  const inherited = {
    ARCUE_USER_DATA: "other",
    ARCUE_VIEW: "other",
    ARCUE_AGENTS: "1",
    ARCUE_CODEX_PATH: "codex",
    CODEX_HOME: "other",
    CODEX_THREAD_ID: "other",
    CLAUDE_CODE_SESSION_ID: "other",
    FAKE_CODEX_SCENARIOS: "crash",
    ELECTRON_RUN_AS_NODE: "1",
    NO_COLOR: "1",
    FORCE_COLOR: "1",
    PATH: "bin",
  };
  expect(arcueTestEnv("test", inherited)).toEqual({
    PATH: "bin",
    NO_COLOR: "1",
    ARCUE_USER_DATA: "test",
    ARCUE_UPDATE_URL: "off",
    ARCUE_DISABLE_BLENDER: "1",
  });
  expect(inherited.ARCUE_USER_DATA).toBe("other");
});
