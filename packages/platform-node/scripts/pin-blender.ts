import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { BLENDER_FILES, BLENDER_PLATFORMS } from "../src/blender-release.ts";

const USAGE = "Usage: pin-blender <version>, such as 5.2.6";
const RELEASES = "https://download.blender.org/release";
const releasePath = fileURLToPath(new URL("../src/blender-release.ts", import.meta.url));

async function text(url: string): Promise<string> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not read ${url}: HTTP ${response.status}.`);
  return response.text();
}

/** How many bytes a file takes, from the size blender.org answers a request for its first byte with. */
async function size(url: string): Promise<number> {
  const response = await fetch(url, { headers: { Range: "bytes=0-0" } });
  await response.body?.cancel();
  const total = Number(/\/(\d+)$/.exec(response.headers.get("content-range") ?? "")?.[1]);
  if (response.status !== 206 || !Number.isSafeInteger(total) || total <= 0) {
    throw new Error(`blender.org didn't say how large ${url} is.`);
  }
  return total;
}

/**
 * Pins a Blender release: the checksums blender.org publishes beside its downloads, over HTTPS, and each download's
 * size, which the app checks every download against.
 */
async function main(): Promise<void> {
  const version = process.argv[2];
  const series = /^(\d+\.\d+)\.\d+$/.exec(version ?? "")?.[1];
  if (!version || !series) throw new Error(USAGE);
  const folder = `${RELEASES}/Blender${series}`;
  const sums = new Map<string, string>();
  for (const line of (await text(`${folder}/blender-${version}.sha256`)).split("\n")) {
    const match = /^([0-9a-f]{64})\s+\*?(\S+)$/.exec(line.trim());
    if (match?.[1] && match[2]) sums.set(match[2], match[1]);
  }
  const lines: string[] = [];
  for (const platform of BLENDER_PLATFORMS) {
    const { name, extension } = BLENDER_FILES[platform];
    const file = `blender-${version}-${name}${extension}`;
    const sha256 = sums.get(file);
    if (!sha256) throw new Error(`blender.org lists no checksum for ${file}.`);
    const url = `${folder}/${file}`;
    lines.push(`    "${platform}": {`, `      url: "${url}",`, `      sha256: "${sha256}",`);
    lines.push(`      bytes: ${await size(url)},`, "    },");
  }
  const current = await readFile(releasePath, "utf8");
  const start = current.indexOf("export const BLENDER_RELEASE");
  if (start === -1) throw new Error(`${releasePath} has no BLENDER_RELEASE.`);
  const pinned = [
    "export const BLENDER_RELEASE: BlenderRelease = {",
    `  version: "${version}",`,
    "  files: {",
    ...lines,
    "  },",
    "};",
    "",
  ].join("\n");
  await writeFile(releasePath, `${current.slice(0, start)}${pinned}`);
  console.log(`Pinned Blender ${version}.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
