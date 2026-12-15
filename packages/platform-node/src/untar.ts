import { createReadStream } from "node:fs";
import { chmod, type FileHandle, mkdir, open } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { createGunzip } from "node:zlib";

const BLOCK = 512;

/** Why an archive could not be unpacked. */
export class ArchiveError extends Error {
  override readonly name = "ArchiveError";
}

export interface ExtractOptions {
  /** A path prefix every entry must start with, which is dropped, such as "package/". */
  strip: string;
  /** The most bytes the files may hold together. */
  maxBytes: number;
}

interface Entry {
  path: string;
  type: string;
  size: number;
  mode: number;
}

/**
 * Writes the files of a gzipped tar archive into a folder, making their folders as needed, and returns the paths
 * written. Only plain files and folders are taken, and only at paths inside the folder: links, devices and paths that
 * climb out are refused, as are entries outside `strip`. Files are written as they stream, so the archive is never held
 * in memory.
 */
export async function extractTarGz(archive: string, into: string, options: ExtractOptions): Promise<string[]> {
  const written: string[] = [];
  const made = new Set<string>();
  let total = 0;
  let pending: Buffer = Buffer.alloc(0);
  let entry: Entry | null = null;
  let remaining = 0;
  let padding = 0;
  let file: FileHandle | null = null;
  let meta: Buffer[] | null = null;
  let nextPath: string | null = null;
  let ended = false;

  const begin = async (header: Buffer): Promise<void> => {
    const parsed = parseHeader(header);
    const longPath = nextPath;
    nextPath = null;
    remaining = parsed.size;
    padding = (BLOCK - (parsed.size % BLOCK)) % BLOCK;
    if (parsed.type === "x" || parsed.type === "L" || parsed.type === "g" || parsed.type === "K") {
      if (parsed.size > 1024 * 1024) throw new ArchiveError("An archive header is too large.");
      entry = parsed;
      meta = [];
      return;
    }
    const path = safePath(longPath ?? parsed.path, options.strip);
    entry = { ...parsed, path };
    if (parsed.type === "5") {
      if (path !== "") await makeFolder(join(into, path));
      entry = null;
      return;
    }
    if (parsed.type !== "0" && parsed.type !== "\0") {
      throw new ArchiveError(`The archive holds an entry Arcue doesn't unpack: ${parsed.path}`);
    }
    if (path === "") throw new ArchiveError("The archive holds a file without a name.");
    total += parsed.size;
    if (total > options.maxBytes) throw new ArchiveError("The archive unpacks to more than expected.");
    const target = join(into, path);
    await makeFolder(dirname(target));
    file = await open(target, "w");
    written.push(path);
  };

  const makeFolder = async (folder: string): Promise<void> => {
    if (made.has(folder)) return;
    await mkdir(folder, { recursive: true });
    made.add(folder);
  };

  const finishEntry = async (): Promise<void> => {
    const done = entry;
    entry = null;
    if (meta && done) {
      const data = Buffer.concat(meta);
      meta = null;
      if (done.type === "x") nextPath = paxPath(data) ?? nextPath;
      else if (done.type === "L") nextPath = data.toString("utf8").replace(/\0.*$/s, "");
      return;
    }
    if (file && done) {
      await file.close();
      file = null;
      if (process.platform !== "win32") await chmod(join(into, done.path), done.mode & 0o755);
    }
  };

  const consume = async (chunk: Buffer): Promise<void> => {
    let offset = 0;
    while (offset < chunk.length && !ended) {
      if (entry && remaining > 0) {
        const take = Math.min(remaining, chunk.length - offset);
        const part = chunk.subarray(offset, offset + take);
        if (meta) meta.push(Buffer.from(part));
        else if (file) await writeAll(file, part);
        remaining -= take;
        offset += take;
        if (remaining === 0) await finishEntry();
        continue;
      }
      if (entry && remaining === 0) await finishEntry();
      if (padding > 0) {
        const skip = Math.min(padding, chunk.length - offset);
        padding -= skip;
        offset += skip;
        continue;
      }
      const need = BLOCK - pending.length;
      const take = Math.min(need, chunk.length - offset);
      pending =
        pending.length === 0
          ? chunk.subarray(offset, offset + take)
          : Buffer.concat([pending, chunk.subarray(offset, offset + take)]);
      offset += take;
      if (pending.length < BLOCK) continue;
      const header = Buffer.from(pending);
      pending = Buffer.alloc(0);
      if (header.every((byte) => byte === 0)) {
        ended = true;
        break;
      }
      await begin(header);
      if (entry && remaining === 0) await finishEntry();
    }
  };

  try {
    const stream = createReadStream(archive).pipe(createGunzip());
    for await (const chunk of stream) {
      if (!Buffer.isBuffer(chunk)) throw new ArchiveError("The archive could not be read.");
      await consume(chunk);
      if (ended) {
        stream.destroy();
        break;
      }
    }
  } catch (error) {
    if (error instanceof ArchiveError) throw error;
    throw new ArchiveError(`The archive could not be read: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    const handle = file as FileHandle | null;
    if (handle) await handle.close().catch(() => undefined);
  }
  if (!ended && (entry !== null || remaining > 0 || pending.length > 0)) {
    throw new ArchiveError("The archive ends early.");
  }
  return written;
}

async function writeAll(file: FileHandle, data: Buffer): Promise<void> {
  let offset = 0;
  while (offset < data.length) {
    const { bytesWritten } = await file.write(data, offset, data.length - offset);
    offset += bytesWritten;
  }
}

function parseHeader(header: Buffer): Entry {
  const stored = octal(header.subarray(148, 156));
  let sum = 0;
  for (let index = 0; index < BLOCK; index++) sum += index >= 148 && index < 156 ? 32 : (header[index] ?? 0);
  if (stored !== sum) throw new ArchiveError("The archive is damaged.");
  const name = text(header.subarray(0, 100));
  const ustar = text(header.subarray(257, 263)) === "ustar";
  const prefix = ustar ? text(header.subarray(345, 500)) : "";
  return {
    path: prefix ? `${prefix}/${name}` : name,
    type: String.fromCharCode(header[156] ?? 0),
    size: size(header.subarray(124, 136)),
    mode: octal(header.subarray(100, 108)),
  };
}

function text(field: Buffer): string {
  const end = field.indexOf(0);
  return field.subarray(0, end === -1 ? field.length : end).toString("utf8");
}

function octal(field: Buffer): number {
  const digits = text(field).trim();
  if (!/^[0-7]*$/.test(digits)) throw new ArchiveError("The archive is damaged.");
  return digits === "" ? 0 : Number.parseInt(digits, 8);
}

function size(field: Buffer): number {
  if (((field[0] ?? 0) & 0x80) === 0) return octal(field);
  let value = 0;
  for (let index = 1; index < field.length; index++) value = value * 256 + (field[index] ?? 0);
  if (!Number.isSafeInteger(value)) throw new ArchiveError("An archive entry is too large.");
  return value;
}

/** The `path` record of a pax extended header. */
function paxPath(data: Buffer): string | null {
  let offset = 0;
  let found: string | null = null;
  while (offset < data.length) {
    const space = data.indexOf(32, offset);
    if (space === -1) break;
    const length = Number.parseInt(data.subarray(offset, space).toString("ascii"), 10);
    if (!Number.isSafeInteger(length) || length <= 0 || offset + length > data.length) break;
    const record = data.subarray(space + 1, offset + length - 1).toString("utf8");
    const equals = record.indexOf("=");
    if (equals !== -1 && record.slice(0, equals) === "path") found = record.slice(equals + 1);
    offset += length;
  }
  return found;
}

/** The entry's path inside the folder, without `strip`, or a refusal for a path that could leave it. */
function safePath(raw: string, strip: string): string {
  if (raw.includes("\\") || raw.includes("\0") || /^[a-zA-Z]:/.test(raw) || raw.startsWith("/")) {
    throw new ArchiveError(`The archive holds a path Arcue doesn't unpack: ${raw}`);
  }
  const normal = posix.normalize(raw);
  if (normal !== strip.replace(/\/$/, "") && !normal.startsWith(strip)) {
    throw new ArchiveError(`The archive holds a path outside ${strip}: ${raw}`);
  }
  const inside = normal.slice(strip.length).replace(/\/$/, "");
  if (inside.split("/").some((segment) => segment === ".." || segment.includes(":"))) {
    throw new ArchiveError(`The archive holds a path Arcue doesn't unpack: ${raw}`);
  }
  return inside === "." ? "" : inside;
}
