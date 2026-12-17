import { readFile, realpath, rename, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fake } from "@arcue/platform-node/test/fake-codex";
import { z } from "zod";
import { toolConfig, withDesktopTools } from "../scripts/desktop-tools.ts";
import { desktopEnv } from "./environment.ts";

// Run inside the fake provider, using each thread's own MCP configuration and the turn id from its notes.
const work = await realpath(process.env.FAKE_CODEX_CAPTURE ?? "");
if (dirname(work) !== (await realpath(tmpdir())) || !/^arcue-chat-[\w-]+$/.test(basename(work))) {
  throw new Error("The edit scenario needs its own temporary profile.");
}
const data = join(work, "data");
const folder = join(work, "game");
if ((await realpath(folder)) !== folder) throw new Error("Expected an isolated fixture folder.");
const file = join(folder, "beetle.fbx");
const electron = createRequire(import.meta.url)("electron") as string;
const cli = resolve(import.meta.dirname, "../../cli/dist/arcue.js");
const script = fake.onTurn;
type Turn = Parameters<typeof script>[0];

async function save(name: "first" | "second" | "animation") {
  const temp = join(work, `${name}.tmp`);
  await writeFile(temp, await readFile(join(work, `${name}.fbx`)), { flag: "wx" });
  await rename(temp, file);
}

async function tool(turn: Turn, name: "inspect_model" | "open_model", args: Record<string, unknown>) {
  const config = toolConfig.parse(turn.config).mcp_servers.arcue;
  if (
    !isDeepStrictEqual(config.args, [cli, "mcp", "--core", "desktop"]) ||
    (await realpath(config.command)) !== (await realpath(electron)) ||
    (await realpath(config.cwd)) !== folder ||
    !config.env.ARCUE_CHAT_ID ||
    !isDeepStrictEqual(config.env, {
      ARCUE_USER_DATA: data,
      ELECTRON_RUN_AS_NODE: "1",
      ARCUE_CHAT_ID: config.env.ARCUE_CHAT_ID,
    })
  ) {
    throw new Error("The provider received the wrong desktop tools.");
  }
  const item = { type: "mcpToolCall", id: `${turn.turnId}-verify`, server: "arcue", tool: name };
  turn.item({ ...item, status: "inProgress" }, "started");
  const result = await withDesktopTools(
    electron,
    config.args,
    desktopEnv(data, config.env),
    (client) => client.callTool({ name, arguments: { path: file, ...args } }),
    folder,
  );
  turn.item({ ...item, status: result.isError ? "failed" : "completed" });
  if (result.isError) throw new Error(JSON.stringify(result.content));
  return result;
}

async function edit(turn: Turn, step: "second" | "animation") {
  const { text } = z.object({ text: z.string() }).parse(turn.input[1]);
  const message = /Comparison turn for open_model: "(arcue:user:[\w-]+)"/.exec(text)?.[1];
  if (!message) throw new Error("The provider did not receive a comparison origin.");
  await save(step);
  const proof = await tool(turn, "open_model", { turn: message, compare: true });
  await writeFile(join(work, `${step}.json`), JSON.stringify(proof));
}

function reply(turn: Turn, text: string) {
  const id = `${turn.turnId}-reply`;
  turn.item({ type: "agentMessage", id, text: "" }, "started");
  turn.delta(id, text);
  turn.item({ type: "agentMessage", id, text });
  turn.complete();
}

fake.onTurn = async (turn) => {
  try {
    const { text } = z.object({ text: z.string() }).parse(turn.input[0]);
    if (text === "List clips as a table") {
      const result = await tool(turn, "inspect_model", { json: true });
      const [info] = z
        .array(z.object({ text: z.string() }))
        .min(1)
        .parse(result.content);
      const { clips } = z
        .object({ clips: z.array(z.object({ displayName: z.string(), frames: z.number() })) })
        .parse(JSON.parse(info?.text ?? ""));
      reply(
        turn,
        [
          "| Clip | Frames |",
          "| --- | ---: |",
          ...clips.map((clip) => `| ${clip.displayName} | ${clip.frames} |`),
        ].join("\n"),
      );
      return;
    }
    if (text === "Lift just frame 12") {
      await edit(turn, "animation");
      reply(turn, "I compared the lifted pose with the previous walk.");
      return;
    }
    await script({
      ...turn,
      request: async (method, params) => {
        await save("first");
        const answer = await turn.request(method, params);
        await edit(turn, "second");
        return answer;
      },
    });
  } catch (error) {
    await writeFile(join(work, "provider-error.txt"), String(error));
    turn.complete("failed", { message: String(error) });
  }
};
