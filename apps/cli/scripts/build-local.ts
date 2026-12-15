import { access, copyFile, cp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const fromRoot = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));
const cliBuild = fromRoot("apps/cli/dist");
const webBuild = fromRoot("apps/web/dist-local");
const viewPage = fromRoot("apps/web/dist-view/view.html");
const out = fromRoot("apps/cli/dist-local");

await access(join(cliBuild, "arcue.js")).catch(() => {
  throw new Error(`${cliBuild} has no arcue.js. Build the command line first: pnpm --filter @arcue/cli build`);
});
await access(join(webBuild, "index.html")).catch(() => {
  throw new Error(`${webBuild} has no index.html. Build the page first: pnpm --filter @arcue/web build:local`);
});
await access(viewPage).catch(() => {
  throw new Error(`${viewPage} is missing. Build the view first: pnpm --filter @arcue/web build:local`);
});

await rm(out, { recursive: true, force: true });
await cp(cliBuild, out, { recursive: true });
await writeFile(join(out, "package.json"), `${JSON.stringify({ type: "module" })}\n`);
await cp(webBuild, join(out, "web"), { recursive: true });
await copyFile(viewPage, join(out, "view.html"));
console.log(`Built the command line with its pages in ${out}.`);
