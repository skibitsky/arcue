import { lstat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { toNativePath } from "@arcue/platform-node";
import type { WindowTabs } from "../shared/ipc";
import { isAssetPath } from "./args";

/**
 * Shows a model file in the system's file manager, as a window asks for one of its tabs. Only the model file of a tab
 * the window reported, at an absolute path where a file exists, is shown; anything else returns false.
 */
export async function revealModel(path: string, tabs: WindowTabs, show: (native: string) => void): Promise<boolean> {
  if (!tabs.tabs.some((tab) => tab.path === path)) return false;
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
