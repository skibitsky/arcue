import { ArcueError } from "@arcue/protocol";
import { basename, dirname, joinPath, normalizePath } from "./paths";
import type { DirectoryEntry, FileStat, Platform } from "./platform";

/**
 * The platform as an earlier version saw it: each of `copies`, by its absolute path, reads from the copy Arcue kept of
 * it, and lists in its folder even where it is gone, as do the folders it was in. A path `hidden` names, which the
 * version did not have, is not there. Every other path is the platform's own.
 */
export function withCopies(
  platform: Platform,
  copies: ReadonlyMap<string, string>,
  hidden: (path: string) => boolean = () => false,
): Platform {
  const byPath = new Map([...copies].map(([path, copy]) => [normalizePath(path), copy]));
  const folders = new Set<string>();
  for (const path of byPath.keys()) {
    for (let folder = dirname(path); !folders.has(folder); folder = dirname(folder)) {
      folders.add(folder);
      if (dirname(folder) === folder) break;
    }
  }
  const copyOf = (path: string) => byPath.get(normalizePath(path));
  const gone = (path: string) => copyOf(path) === undefined && hidden(normalizePath(path));
  const missing = (path: string) => new ArcueError("not-found", `${normalizePath(path)} does not exist.`);
  const folder: FileStat = { kind: "directory", size: 0, modifiedMs: 0 };
  const overrides: Partial<Platform> = {
    readFile: async (path) => {
      if (gone(path)) throw missing(path);
      return platform.readFile(copyOf(path) ?? path);
    },
    readText: async (path) => {
      if (gone(path)) throw missing(path);
      return platform.readText(copyOf(path) ?? path);
    },
    exists: async (path) =>
      copyOf(path) !== undefined || folders.has(normalizePath(path)) || (!gone(path) && platform.exists(path)),
    stat: async (path) => {
      if (gone(path)) return null;
      const stat = await platform.stat(copyOf(path) ?? path);
      return stat ?? (folders.has(normalizePath(path)) ? folder : null);
    },
    list: async (path) => {
      const inside = normalizePath(path);
      const entries: DirectoryEntry[] = (await platform.list(path).catch(() => [])).filter(
        (entry) => entry.kind !== "file" || !gone(joinPath(inside, entry.name)),
      );
      const names = new Set(entries.map((entry) => entry.name));
      const add = (name: string, kind: DirectoryEntry["kind"]) => {
        if (names.has(name)) return;
        entries.push({ name, kind });
        names.add(name);
      };
      for (const copy of byPath.keys()) if (dirname(copy) === inside) add(basename(copy), "file");
      for (const child of folders) if (child !== inside && dirname(child) === inside) add(basename(child), "directory");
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
