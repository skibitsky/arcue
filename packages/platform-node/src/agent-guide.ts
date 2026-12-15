import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import blender from "../../../skills/arcue-app/references/blender.md?raw";
import composition from "../../../skills/arcue-app/references/composition.md?raw";
import roundJson from "../../../skills/arcue-app/references/round-json.md?raw";
import skill from "../../../skills/arcue-app/SKILL.md?raw";

/** An Agent Skill: its name, which is its folder's, and its files by path in that folder. */
export interface AgentSkill {
  name: string;
  files: Readonly<Record<string, string>>;
}

/** The skill Arcue gives agents in its chat: how to work on a model with the person through Arcue's tools. */
export const ARCUE_GUIDE: AgentSkill = {
  name: "arcue-app",
  files: {
    "SKILL.md": skill,
    "references/blender.md": blender,
    "references/composition.md": composition,
    "references/round-json.md": roundJson,
  },
};

/**
 * Writes the skill into its folder in `skills`, unless that folder already holds exactly its files, as when another
 * window's core wrote it. Files an earlier version wrote that this one doesn't have go.
 */
export async function writeSkill(skills: string, skill: AgentSkill): Promise<void> {
  const folder = join(skills, skill.name);
  if (await holds(folder, skill.files)) return;
  await rm(folder, { recursive: true, force: true });
  for (const [path, text] of Object.entries(skill.files)) {
    const file = join(folder, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
  }
}

async function holds(folder: string, files: Readonly<Record<string, string>>): Promise<boolean> {
  let found: string[];
  try {
    found = (await readdir(folder, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name));
  } catch {
    return false;
  }
  if (found.length !== Object.keys(files).length) return false;
  for (const [path, text] of Object.entries(files)) {
    const existing = await readFile(join(folder, path), "utf8").catch(() => null);
    if (existing !== text) return false;
  }
  return true;
}
