import { lstat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { toNativePath } from "@arcue/platform-node";
import { isAssetPath } from "./args";

/**
 * Shows a model file in the system's file manager, as a window asks for one of its tabs. Only an absolute path to a
 * model file that exists is shown; anything else returns false.
 */
export async function revealModel(path: string, show: (native: string) => void): Promise<boolean> {
  const native = nativeOf(path);
  if (native === null || !isAbsolute(native) || !isAssetPath(native)) return false;
  const stats = await lstat(native).catch(() => null);
  if (!stats?.isFile()) return false;
  show(native);
  return true;
}

function nativeOf(path: string): string | null {
  try {
    return toNativePath(path);
  } catch {
    return null;
  }
}
