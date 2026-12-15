import { basename, dirname, normalizePath } from "./paths";
import type { DirectoryEntry, Platform } from "./platform";

/**
 * The platform as an earlier version saw it: each of `copies`, by its absolute path, reads from the copy Arcue kept of
 * it, and lists in its folder even where it is gone. Every other path is the platform's own.
 */
export function withCopies(platform: Platform, copies: ReadonlyMap<string, string>): Platform {
  const byPath = new Map([...copies].map(([path, copy]) => [normalizePath(path), copy]));
  const copyOf = (path: string) => byPath.get(normalizePath(path));
  const overrides: Partial<Platform> = {
    readFile: (path) => platform.readFile(copyOf(path) ?? path),
    readText: (path) => platform.readText(copyOf(path) ?? path),
    exists: async (path) => copyOf(path) !== undefined || platform.exists(path),
    stat: (path) => platform.stat(copyOf(path) ?? path),
    list: async (folder) => {
      const entries: DirectoryEntry[] = await platform.list(folder).catch(() => []);
      const names = new Set(entries.map((entry) => entry.name));
      const inside = normalizePath(folder);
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
