import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentTools, availableAgentTools } from "./agent-tools";

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

describe("agentTools", () => {
  it("runs the packaged app's arcue command as an MCP server kept to the app and its data folder", () => {
    const tools = agentTools({
      execPath: "C:\\Program Files\\Arcue\\Arcue.exe",
      appPath: "C:\\Program Files\\Arcue\\resources\\app.asar",
      packaged: true,
      platform: "win32",
      userData: "C:\\Users\\artist\\AppData\\Roaming\\Arcue",
    });
    expect(tools).toEqual({
      name: "arcue",
      command: "C:\\Program Files\\Arcue\\bin\\arcue.exe",
      args: ["mcp", "--core", "desktop"],
      env: { ARCUE_USER_DATA: "C:\\Users\\artist\\AppData\\Roaming\\Arcue" },
      hidden: ["send_round"],
      titles: expect.objectContaining({ screenshot: "Took a screenshot" }),
    });
  });

  it("runs the workspace's built command line on the app's Node in an unpackaged app, and none before it is built", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "arcue-tools-"));
    folders.push(workspace);
    const place = {
      execPath: "/electron",
      appPath: join(workspace, "apps", "desktop"),
      packaged: false,
      platform: "linux" as const,
      userData: "/data",
    };
    expect(await availableAgentTools(place)).toBeNull();
    const script = join(workspace, "apps", "cli", "dist", "arcue.js");
    await mkdir(join(workspace, "apps", "cli", "dist"), { recursive: true });
    await writeFile(script, "");
    expect(await availableAgentTools(place)).toBeNull();
    await writeFile(script, "process.stdin.resume()");
    expect(await availableAgentTools(place)).toEqual({
      name: "arcue",
      command: "/electron",
      args: [script, "mcp", "--core", "desktop"],
      env: { ELECTRON_RUN_AS_NODE: "1", ARCUE_USER_DATA: "/data" },
      hidden: ["send_round"],
      titles: expect.objectContaining({ screenshot: "Took a screenshot" }),
    });
  });
});
