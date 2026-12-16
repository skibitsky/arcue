import { createPublicKey, verify } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { CODEX_PLATFORMS } from "../src/codex-release.ts";

const USAGE = "Usage: pin-codex <version>";
const REGISTRY = "https://registry.npmjs.org";
const PACKAGE = "@openai/codex";
const releasePath = fileURLToPath(new URL("../src/codex-release.ts", import.meta.url));

interface RegistryKey {
  keyid: string;
  key: string;
  expires: string | null;
}

interface Dist {
  tarball: string;
  integrity: string;
  unpackedSize: number;
  signatures: { keyid: string; sig: string }[];
}

async function json(url: string): Promise<unknown> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not read ${url}: HTTP ${response.status}.`);
  return response.json();
}

/** Checks the registry's signature over the package's name, version and integrity with npm's public keys. */
function checkSignature(version: string, dist: Dist, keys: RegistryKey[]): void {
  const signed = `${PACKAGE}@${version}:${dist.integrity}`;
  const valid = dist.signatures.some((signature) => {
    const key = keys.find((entry) => entry.keyid === signature.keyid);
    if (!key || (key.expires !== null && Date.parse(key.expires) < Date.now())) return false;
    const publicKey = createPublicKey({ key: Buffer.from(key.key, "base64"), format: "der", type: "spki" });
    return verify("sha256", Buffer.from(signed), publicKey, Buffer.from(signature.sig, "base64"));
  });
  if (!valid) throw new Error(`The registry's signature for ${PACKAGE}@${version} does not verify.`);
}

async function main(): Promise<void> {
  const version = process.argv[2];
  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error(USAGE);
  const { keys } = (await json(`${REGISTRY}/-/npm/v1/keys`)) as { keys: RegistryKey[] };
  const lines: string[] = [];
  for (const platform of CODEX_PLATFORMS) {
    const packageVersion = `${version}-${platform}`;
    const { dist } = (await json(`${REGISTRY}/${PACKAGE}/${packageVersion}`)) as { dist: Dist };
    if (!dist.integrity.startsWith("sha512-")) throw new Error(`${packageVersion} has no sha512 integrity.`);
    if (!dist.tarball.startsWith(`${REGISTRY}/${PACKAGE}/-/`))
      throw new Error(`${packageVersion} is served elsewhere.`);
    checkSignature(packageVersion, dist, keys);
    lines.push(
      `    "${platform}": {`,
      `      url: "${dist.tarball}",`,
      `      integrity: "${dist.integrity}",`,
      `      unpackedSize: ${dist.unpackedSize},`,
      "    },",
    );
  }
  const current = await readFile(releasePath, "utf8");
  const start = current.indexOf("export const CODEX_RELEASE");
  if (start === -1) throw new Error(`${releasePath} has no CODEX_RELEASE.`);
  const pinned = [
    "export const CODEX_RELEASE: CodexRelease = {",
    `  version: "${version}",`,
    "  packages: {",
    ...lines,
    "  },",
    "};",
    "",
  ].join("\n");
  await writeFile(releasePath, `${current.slice(0, start)}${pinned}`);
  console.log(`Pinned Codex ${version}.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
