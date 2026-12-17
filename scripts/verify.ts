import { spawnSync } from "node:child_process";

const routes = [
  {
    name: "chat recovery",
    args: ["run", "check:chat-model"],
    proof: "two-core ownership and recovery (Java required)",
  },
  {
    name: "desktop chat",
    alias: "desktop chat-overlap",
    args: ["--filter", "@arcue/desktop", "test:chat"],
    proof: "agent edits, overlapping chats, matched frames, restart and timing",
  },
  {
    name: "desktop viewport",
    args: ["--filter", "@arcue/desktop", "test:e2e", "e2e/viewport.e2e.ts"],
    proof: "input to rendered frame, picking accuracy and GPU reads",
  },
  {
    name: "desktop smoke",
    args: ["--filter", "@arcue/desktop", "test:e2e", "e2e/smoke.e2e.ts"],
    proof: "file open, tabs, reconnect and restore",
  },
  {
    name: "viewport",
    args: ["--filter", "@arcue/viewport", "verify"],
    proof: "3D controls, picking, overlays and screenshots",
  },
];

const request = process.argv.slice(2).join(" ");
const route = routes.find(({ name, alias }) => name === request || alias === request);
if (!route) {
  for (const { name, proof } of routes) console.log(`pnpm verify ${name.padEnd(22)} ${proof}`);
  if (request && request !== "--help") process.exitCode = 1;
} else {
  const headless = process.platform === "linux" && !process.env.DISPLAY && route.name.startsWith("desktop ");
  const command = headless ? "xvfb-run" : "pnpm";
  const args = headless ? ["-a", "pnpm", ...route.args] : route.args;
  const run = spawnSync(command, args, { stdio: "inherit", shell: process.platform === "win32" });
  if (route.name === "desktop chat") console.log("Evidence in apps/desktop/test-results/chat-overlap/");
  if (route.name === "desktop viewport") console.log("Evidence in apps/desktop/test-results/viewport/");
  if (run.error) throw run.error;
  process.exitCode = run.status ?? 1;
}
