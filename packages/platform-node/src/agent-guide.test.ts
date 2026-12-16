import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import { ARCUE_CHAT_HIDDEN_TOOLS, ARCUE_TOOL_TITLES } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import { ARCUE_GUIDE } from "./agent-guide";

describe("ARCUE_GUIDE", () => {
  it("names only tools available to agent chat", () => {
    const skill = ARCUE_GUIDE.files["SKILL.md"] ?? "";
    const named = [...skill.matchAll(/`([a-z]+_[a-z_]+)`/g)].map((match) => match[1] ?? "");
    expect(named.length).toBeGreaterThan(0);
    const available = Object.keys(ARCUE_TOOL_TITLES).filter((name) => !ARCUE_CHAT_HIDDEN_TOOLS.includes(name));
    for (const tool of named) expect(available).toContain(tool);
  });

  it("ships the checked files, including links inside the references", async () => {
    const files = Object.keys(ARCUE_GUIDE.files);
    const linked = new Set<string>();
    for (const [file, text] of Object.entries(ARCUE_GUIDE.files)) {
      const source = new URL(`../../../skills/${ARCUE_GUIDE.name}/${file}`, import.meta.url);
      expect(text, file).toBe(await readFile(source, "utf8"));
      for (const [, link] of text.matchAll(/\]\(([^)]+)\)/g)) {
        const path = posix.join(posix.dirname(file), link ?? "");
        expect(files, file).toContain(path);
        linked.add(path);
      }
    }
    expect(linked).toEqual(new Set(files.filter((file) => file !== "SKILL.md")));
  });
});
