import { globSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { pathToFileURL } from "node:url";
import { transform } from "lightningcss";
import { type ESTree, parseSync, Visitor } from "rolldown/utils";

const root = join(import.meta.dirname, "..");
const workspaces = new Map<string, { folder: string; exports: string[] }>();
for (const path of globSync("{packages,apps}/*/package.json", { cwd: root })) {
  const file = path.replaceAll("\\", "/");
  const pkg: { name: string; exports?: Record<string, unknown> } = JSON.parse(readFileSync(join(root, file), "utf8"));
  workspaces.set(pkg.name, { folder: posix.dirname(file), exports: Object.keys(pkg.exports ?? {}) });
}

function importProblem(file: string, specifier: string): string | undefined {
  const path = specifier.split(/[?#]/, 1)[0] ?? "";
  const owner = /^(packages|apps)\/[^/]+/.exec(file)?.[0];
  if (path.startsWith(".") || path.startsWith("/")) {
    const target = posix.resolve("/", posix.dirname(file), path).slice(1);
    if (owner && /^(packages|apps)\//.test(target) && !target.startsWith(`${owner}/`)) {
      return "Import another workspace through its public exports.";
    }
    return;
  }
  const [scope, name, ...parts] = path.split("/");
  const pkg = workspaces.get(`${scope}/${name}`);
  if (!pkg) return;
  if (pkg.folder.startsWith("apps/") && owner?.startsWith("packages/")) return "Packages cannot import apps.";
  if (pkg.folder === "packages/core" && (owner === "packages/ui" || owner === "packages/viewport")) {
    return "Use CoreClient from @arcue/protocol.";
  }
  if (!parts.length) return;
  const subpath = `./${parts.join("/")}`;
  if (pkg.exports.includes(subpath)) return;
  if (
    owner === "packages/import-blend" &&
    pkg.folder === "packages/blend" &&
    (file.endsWith(".test.ts") || file.startsWith("packages/import-blend/test/")) &&
    parts.every((part) => part !== "." && part !== ".." && part !== "") &&
    pkg.exports.includes(`./${parts[0]}/*`)
  )
    return;
  return `${path} is not a public export.`;
}

function literal(node: ESTree.Argument | undefined): string | undefined {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && !node.expressions.length) return node.quasis[0]?.value.cooked ?? undefined;
}

function reference(node: ESTree.Expression): string | undefined {
  if (node.type === "Identifier") return node.name;
  if (node.type === "TSNonNullExpression" || node.type === "ChainExpression" || node.type === "TSSatisfiesExpression")
    return reference(node.expression);
  if (node.type !== "MemberExpression") return;
  const object = reference(node.object);
  const key = node.computed ? literal(node.property) : node.property.name;
  if (object && key) return `${object}.${key}`;
}

function globalName(name: string | undefined): string {
  return name?.replace(/^(globalThis|window|global|self)\./, "") ?? "";
}

function rawColors(file: string, css: string): string[] {
  if (!file.startsWith("packages/ui/src/") || file === "packages/ui/src/tokens.css" || /\/icons?(\/|\.css$)/.test(file))
    return [];
  const lines = new Set<number>();
  let line = 1;
  transform({
    filename: file,
    code: Buffer.from(css),
    visitor: {
      Rule: {
        style(rule) {
          line = rule.value.loc.line + 1;
        },
      },
      Color(color) {
        if (typeof color === "string" || color.type === "currentcolor") return;
        if (color.type === "rgb" && !(color.r || color.g || color.b || color.alpha)) return;
        lines.add(line);
      },
    },
  });
  return [...lines].map((at) => `${file}:${at}: Use a color from tokens.css in this rule.`);
}

export function violations(file: string, text: string): string[] {
  if (file.endsWith(".css")) return rawColors(file, text);
  const core = file.startsWith("packages/core/src/") && !file.includes(".test.");
  const problems: string[] = [];
  const report = (offset: number, message: string) => {
    const line = text.slice(0, offset).split("\n").length;
    problems.push(`${file}:${line}: ${message}`);
  };
  const checkImport = (node: ESTree.Argument | undefined | null) => {
    if (!node) return;
    const path = literal(node);
    if (!path) return;
    if (core && /^(node:)?(timers(\/promises)?|perf_hooks)$/.test(path)) report(node.start, "Use platform.clock.");
    const problem = importProblem(file, path);
    if (problem) report(node.start, problem);
  };
  const checkCast = (node: ESTree.TSAsExpression | ESTree.TSTypeAssertion) => {
    let inner = node.expression;
    while (inner.type === "TSNonNullExpression" || inner.type === "TSSatisfiesExpression") inner = inner.expression;
    if (inner.type !== "TSAsExpression" && inner.type !== "TSTypeAssertion") return;
    const name = reference(inner.expression);
    if (name === "window" || name === "globalThis" || name === "globalThis.window") {
      report(node.start, "Share the host's window type instead of asserting it twice.");
    }
  };
  const result = parseSync(file, text, { preserveParens: false });
  for (const error of result.errors) report(error.labels[0]?.start ?? 0, error.message);
  new Visitor({
    TSAsExpression: checkCast,
    TSTypeAssertion: checkCast,
    ImportDeclaration: (node) => checkImport(node.source),
    ExportNamedDeclaration: (node) => checkImport(node.source),
    ExportAllDeclaration: (node) => checkImport(node.source),
    ImportExpression: (node) => checkImport(node.source),
    TSImportType: (node) => checkImport(node.source),
    TSExternalModuleReference: (node) => checkImport(node.expression),
    CallExpression(node) {
      const name = reference(node.callee);
      if (name === "require" || name === "require.resolve") checkImport(node.arguments[0]);
      if (core && globalName(name) === "Date") report(node.start, "Use platform.clock.now().");
    },
    NewExpression(node) {
      if (core && !node.arguments.length && globalName(reference(node.callee)) === "Date") {
        report(node.start, "Pass platform.clock.now() to Date.");
      }
    },
    MemberExpression(node) {
      if (!core) return;
      const name = globalName(reference(node));
      if (/^(Date\.now|performance\.(now|timeOrigin)|process\.(hrtime|uptime)|Temporal\.Now)$/.test(name))
        report(node.start, "Use platform.clock.now().");
      if (/^(set|clear)(Timeout|Interval|Immediate)$/.test(name)) report(node.start, "Use platform.clock.setTimer.");
    },
  }).visit(result.program);
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = globSync(["*.ts", "{apps,packages,scripts}/**/*.{ts,tsx,cts,mts,js,jsx,cjs,mjs,css}"], {
    cwd: root,
    exclude: ["**/{node_modules,vendor,wasm,dist,dist-local,dist-view,build,out,coverage,test-results}/**"],
  });
  for (const path of files.sort()) {
    const file = path.replaceAll("\\", "/");
    for (const message of violations(file, readFileSync(join(root, file), "utf8"))) {
      console.error(message);
      process.exitCode = 1;
    }
  }
  if (!process.exitCode) console.log(`Checked workspace boundaries in ${files.length} files.`);
}
