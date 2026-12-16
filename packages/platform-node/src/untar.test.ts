import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { type TarEntry, tarGz } from "./test-archives";
import { ArchiveError, extractTarGz } from "./untar";

const folders: string[] = [];

async function tempFolder(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "arcue-untar-"));
  folders.push(folder);
  return folder;
}

async function extract(entries: TarEntry[] | Buffer, maxBytes = 1_000_000) {
  const folder = await tempFolder();
  const archive = join(folder, "archive.tgz");
  await writeFile(archive, Buffer.isBuffer(entries) ? entries : tarGz(entries));
  const into = join(folder, "out");
  const written = await extractTarGz(archive, into, { strip: "package/", maxBytes });
  return { into, written };
}

afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

describe("extractTarGz", () => {
  it("writes the files under the prefix with their folders and modes", async () => {
    const big = Buffer.alloc(200_000, 7);
    const { into, written } = await extract([
      { name: "package/", type: "5", mode: 0o755 },
      { name: "package/vendor/bin/codex", data: "#!/bin/sh\n", mode: 0o755 },
      { name: "package/vendor/big.bin", data: big },
      { name: "package/empty.txt" },
    ]);
    expect(written).toEqual(["vendor/bin/codex", "vendor/big.bin", "empty.txt"]);
    expect(await readFile(join(into, "vendor/bin/codex"), "utf8")).toBe("#!/bin/sh\n");
    expect((await readFile(join(into, "vendor/big.bin"))).equals(big)).toBe(true);
    expect((await stat(join(into, "empty.txt"))).size).toBe(0);
    if (process.platform !== "win32") expect((await stat(join(into, "vendor/bin/codex"))).mode & 0o777).toBe(0o755);
  });

  it("takes long paths from pax and GNU headers", async () => {
    const long = `package/${"deep/".repeat(30)}file.txt`;
    const { into, written } = await extract([
      { name: "package/short-pax", data: "pax", paxPath: long },
      { name: "package/short-gnu", data: "gnu", longName: long.replace("file", "other") },
    ]);
    expect(written).toEqual([long.slice(8), long.slice(8).replace("file", "other")]);
    expect(await readFile(join(into, long.slice(8)), "utf8")).toBe("pax");
  });

  it.each([
    ["a path that climbs out", { name: "package/../../evil.txt", data: "x" }],
    ["an absolute path", { name: "/etc/evil", data: "x" }],
    ["a path outside the prefix", { name: "other/file.txt", data: "x" }],
    ["a drive path", { name: "C:/evil.txt", data: "x" }],
    ["a backslash path", { name: "package\\..\\evil.txt", data: "x" }],
    ["a stream name", { name: "package/file.txt:hidden", data: "x" }],
    ["a symbolic link", { name: "package/link", type: "2" }],
    ["a hard link", { name: "package/link", type: "1" }],
    ["a device", { name: "package/device", type: "3" }],
    ["a pax path that climbs out", { name: "package/ok", data: "x", paxPath: "package/../../evil" }],
  ])("refuses %s", async (_label, entry) => {
    await expect(extract([entry])).rejects.toBeInstanceOf(ArchiveError);
  });

  it("refuses an archive that unpacks to more than allowed, a damaged one and a cut one", async () => {
    await expect(extract([{ name: "package/a", data: Buffer.alloc(2000) }], 1000)).rejects.toThrow(
      "more than expected",
    );
    const damaged = tarGz([{ name: "package/a", data: "x" }]);
    const raw = gunzipSync(damaged);
    raw[0] = "b".charCodeAt(0);
    await expect(extract(gzipSync(raw))).rejects.toThrow("damaged");
    const whole = gunzipSync(tarGz([{ name: "package/a", data: Buffer.alloc(3000) }]));
    await expect(extract(gzipSync(whole.subarray(0, 1024)))).rejects.toThrow("ends early");
    await expect(extract(Buffer.from("not gzip"))).rejects.toThrow("could not be read");
  });
});
