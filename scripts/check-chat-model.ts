import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const source = join(root, "tools/verification");
const version = "1.8.0";
const digest = "b6cd3c359d6b9f5ee8af6699fb8e0e87606cbbff644954fbe79fd8f4b68da6f7";
const url = `https://github.com/tlaplus/tlaplus/releases/download/v${version}/tla2tools.jar`;
const cache = join(root, ".toolchains", `tla2tools-${version}.jar`);
const java = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", "java") : "java";

function checker(): Buffer {
  const local = process.env.TLA2TOOLS_JAR ?? cache;
  const bytes =
    existsSync(local) || process.env.TLA2TOOLS_JAR
      ? readFileSync(local)
      : execFileSync("curl", ["-fsSL", "--retry", "3", "--max-time", "60", url], { maxBuffer: 10_000_000 });
  if (createHash("sha256").update(bytes).digest("hex") !== digest) throw new Error(`Unexpected SHA-256 for ${local}`);
  if (!existsSync(cache) && !process.env.TLA2TOOLS_JAR) {
    mkdirSync(join(root, ".toolchains"), { recursive: true });
    writeFileSync(cache, bytes);
  }
  return bytes;
}

const work = mkdtempSync(join(tmpdir(), "arcue-tlc-"));
try {
  copyFileSync(join(source, "ChatRecovery.tla"), join(work, "ChatRecovery.tla"));
  const cfg = readFileSync(join(source, "ChatRecovery.cfg"), "utf8");
  writeFileSync(join(work, "checker.jar"), checker());
  for (const previous of [true, false]) {
    writeFileSync(
      join(work, "ChatRecovery.cfg"),
      previous ? cfg.replace("BumpOnRecovery = TRUE", "BumpOnRecovery = FALSE") : cfg,
    );
    const run = spawnSync(
      java,
      ["-XX:+UseParallelGC", "-cp", "checker.jar", "tlc2.TLC", "-workers", "1", "ChatRecovery"],
      { cwd: work, encoding: "utf8", timeout: 60_000 },
    );
    if (run.error) throw run.error;
    if (previous && run.status !== 0 && run.stdout.includes("Invariant NoStaleWrite is violated.")) {
      console.log("The old settlement rule reproduced a stale write.");
      continue;
    }
    if (!previous && run.status === 0 && run.stdout.includes("Model checking completed. No error has been found.")) {
      console.log(
        run.stdout
          .split("\n")
          .filter((line) => line.includes("states generated,") || line.startsWith("Model checking completed."))
          .join("\n"),
      );
      continue;
    }
    throw new Error(
      `Unexpected model result for ${previous ? "the old settlement rule" : "ChatRecovery"}:\n${run.stdout}\n${run.stderr}`,
    );
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
