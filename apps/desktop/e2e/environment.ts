import { fileURLToPath } from "node:url";
import { arcueTestEnv } from "@arcue/platform-node/session-env";

const fake = fileURLToPath(new URL("../../../packages/platform-node/dev/fake-codex-server.ts", import.meta.url));

export function desktopEnv(userData: string, more: Record<string, string> = {}): Record<string, string> {
  return {
    ...arcueTestEnv(userData),
    ...(process.getuid?.() === 0 ? { ELECTRON_DISABLE_SANDBOX: "1" } : {}),
    ...(process.platform !== "win32" ? { SHELL: "/bin/false" } : {}),
    ...more,
    ARCUE_USER_DATA: userData,
    ARCUE_CODEX_PATH: fake,
    ARCUE_DISABLE_BLENDER: "1",
  };
}
