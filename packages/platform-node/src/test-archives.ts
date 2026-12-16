import { gzipSync } from "node:zlib";

export interface TarEntry {
  name: string;
  data?: string | Buffer;
  type?: string;
  mode?: number;
  /** A pax header with this path goes first, as tar writes for long paths. */
  paxPath?: string;
  /** A GNU long name entry with this path goes first. */
  longName?: string;
}

function header(name: string, size: number, type: string, mode: number): Buffer {
  const block = Buffer.alloc(512);
  block.write(name.slice(0, 100), 0, "utf8");
  block.write(`${mode.toString(8).padStart(7, "0")}\0`, 100, "ascii");
  block.write("0000000\0", 108, "ascii");
  block.write("0000000\0", 116, "ascii");
  block.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "ascii");
  block.write("00000000000\0", 136, "ascii");
  block.write("        ", 148, "ascii");
  block.write(type, 156, "ascii");
  block.write("ustar\0", 257, "ascii");
  block.write("00", 263, "ascii");
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return block;
}

function padded(data: Buffer): Buffer {
  return Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}

/** A gzipped tar archive of the entries, as npm packs a package. */
export function tarGz(entries: TarEntry[], options: { end?: boolean } = {}): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    if (entry.paxPath !== undefined) {
      const record = ` path=${entry.paxPath}\n`;
      let length = record.length + 1;
      while (`${length}${record}`.length !== length) length = `${length}${record}`.length;
      const pax = Buffer.from(`${length}${record}`);
      parts.push(header("PaxHeader", pax.length, "x", 0o644), padded(pax));
    }
    if (entry.longName !== undefined) {
      const long = Buffer.from(`${entry.longName}\0`);
      parts.push(header("././@LongLink", long.length, "L", 0o644), padded(long));
    }
    const data = Buffer.from(entry.data ?? "");
    parts.push(header(entry.name, data.length, entry.type ?? "0", entry.mode ?? 0o644), padded(data));
  }
  if (options.end ?? true) parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}
