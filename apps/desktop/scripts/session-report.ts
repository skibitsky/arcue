import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { type LogLine, parseLog, sessionReport, sessionSignals } from "../src/diagnostics/session-report.ts";

const usage = `Usage: pnpm --filter @arcue/desktop session-report [--data <folder>] [--since <time>] [--codex-home <folder>] [--share]

Reports what Arcue's logs and Codex's records say about a test session, leading with what needs a look.
--share       Print only local timing, count and outcome data as JSON. Skips Codex records. Nothing is sent.
--data        Arcue's data folder, as ARCUE_USER_DATA names it. Default: the app's own.
--since       Where the session starts: an ISO time, a local time such as 12:24, or "90m" for the last 90 minutes.
              Default: the app's last start.
--codex-home  Codex's own folder, besides Arcue's own sign-in. Default: CODEX_HOME or ~/.codex.`;

const { values } = parseArgs({
  options: {
    data: { type: "string" },
    since: { type: "string" },
    "codex-home": { type: "string" },
    share: { type: "boolean" },
    help: { type: "boolean" },
  },
});
if (values.help) {
  console.log(usage);
  process.exit(0);
}

const data = values.data ?? process.env.ARCUE_USER_DATA ?? defaultData();
const logs: LogLine[] = [];
for (const file of ["core.log.1", "core.log", "main.log.1", "main.log"]) {
  const path = join(data, "logs", file);
  if (existsSync(path)) logs.push(...parseLog(readFileSync(path, "utf8"), file.replace(/\.1$/, "")));
}
if (logs.length === 0) {
  console.error(`No logs in ${join(data, "logs")}.`);
  process.exit(1);
}

const since = sinceTime(values.since, logs);
if (values.share) {
  console.log(JSON.stringify(sessionSignals(logs, since), null, 2));
  process.exit(0);
}
const codexHomes = [
  values["codex-home"] ?? process.env.CODEX_HOME ?? join(homedir(), ".codex"),
  join(data, "agents", "codex-home"),
];
const rollouts = new Map<string, string>();
for (const home of codexHomes) {
  for (const path of rolloutsSince(join(home, "sessions"), since)) {
    const id = /([0-9a-f]{8}-[0-9a-f-]{27,})\.jsonl$/.exec(path)?.[1];
    if (id) rollouts.set(id, readFileSync(path, "utf8"));
  }
}

const time = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour12: false });
process.stdout.write(sessionReport({ logs, rollouts, since, time }));

function defaultData(): string {
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "Arcue");
  if (process.platform === "win32") return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "Arcue");
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "Arcue");
}

function sinceTime(given: string | undefined, lines: readonly LogLine[]): number {
  if (given === undefined) {
    const start = lines.findLast((line) => line.file === "main.log" && line.message.startsWith("Arcue starts"));
    return start?.at ?? 0;
  }
  const minutes = /^(\d+)m$/.exec(given);
  if (minutes) return Date.now() - Number(minutes[1]) * 60_000;
  const clock = /^(\d{1,2}):(\d{2})$/.exec(given);
  if (clock) {
    const today = new Date();
    today.setHours(Number(clock[1]), Number(clock[2]), 0, 0);
    return today.getTime();
  }
  const parsed = Date.parse(given);
  if (Number.isNaN(parsed)) {
    console.error(`--since takes an ISO time, a time such as 12:24, or minutes such as 90m, got "${given}".`);
    process.exit(1);
  }
  return parsed;
}

/** The rollout files changed since the time, in Codex's sessions/<year>/<month>/<day> folders. */
function rolloutsSince(root: string, time: number): string[] {
  const found: string[] = [];
  const walk = (folder: string, depth: number) => {
    let names: string[];
    try {
      names = readdirSync(folder);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(folder, name);
      if (depth < 3) walk(path, depth + 1);
      else if (name.startsWith("rollout-") && name.endsWith(".jsonl") && statSync(path).mtimeMs >= time)
        found.push(path);
    }
  };
  walk(root, 0);
  return found;
}
