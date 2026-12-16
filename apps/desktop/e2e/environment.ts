import { fileURLToPath } from "node:url";
import { outsideSessions } from "@arcue/platform-node/session-env";

const fake = fileURLToPath(new URL("../../../packages/platform-node/dev/fake-codex-server.ts", import.meta.url));

export function desktopEnv(userData: string, more: Record<string, string> = {}): Record<string, string> {
  const env = outsideSessions(process.env);
  const inherited = Object.entries(env).filter(
    (pair): pair is [string, string] =>
      pair[1] !== undefined && !/^(?:ARCUE_|CODEX_|FAKE_CODEX_|ELECTRON_RUN_AS_NODE$)/i.test(pair[0]),
  );
  return {
    ...Object.fromEntries(inherited),
    ...(process.getuid?.() === 0 ? { ELECTRON_DISABLE_SANDBOX: "1" } : {}),
    ...(process.platform !== "win32" ? { SHELL: "/bin/false" } : {}),
    ARCUE_UPDATE_URL: "off",
    ...more,
    ARCUE_USER_DATA: userData,
    ARCUE_CODEX_PATH: fake,
    ARCUE_DISABLE_BLENDER: "1",
  };
}
