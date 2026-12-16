import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { fileURLToPath } from "node:url";
import type { ThreadEvent } from "@arcue/agents";
import { afterEach, describe, expect, it } from "vitest";
import { ARCUE_GUIDE } from "./agent-guide";
import {
  codexCommand,
  findCodex,
  NodeAgentHost,
  type NodeAgentHostOptions,
  personalFolders,
  realFolder,
  taskkillPath,
  withPlatformOptions,
} from "./agent-process";
import { systemClock } from "./node-platform";

const fakeServer = fileURLToPath(new URL("../dev/fake-codex-server.ts", import.meta.url));
const folders: string[] = [];

function testHost(options: NodeAgentHostOptions): NodeAgentHost {
  return new NodeAgentHost({ ...options, systemFolders: [] });
}

async function tempFolder(): Promise<string> {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "arcue-agents-")));
  folders.push(folder);
  return folder;
}

async function executable(path: string, text = "#!/bin/sh\n"): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, text);
  await chmod(path, 0o755);
}

/** Whether a process runs; one that ended but nothing reaped yet, as under some containers' first process, does not. */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  return !execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" })
    .trim()
    .startsWith("Z");
}

afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("finding Codex", () => {
  it("takes ARCUE_CODEX_PATH first, and nothing when it names no file", async () => {
    const folder = await tempFolder();
    await executable(join(folder, "codex"));
    expect(await findCodex({ ARCUE_CODEX_PATH: join(folder, "codex"), HOME: folder }, "")).toBe(join(folder, "codex"));
    expect(await findCodex({ ARCUE_CODEX_PATH: join(folder, "nothing"), HOME: folder }, folder)).toBeNull();
  });

  it("finds an executable codex on the PATH, skipping one that cannot run", async () => {
    const folder = await tempFolder();
    await writeFile(join(folder, "codex"), "not executable");
    await executable(join(folder, "bin", "codex"));
    expect(await findCodex({ HOME: folder }, [folder, join(folder, "bin")].join(":"))).toBe(
      join(folder, "bin", "codex"),
    );
  });

  it("finds Codex in an nvm folder a short PATH leaves out, newest Node first", async () => {
    const folder = await tempFolder();
    await executable(join(folder, ".nvm", "versions", "node", "v9.11.2", "bin", "codex"));
    await executable(join(folder, ".nvm", "versions", "node", "v24.1.0", "bin", "codex"));
    expect(await findCodex({ HOME: folder }, "", [])).toBe(
      join(folder, ".nvm", "versions", "node", "v24.1.0", "bin", "codex"),
    );
  });

  it("runs a version manager's shim by its own path, so it still picks its version", async () => {
    const folder = await tempFolder();
    await executable(join(folder, "volta-shim"), "\x7fELF");
    await mkdir(join(folder, "bin"));
    await symlink(join(folder, "volta-shim"), join(folder, "bin", "codex"));
    expect((await codexCommand(join(folder, "bin", "codex"), "")).command).toBe(join(folder, "bin", "codex"));
  });

  it("reads the script a Windows shim runs, and refuses a shim that names none", async () => {
    const folder = await tempFolder();
    const script = join(folder, "node_modules", "@openai", "codex", "bin", "codex.js");
    await executable(script, "#!/usr/bin/env node\n");
    await writeFile(
      join(folder, "codex.cmd"),
      '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
    );
    const nodeFolder = join(folder, "node-bin");
    await executable(join(nodeFolder, "node"));
    expect((await codexCommand(join(folder, "codex.cmd"), nodeFolder)).args).toEqual([script, "app-server"]);
    await writeFile(join(folder, "other", "codex.cmd"), "@ECHO off\r\n").catch(async () => {
      await mkdir(join(folder, "other"));
      await writeFile(join(folder, "other", "codex.cmd"), "@ECHO off\r\n");
    });
    await expect(codexCommand(join(folder, "other", "codex.cmd"), nodeFolder)).rejects.toMatchObject({
      name: "AgentStartError",
    });
  });

  it("runs a native Codex as it is", async () => {
    const folder = await tempFolder();
    await executable(join(folder, "codex"), "\x7fELF");
    expect(await codexCommand(join(folder, "codex"), "")).toEqual({
      command: join(folder, "codex"),
      args: ["app-server"],
      env: {},
      unset: [],
    });
  });

  it("starts the native program behind npm's launcher, and the launcher with Node when there is none", async () => {
    const folder = await tempFolder();
    const modules = join(folder, "lib", "node_modules", "@openai");
    const launcher = join(modules, "codex", "bin", "codex.js");
    await executable(launcher, "#!/usr/bin/env node\n");
    await mkdir(join(folder, "bin"));
    await symlink(launcher, join(folder, "bin", "codex"));
    const nodeFolder = join(folder, "node-bin");
    await executable(join(nodeFolder, "node"));
    expect(await codexCommand(join(folder, "bin", "codex"), nodeFolder)).toEqual({
      command: join(nodeFolder, "node"),
      args: [launcher, "app-server"],
      env: {},
      unset: [],
    });
    const triple = { x64: "x86_64", arm64: "aarch64" }[process.arch as "x64" | "arm64"];
    const suffix = process.platform === "darwin" ? "apple-darwin" : "unknown-linux-musl";
    const native = join(
      modules,
      `codex-${process.platform}-${process.arch}`,
      "vendor",
      `${triple}-${suffix}`,
      "bin",
      "codex",
    );
    await executable(native, "\x7fELF");
    expect(await codexCommand(join(folder, "bin", "codex"), nodeFolder)).toEqual({
      command: native,
      args: ["app-server"],
      env: { CODEX_MANAGED_PACKAGE_ROOT: join(modules, "codex"), CODEX_MANAGED_BY_NPM: "1" },
      unset: [],
    });
  });
});

describe("NodeAgentHost", () => {
  it("keeps agents to reading in the home folder and at the top of a drive", () => {
    const folders = personalFolders({ HOME: "/home/artist", USERPROFILE: "C:\\Users\\artist" });
    expect(folders[0]).toBe(process.platform === "win32" ? "C:\\Users\\artist" : "/home/artist");
    expect(folders).toContain(process.platform === "win32" ? "C:\\" : "/");
  });

  it("compares folders by their real path where they exist, so a link to the home folder is the home folder", async () => {
    const folder = await tempFolder();
    const home = join(folder, "home");
    await mkdir(home);
    const link = join(folder, "link");
    await symlink(home, link, "junction");
    expect(realFolder(link)).toBe(home);
    expect(realFolder(join(link, "missing"))).toBe(join(link, "missing"));
    expect(realFolder(parse(folder).root)).toBe(parse(folder).root);
  });

  it("can run the fake without discovering local Blender installations", () => {
    expect(testHost({ clientVersion: "0.2.0", env: { ARCUE_DISABLE_BLENDER: "1" } }).blender).toBeNull();
  });

  it("reports a missing Codex", async () => {
    const folder = await tempFolder();
    const host = testHost({
      clientVersion: "0.2.0",
      env: { ARCUE_CODEX_PATH: join(folder, "codex"), HOME: folder, SHELL: "/bin/false" },
    });
    await expect(host.start("codex")).rejects.toMatchObject({ name: "AgentStartError", reason: "missing" });
  });

  it.skipIf(process.platform === "win32")(
    "starts the Codex it downloaded before one on the PATH, and only Codex at ARCUE_CODEX_PATH when that is set",
    async () => {
      const folder = await tempFolder();
      const data = join(folder, "data");
      const says = (name: string) => `#!/bin/sh\necho '{"method":"${name}"}'\nexec /bin/cat >/dev/null\n`;
      const platform = `${process.platform}-${process.arch}`;
      await executable(join(data, "agents", "codex", `0.177.4-${platform}`, "bin", "codex"), says("downloaded"));
      await executable(join(folder, "path", "codex"), says("path"));
      await executable(join(folder, "explicit", "codex"), says("explicit"));
      const first = async (env: NodeJS.ProcessEnv) => {
        const host = testHost({ clientVersion: "0.2.0", dataFolder: data, env });
        const { channel, bundled } = await host.start("codex");
        const line = await new Promise<string>((resolve) => channel.onLine(resolve));
        channel.close();
        return `${(JSON.parse(line) as { method: string }).method}${bundled ? ", bundled" : ""}`;
      };
      const env = { HOME: folder, PATH: join(folder, "path"), SHELL: "/bin/false" };
      expect(await first(env)).toBe("downloaded, bundled");
      expect(await first({ ...env, ARCUE_CODEX_PATH: join(folder, "explicit", "codex") })).toBe("explicit");
      await rm(join(data, "agents"), { recursive: true });
      expect(await first(env)).toBe("path");
    },
    20_000,
  );

  it.skipIf(process.platform === "win32")(
    "gives Codex a home in Arcue's data folder for Arcue's own sign-in, and the shared one otherwise",
    async () => {
      const folder = await tempFolder();
      const data = join(folder, "data");
      await executable(
        join(folder, "path", "codex"),
        `#!/bin/sh\nprintf '{"method":"%s"}\\n' "\${CODEX_HOME:-shared}"\nexec /bin/cat >/dev/null\n`,
      );
      const env = { HOME: folder, PATH: join(folder, "path"), SHELL: "/bin/false" };
      const home = async (ownSignIn: boolean) => {
        const host = testHost({ clientVersion: "0.2.0", dataFolder: data, env });
        const { channel } = await host.start("codex", { ownSignIn });
        const line = await new Promise<string>((resolve) => channel.onLine(resolve));
        channel.close();
        return (JSON.parse(line) as { method: string }).method;
      };
      expect(await home(false)).toBe("shared");
      const own = join(data, "agents", "codex-home");
      expect(await home(true)).toBe(own);
      expect((await stat(own)).isDirectory()).toBe(true);
    },
    20_000,
  );

  it.skipIf(process.platform === "win32")(
    "writes Arcue's guide where Codex finds it before Codex starts, replacing an older one, and names it to chats",
    async () => {
      const folder = await tempFolder();
      const data = join(folder, "data");
      await executable(join(folder, "path", "codex"), `#!/bin/sh\necho '{"method":"up"}'\nexec /bin/cat >/dev/null\n`);
      const env = { HOME: folder, PATH: join(folder, "path"), SHELL: "/bin/false" };
      const tools = { name: "arcue", command: "arcue", args: ["mcp"], env: {}, hidden: [] };
      const guide = join(data, "agents", "skills", ARCUE_GUIDE.name);
      await mkdir(guide, { recursive: true });
      await writeFile(join(guide, "old.md"), "From an earlier Arcue.");
      const host = testHost({ clientVersion: "0.2.0", dataFolder: data, env, tools });
      expect(host.tools?.guide).toBe(ARCUE_GUIDE.name);
      const { channel } = await host.start("codex");
      channel.close();
      expect(await readFile(join(guide, "SKILL.md"), "utf8")).toBe(ARCUE_GUIDE.files["SKILL.md"]);
      expect(await readFile(join(guide, "references", "blender.md"), "utf8")).toContain("# Arcue and Blender");
      await expect(stat(join(guide, "old.md"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(ARCUE_GUIDE.files["SKILL.md"]).toMatch(/^---\nname: arcue-app\n/);
      expect(testHost({ clientVersion: "0.2.0", env, tools }).tools?.guide).toBeUndefined();
    },
    20_000,
  );

  it.skipIf(process.platform === "win32")(
    "falls back to the person's own Codex when the one Arcue downloaded can't start",
    async () => {
      const folder = await tempFolder();
      const data = join(folder, "data");
      const platform = `${process.platform}-${process.arch}`;
      await executable(join(data, "agents", "codex", `0.177.4-${platform}`, "bin", "codex"), "#!/nowhere/sh\n");
      await executable(join(folder, "path", "codex"), `#!/bin/sh\necho '{"method":"own"}'\nexec /bin/cat >/dev/null\n`);
      const lines: string[] = [];
      const host = testHost({
        clientVersion: "0.2.0",
        dataFolder: data,
        env: { HOME: folder, PATH: join(folder, "path"), SHELL: "/bin/false" },
        log: (line) => lines.push(line),
      });
      const { channel, bundled } = await host.start("codex");
      const line = await new Promise<string>((resolve) => channel.onLine(resolve));
      channel.close();
      expect({ line, bundled }).toEqual({ line: '{"method":"own"}', bundled: false });
      expect(lines.some((entry) => entry.startsWith("Arcue skipped") && entry.includes("data"))).toBe(true);
    },
    20_000,
  );

  it.skipIf(process.platform === "win32")(
    "finds a Codex only the login shell's PATH has, even when the shell ends before what it printed arrives",
    async () => {
      const folder = await tempFolder();
      await executable(join(folder, "shell-bin", "codex"), "#!/bin/sh\nexec /bin/cat >/dev/null\n");
      const shell = join(folder, "slow-shell");
      await executable(
        shell,
        `#!/bin/sh\n(/bin/sleep 0.2; printf '__ARCUE_PATH__%s__ARCUE_PATH__' '${join(folder, "shell-bin")}') &\nexit 0\n`,
      );
      const host = testHost({
        clientVersion: "0.2.0",
        env: { SHELL: shell, PATH: folder, HOME: folder },
      });
      const { channel } = await host.start("codex");
      channel.close();
    },
    20_000,
  );

  it.skipIf(process.platform === "win32")(
    "reads the login shell's PATH again after it could not be read",
    async () => {
      const folder = await tempFolder();
      await executable(join(folder, "shell-bin", "codex"), "#!/bin/sh\nexec /bin/cat >/dev/null\n");
      const shell = join(folder, "fickle-shell");
      await executable(
        shell,
        `#!/bin/sh\nif [ -e '${join(folder, "tried")}' ]; then printf '__ARCUE_PATH__%s__ARCUE_PATH__' '${join(folder, "shell-bin")}'; else : > '${join(folder, "tried")}'; fi\n`,
      );
      const host = testHost({
        clientVersion: "0.2.0",
        env: { SHELL: shell, PATH: folder, HOME: folder },
      });
      await expect(host.start("codex")).rejects.toMatchObject({ reason: "missing" });
      const { channel } = await host.start("codex");
      channel.close();
    },
    20_000,
  );

  it("ends a process tree on Windows with the system's own taskkill, never one found in the working folder", () => {
    expect(taskkillPath({ SystemRoot: "D:\\Win" })).toBe("D:\\Win\\System32\\taskkill.exe");
    expect(taskkillPath({})).toBe("C:\\Windows\\System32\\taskkill.exe");
  });

  it("offers to download Codex only where it keeps downloads and Codex has a build", () => {
    const clock = systemClock;
    const log = () => undefined;
    const [withFolder] = testHost({ clientVersion: "0.2.0", dataFolder: "/tmp/arcue" }).createProviders({
      clock,
      log,
    });
    const [without] = testHost({ clientVersion: "0.2.0" }).createProviders({ clock, log });
    const supported =
      ["darwin", "linux", "win32"].includes(process.platform) && ["x64", "arm64"].includes(process.arch);
    expect(withFolder?.status.installable).toBe(supported);
    expect(without?.status.installable).toBe(false);
    withFolder?.dispose();
    without?.dispose();
  });

  it("scripts attempts over stdio independently of the message, model and shared chat context", async () => {
    const host = testHost({
      clientVersion: "0.2.0",
      env: {
        PATH: process.env.PATH,
        ARCUE_CODEX_PATH: fakeServer,
        FAKE_CODEX_SCENARIOS: "refuse,fast,table",
        SHELL: "/bin/false",
      },
    });
    const [provider] = host.createProviders({ clock: systemClock, log: () => undefined });
    if (!provider) throw new Error("The host runs no agent.");
    try {
      expect((await provider.check()).state).toBe("ready");
      const thread = await provider.openThread({
        cwd: process.cwd(),
        access: "workspace-write",
        approvals: "ask",
        instructions: () => "",
        resume: null,
      });
      const events: ThreadEvent[] = [];
      const input = {
        text: "List clips as a table",
        context: "Another chat is also working on Hero.fbx now, so its files may change while you work.",
        images: [],
        tag: null,
      };
      await expect(thread.start(input)).rejects.toThrow("couldn't start a turn");
      const send = async (text: string) => {
        events.length = 0;
        const ended = Promise.withResolvers<void>();
        const off = thread.onEvent((event) => {
          events.push(event);
          if (event.type === "turn-ended") ended.resolve();
        });
        await thread.start({ ...input, text });
        await ended.promise;
        off();
      };
      await send("Do not refuse, crash or hang.");
      const reply = events.findLast((event) => event.type === "item" && event.item.kind === "agent");
      expect(reply?.type === "item" && reply.item.kind === "agent" && reply.item.text).toMatch(
        /^Line 1: .*Line 400: /s,
      );
      expect(events.filter((event) => event.type === "append").length).toBeGreaterThan(100);
      await send(input.text);
      expect(events.filter((event) => event.type === "item" && event.item.kind === "agent")).toContainEqual(
        expect.objectContaining({
          item: expect.objectContaining({ text: expect.stringContaining("| Clip | Frames |") }),
        }),
      );
      expect(
        events.some(
          (event) => event.type === "item" && event.item.kind === "step" && event.item.detail === "arcue.screenshot",
        ),
      ).toBe(false);
    } finally {
      provider.dispose();
    }
  }, 20_000);

  it.skipIf(process.platform === "win32")(
    "starts the agent without the variables of the session that started Arcue",
    async () => {
      const folder = await tempFolder();
      const script = join(folder, "codex.mjs");
      await writeFile(
        script,
        `process.stdout.write(JSON.stringify({ method: "env", params: process.env }) + "\\n"); process.stdin.resume(); process.stdin.on("end", () => process.exit(0));`,
      );
      const host = testHost({
        clientVersion: "0.2.0",
        env: {
          ...process.env,
          ARCUE_CODEX_PATH: script,
          SHELL: "/bin/false",
          CODEX_THREAD_ID: "t",
          CLAUDE_CODE_SESSION_ID: "s",
          ARCUE_VIEW: "v",
          ELECTRON_RUN_AS_NODE: "1",
        },
      });
      const { channel } = await host.start("codex");
      const line = await new Promise<string>((resolve) => channel.onLine(resolve));
      channel.close();
      const env = (JSON.parse(line) as { params: Record<string, string> }).params;
      for (const name of ["CODEX_THREAD_ID", "CLAUDE_CODE_SESSION_ID", "ARCUE_VIEW", "ELECTRON_RUN_AS_NODE"]) {
        expect(env[name]).toBeUndefined();
      }
    },
    20_000,
  );

  it.skipIf(process.platform === "win32")(
    "ends what the agent started when it stops, and reports a line too long to read by its start",
    async () => {
      const folder = await tempFolder();
      const script = join(folder, "codex.mjs");
      const pidFile = join(folder, "child.pid");
      await writeFile(
        script,
        [
          `import { spawn } from "node:child_process";`,
          `import { writeFileSync } from "node:fs";`,
          `const child = spawn("sleep", ["1000"], { stdio: "ignore" });`,
          `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
          `process.stdout.write('{"method":"big","params":{"text":"' + "x".repeat(200 * 1024 * 1024) + '"}}\\n');`,
          `process.stdout.write('{"method":"after","params":{}}\\n');`,
          `process.stdin.resume();`,
          `process.stdin.on("end", () => process.exit(0));`,
        ].join("\n"),
      );
      const host = testHost({
        clientVersion: "0.2.0",
        env: { ...process.env, ARCUE_CODEX_PATH: script, SHELL: "/bin/false" },
      });
      const { channel } = await host.start("codex");
      const heads: string[] = [];
      channel.onOversized?.((head) => heads.push(head));
      const after = await new Promise<string>((resolve) => channel.onLine(resolve));
      expect(after).toBe('{"method":"after","params":{}}');
      expect(heads).toHaveLength(1);
      expect(heads[0]).toMatch(/^\{"method":"big"/);
      const pid = Number(await readFile(pidFile, "utf8"));
      const closed = new Promise<void>((resolve) => channel.onClose(() => resolve()));
      channel.close();
      await closed;
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(running(pid)).toBe(false);
    },
    30_000,
  );
});

describe("starting Codex on each system", () => {
  const native = { command: "codex", args: ["app-server"], env: {}, unset: [] };

  it("prefers the sandbox that needs no administrator on Windows, after what runs Codex", () => {
    expect(withPlatformOptions(native, "win32").args).toEqual(["app-server", "-c", "features.prefer_mxc=true"]);
    const script = { command: "node", args: ["C:\\npm\\codex.js", "app-server"], env: {}, unset: [] };
    expect(withPlatformOptions(script, "win32").args).toEqual([
      "C:\\npm\\codex.js",
      "app-server",
      "-c",
      "features.prefer_mxc=true",
    ]);
  });

  it("starts Codex as it is elsewhere", () => {
    expect(withPlatformOptions(native, "darwin")).toBe(native);
    expect(withPlatformOptions(native, "linux")).toBe(native);
  });
});
