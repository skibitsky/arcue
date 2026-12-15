import { ArcueError } from "@arcue/protocol";
import { basename, dirname, joinPath, normalizePath } from "./paths";
import type { DirectoryEntry, Platform } from "./platform";

/**
 * The platform as an earlier version saw it: each of `copies`, by its absolute path, reads from the copy Arcue kept of
 * it, and lists in its folder even where it is gone. A path `hidden` names, which the version did not have, is not
 * there. Every other path is the platform's own.
 */
export function withCopies(
  platform: Platform,
  copies: ReadonlyMap<string, string>,
  hidden: (path: string) => boolean = () => false,
): Platform {
  const byPath = new Map([...copies].map(([path, copy]) => [normalizePath(path), copy]));
  const copyOf = (path: string) => byPath.get(normalizePath(path));
  const gone = (path: string) => copyOf(path) === undefined && hidden(normalizePath(path));
  const missing = (path: string) => new ArcueError("not-found", `${normalizePath(path)} does not exist.`);
  const overrides: Partial<Platform> = {
    readFile: async (path) => {
      if (gone(path)) throw missing(path);
      return platform.readFile(copyOf(path) ?? path);
    },
    readText: async (path) => {
      if (gone(path)) throw missing(path);
      return platform.readText(copyOf(path) ?? path);
    },
    exists: async (path) => copyOf(path) !== undefined || (!gone(path) && platform.exists(path)),
    stat: async (path) => (gone(path) ? null : platform.stat(copyOf(path) ?? path)),
    list: async (folder) => {
      const inside = normalizePath(folder);
      const entries: DirectoryEntry[] = (await platform.list(folder).catch(() => [])).filter(
        (entry) => entry.kind !== "file" || !gone(joinPath(inside, entry.name)),
      );
      const names = new Set(entries.map((entry) => entry.name));
      for (const path of byPath.keys()) {
        const name = basename(path);
        if (dirname(path) !== inside || names.has(name)) continue;
        entries.push({ name, kind: "file" });
        names.add(name);
      }
      return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    },
  };
  return new Proxy(platform, {
    get(target, key) {
      if (typeof key === "string" && key in overrides) return overrides[key as keyof Platform];
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
