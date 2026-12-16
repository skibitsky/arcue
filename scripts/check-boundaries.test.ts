import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { violations } from "./check-boundaries.ts";

describe("browser globals", () => {
  it.each([
    ["sample.ts", "const view = (window as unknown) as View"],
    ["sample.ts", "const view = globalThis.window as object as View"],
    ["sample.ts", "const view = <View>(<unknown>globalThis)"],
    ["sample.ts", "const view = (<object>window!) as View"],
    ["sample.tsx", "const view = <p>{((window /* view */ as unknown) as View).title}</p>"],
  ])("rejects a second assertion in %s, %s", (file, source) => {
    expect(violations(file, source)).toHaveLength(1);
  });

  it("allows unrelated casts, global declarations, comments and strings", () => {
    const source =
      'declare global { interface Window { id: string } }\nconst text = "(window as unknown) as Foo"; // globalThis as object as Bar\nconst value = data as unknown as Buffer;';
    expect(violations("sample.ts", source)).toEqual([]);
  });
});

describe("core time", () => {
  it("lets Biome catch bare timers and their aliases while allowing tests and local bindings", () => {
    const cwd = mkdtempSync(join(tmpdir(), "arcue-boundaries-"));
    onTestFinished(() => rmSync(cwd, { force: true, recursive: true }));
    copyFileSync(new URL("../biome.json", import.meta.url), join(cwd, "biome.json"));
    mkdirSync(join(cwd, "packages/core/src"), { recursive: true });
    const lint = (name: string, text: string) => {
      const file = `packages/core/src/${name}`;
      writeFileSync(join(cwd, file), text);
      const biome = createRequire(import.meta.url).resolve("@biomejs/biome/bin/biome");
      return spawnSync(process.execPath, [biome, "lint", "--vcs-enabled=false", file], { cwd, encoding: "utf8" });
    };
    const timers = "setTimeout(callback, 1); const timer = setInterval; timer(callback, 1);";
    const result = lint("clock.ts", timers);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("noRestrictedGlobals");
    expect(lint("clock.test.ts", timers).status).toBe(0);
    expect(lint("local.ts", "function use(setTimeout) { setTimeout(); }").status).toBe(0);
  });

  it.each([
    "Date.now()",
    "globalThis.Date['now']()",
    "window.Date.now?.()",
    "new Date()",
    "Date(0)",
    "performance.now()",
    "globalThis.setTimeout(f, 1)",
    "process.hrtime.bigint()",
    'import { setTimeout as wait } from "node:timers/promises"',
  ])("rejects %s only in production core", (code) => {
    expect(violations("packages/core/src/work.ts", code)).toHaveLength(1);
    expect(violations("packages/core/src/work.test.ts", code)).toEqual([]);
    expect(violations("packages/platform-node/src/work.ts", code)).toEqual([]);
  });

  it("allows date arithmetic and time supplied by the platform", () => {
    const code = 'new Date(clock.now()); Date.parse("1970"); Date.UTC(1970,0); platform.clock.setTimer(100, callback);';
    expect(violations("packages/core/src/work.ts", code)).toEqual([]);
  });
});

describe("workspace imports", () => {
  it.each([
    ["packages/ui/src/main.ts", 'import type { ArcueCore } from "@arcue/core"'],
    ["packages/viewport/src/view.ts", 'export * from "@arcue/core/test-support"'],
    ["packages/core/src/main.ts", 'import("../../../apps/web/src/web-host")'],
    ["packages/core/src/main.ts", 'require("@arcue/desktop")'],
    ["packages/ui/src/main.ts", "import(`@arcue/core`)"],
    ["packages/ui/src/main.ts", 'import core = require("@arcue/core")'],
    ["packages/scene/src/main.ts", 'export { create } from "../../ui/src"'],
    ["apps/web/src/app.tsx", 'type Foo = import("@arcue/ui/src/internal").Foo'],
    ["apps/web/src/app.tsx", 'import styles from "../../../packages/ui/src/tokens.css?raw"'],
    ["apps/web/src/app.ts", 'require.resolve("@arcue/blend/internal/scene")'],
    ["packages/import-blend/src/main.ts", 'import "@arcue/blend/test/synthetic"'],
    ["packages/import-blend/src/main.test.ts", 'import "@arcue/blend/internal/../../outside"'],
  ])("rejects %s with %s", (file, code) => {
    expect(violations(file, code)).toHaveLength(1);
  });

  it.each([
    ["apps/web/src/app.ts", 'import "@arcue/ui/fonts.css"'],
    ["apps/desktop/scripts/build.ts", 'require.resolve("@arcue/platform-node/import-worker")'],
    ["packages/ui/src/style.ts", 'import "./tokens.css?raw"'],
    ["packages/import-blend/src/main.test.ts", 'import type { Action } from "@arcue/blend/internal/anim/actions"'],
    ["packages/import-blend/test/fixtures.ts", 'import "@arcue/blend/test/fixtures"'],
  ])("allows %s with %s", (file, code) => {
    expect(violations(file, code)).toEqual([]);
  });
});

describe("UI colors", () => {
  it.each(["color: red", "border: 1px solid #fff", "background: rgb(1 2 3 / 20%)", "color: var(--text, #12345678)"])(
    "rejects %s only in component styles",
    (property) => {
      const css = `.label { ${property} }`;
      expect(violations("packages/ui/src/label.css", css)).toHaveLength(1);
      expect(violations("packages/ui/src/tokens.css", css)).toEqual([]);
      expect(violations("packages/ui/src/icons.css", css)).toEqual([]);
      expect(violations("packages/ui/dev/mock.css", css)).toEqual([]);
    },
  );

  it("allows token mixes, transparent, currentColor, selectors, URLs and strings", () => {
    const css =
      '#abc { color: currentColor; background: color-mix(in srgb, var(--text) 20%, transparent); fill: url(#abc); content: "#aaa"; }';
    expect(violations("packages/ui/src/label.css", css)).toEqual([]);
  });
});
