import { renameSync } from "node:fs";
import { rename } from "node:fs/promises";

/** How many times a rename is tried while Windows reports a file busy. */
const RENAME_ATTEMPTS = 5;
const BUSY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

/** Windows refuses a rename while another program, such as a virus scanner, holds the file open; it retries. */
export async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (!retried(error, attempt)) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs(attempt)));
    }
  }
}

/** `renameWithRetry` for synchronous work, which blocks the thread while it waits between tries. */
export function renameSyncWithRetry(from: string, to: string): void {
  for (let attempt = 1; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      if (!retried(error, attempt)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, retryDelayMs(attempt));
    }
  }
}

function retried(error: unknown, attempt: number): boolean {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return attempt < RENAME_ATTEMPTS && typeof code === "string" && BUSY_CODES.has(code);
}

function retryDelayMs(attempt: number): number {
  return attempt * 20;
}
