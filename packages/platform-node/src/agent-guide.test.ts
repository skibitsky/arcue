import { ARCUE_TOOL_TITLES } from "@arcue/protocol";
import { describe, expect, it } from "vitest";
import { ARCUE_GUIDE } from "./agent-guide";

describe("ARCUE_GUIDE", () => {
  it("names only Arcue's own tools, and links only files it holds", () => {
    const skill = ARCUE_GUIDE.files["SKILL.md"] ?? "";
    const named = [...skill.matchAll(/`([a-z]+_[a-z_]+)`/g)].map((match) => match[1] ?? "");
    expect(named.length).toBeGreaterThan(0);
    for (const tool of named) expect(Object.keys(ARCUE_TOOL_TITLES)).toContain(tool);
    for (const [, link] of skill.matchAll(/\]\(([^)]+)\)/g)) expect(Object.keys(ARCUE_GUIDE.files)).toContain(link);
  });
});
