import { readdir, readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ARCUE_CHAT_HIDDEN_TOOLS, type CoreKind, compositionFileSchema, roundDataSchema } from "@arcue/protocol";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/server/validators/ajv";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { parseArgs, USAGE } from "./args";
import { createArcueMcpServer } from "./mcp";

const guide = fileURLToPath(new URL("../../../skills/arcue-app/", import.meta.url));
const toolInput = z.looseObject({
  type: z.literal("object"),
  properties: z.record(z.string(), z.looseObject({})).optional(),
});

async function example(file: string): Promise<unknown> {
  const text = await readFile(join(guide, file), "utf8");
  const blocks = [...text.matchAll(/```json\r?\n([\s\S]*?)\r?\n```/g)];
  expect(blocks, `JSON example in ${file}`).toHaveLength(1);
  return JSON.parse(blocks[0]?.[1] ?? "null");
}

async function exampleValidator(core: CoreKind) {
  const unused = async () => {
    throw new Error("Listing tools must not open a model or start a host.");
  };
  const server = createArcueMcpServer({
    core,
    userData: guide,
    view: "guide",
    cwd: guide,
    importWorkerEntry: "",
    version: "test",
    startServe: unused,
    cardHtml: unused,
    viewHtml: unused,
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "guide", version: "1" });
  try {
    await server.connect(serverSide);
    await client.connect(clientSide);
    const { tools } = await client.listTools();
    const validator = new AjvJsonSchemaValidator();
    const inputs = new Map(
      tools
        .filter(({ name }) => !ARCUE_CHAT_HIDDEN_TOOLS.includes(name))
        .map(({ name, inputSchema }) => [
          name,
          validator.getValidator({ ...toolInput.parse(inputSchema), additionalProperties: false }),
        ]),
    );
    return (name: string, args: Record<string, unknown>) => {
      const validate = inputs.get(name);
      if (!validate) return `${name} is unavailable in ${core} chat.`;
      const result = validate(args);
      if (!result.valid) return result.errorMessage;
      if (typeof args.path === "string" && !isAbsolute(args.path)) return "Chat requires an absolute path.";
      if (name === "inspect_model" && args.json !== true) return "The full inspection requires json: true.";
    };
  } finally {
    await client.close();
    await server.close();
  }
}

/** Every `arcue …` command the guide shows, in inline code or in code blocks. */
async function commandsInGuide(): Promise<string[]> {
  const entries = await readdir(guide, { recursive: true, withFileTypes: true });
  const commands: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    let inBlock = false;
    for (const line of (await readFile(join(entry.parentPath, entry.name), "utf8")).split("\n")) {
      if (line.trimStart().startsWith("```")) inBlock = !inBlock;
      else if (inBlock) commands.push(line.trim());
      else commands.push(...[...line.matchAll(/`([^`]+)`/g)].map((code) => code[1] ?? ""));
    }
  }
  return commands.filter((code) => code.startsWith("arcue "));
}

/**
 * The command's arguments with every optional `[part]` given, and each `<placeholder>` replaced by a value of the kind
 * it stands for.
 */
function argumentsOf(command: string): string[] {
  const words = [...command.replaceAll(/[[\]]/g, "").matchAll(/"([^"]*)"|(\S+)/g)].map(
    (word) => word[1] ?? word[2] ?? "",
  );
  return words
    .slice(1)
    .map((word, index, all) =>
      /^<.+>$/.test(word) ? (["--frame", "--port"].includes(all[index - 1] ?? "") ? "12" : "Hero.fbx") : word,
    );
}

describe("the agent guide's references", () => {
  it("show only commands the command line accepts", async () => {
    const commands = await commandsInGuide();

    expect(commands.length).toBeGreaterThanOrEqual(4);
    for (const command of commands) {
      const args = argumentsOf(command);
      if (args.length === 1)
        expect(USAGE, `${command} names no command`).toMatch(new RegExp(`^  arcue ${args[0]}\\b`, "m"));
      else expect(() => parseArgs(args), command).not.toThrow();
    }
  });

  it("give examples of round.json and composition.json that Arcue's schemas accept", async () => {
    expect(roundDataSchema.safeParse(await example("references/round-json.md")).error).toBeUndefined();
    expect(compositionFileSchema.safeParse(await example("references/composition.md")).error).toBeUndefined();
  });

  it.each(["desktop", "serve"] as const)("give calls the %s chat can make for the example round", async (core) => {
    const error = await exampleValidator(core);
    const calls = z
      .array(z.strictObject({ name: z.string(), arguments: z.record(z.string(), z.unknown()) }))
      .parse(await example("SKILL.md"));
    const round = roundDataSchema.parse(await example("references/round-json.md"));
    const [comment] = round.comments;
    if (!comment?.time || !("frame" in comment.time)) throw new Error("The example needs a comment at a frame.");
    const path = `/project/${round.asset.path}`;
    const { clip, frame } = comment.time;
    for (const { name, arguments: args } of calls) expect(error(name, args), name).toBeUndefined();
    expect(calls).toEqual(
      expect.arrayContaining([
        { name: "list_models", arguments: {} },
        { name: "get_comments", arguments: { path, comments: [comment.id] } },
        { name: "inspect_model", arguments: { path, json: true } },
        { name: "open_model", arguments: { path, clip, frame, compare: true } },
        { name: "screenshot", arguments: { path, comment: comment.id } },
      ]),
    );
    expect(error("send_round", { path })).toContain("unavailable");
    expect(error("open_model", { path, clip, frame: -1 })).toBeDefined();
    expect(error("inspect_model", { path, "--json": true })).toContain("additional");
    expect(error("inspect_model", { path })).toContain("json: true");
    expect(error("get_comments", { path: round.asset.path })).toContain("absolute");
    expect(error("screenshot", { path, comment: String(comment.number) })).toBeDefined();
  });
});
