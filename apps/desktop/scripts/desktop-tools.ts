import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { z } from "zod";
import { desktopEnv } from "../e2e/environment.ts";

export const toolConfig = z.object({
  mcp_servers: z.object({
    arcue: z.object({
      command: z.string(),
      cwd: z.string(),
      args: z.array(z.string()),
      env: z.record(z.string(), z.string()),
      disabled_tools: z.array(z.string()),
    }),
  }),
});

export async function desktopTools(config: string) {
  return toolConfig.parse(JSON.parse(await readFile(config, "utf8"))).mcp_servers.arcue;
}

export async function withDesktopTools<T>(
  command: string,
  args: string[],
  env: Record<string, string>,
  use: (client: Client) => Promise<T>,
  cwd?: string,
): Promise<T> {
  const client = new Client({ name: "arcue-verification", version: "1" });
  const transport = new StdioClientTransport({ command, args, env, cwd, stderr: "inherit" });
  try {
    await client.connect(transport, { timeout: 15_000 });
    const listed = await client.listTools(undefined, { timeout: 15_000 });
    for (const name of [
      "list_models",
      "get_comments",
      "open_model",
      "inspect_model",
      "screenshot",
      "resolve_comment",
      "reopen_comment",
      "remember_blender",
    ]) {
      if (!listed.tools.some((tool) => tool.name === name)) throw new Error(`The desktop MCP server lacks ${name}.`);
    }
    return await use(client);
  } finally {
    await client.close();
  }
}

export async function checkWorkspaceTools(): Promise<void> {
  const data = await mkdtemp(join(tmpdir(), "arcue-check-tools-"));
  try {
    const electron = createRequire(import.meta.url)("electron") as string;
    const cli = fileURLToPath(new URL("../../cli/dist/arcue.js", import.meta.url));
    const env = desktopEnv(data, { ELECTRON_RUN_AS_NODE: "1" });
    await withDesktopTools(electron, [cli, "mcp", "--core", "desktop"], env, async () => {});
  } finally {
    await rm(data, { recursive: true, force: true });
  }
}
