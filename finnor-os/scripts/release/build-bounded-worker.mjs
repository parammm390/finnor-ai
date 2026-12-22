import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, relative, resolve, sep } from "node:path";
import { build, transform } from "esbuild";
import ts from "typescript";

const root = resolve(import.meta.dirname, "../..");
const runtime = process.argv.includes("--persistent") ? "persistent" : "bounded";
const entry = `apps/worker/src/${runtime}-entry.ts`;
const output = resolve(root, `apps/worker/dist/${runtime}-runtime`);
// The persistent logger starts a transport thread relative to Pino's installed
// module. Bundling that module makes the thread load the application chunk.
const bundledPackages = new Set(runtime === "persistent" ? [] : ["dotenv", "pg", "pino", "pino-pretty"]);

function rewrite(source, file, replacement) {
  const syntax = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const edits = [];
  function visit(node) {
    const updated = replacement(node);
    if (updated !== undefined) {
      edits.push([node.getStart(syntax), node.end, updated]);
    } else {
      ts.forEachChild(node, visit);
    }
  }
  visit(syntax);
  for (const [start, end, code] of edits.reverse()) {
    source = source.slice(0, start) + code + source.slice(end);
  }
  return source;
}

function sourceLocation(source, id) {
  const location = JSON.stringify(relative(output, id).split(sep).join("/"));
  const url = `new URL(${location}, import.meta.url)`;
  return rewrite(source, id, node => {
    if (!ts.isPropertyAccessExpression(node) || !ts.isMetaProperty(node.expression)
        || node.expression.keywordToken !== ts.SyntaxKind.ImportKeyword) return;
    if (node.name.text === "url") return `${url}.href`;
    if (node.name.text === "dirname") return `require("node:path").dirname(require("node:url").fileURLToPath(${url}))`;
    throw new Error(`Unsupported import.meta property in ${relative(root, id)}: ${node.name.text}`);
  });
}

const compiled = await build({
  absWorkingDir: root,
  entryPoints: { worker: entry },
  tsconfig: "tsconfig.json",
  outdir: output,
  write: false,
  platform: "node",
  target: "node22",
  bundle: true,
  // Preserve lazy imports and shared module identity across all scheduled handlers.
  splitting: true,
  format: "esm",
  minify: true,
  external: ["thread-stream", "pg-native", "pg-cloudflare"],
  plugins: [{
    name: "bounded-worker-runtime",
    setup(plugin) {
      plugin.onResolve({ filter: /^[^./]/ }, ({ path, importer }) => {
        if (importer.includes(`${sep}node_modules${sep}`) || path.startsWith("@finnor/")) return;
        const packageName = path.split("/").slice(0, path.startsWith("@") ? 2 : 1).join("/");
        if (!bundledPackages.has(packageName)) return { path, external: true };
      });
      plugin.onLoad({ filter: /\.[cm]?[jt]s$/ }, async ({ path }) => {
        const local = relative(root, path);
        if (local.startsWith("..") || local.split(sep).includes("node_modules")) return;
        const source = await readFile(path, "utf8");
        if (!source.includes("import.meta")) return;
        return { contents: sourceLocation(source, path), loader: /\.[cm]?ts$/.test(path) ? "ts" : "js",
          resolveDir: dirname(path) };
      });
    },
  }],
});

const files = new Set(compiled.outputFiles.map(file => file.path));
await mkdir(dirname(output), { recursive: true });
const temporary = await mkdtemp(output + "-");
try {
  for (const file of compiled.outputFiles) {
    const code = rewrite(file.text, file.path, node => {
      if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) {
        return '({ url: require("node:url").pathToFileURL(__filename).href })';
      }
      if (!ts.isCallExpression(node) || node.expression.kind !== ts.SyntaxKind.ImportKeyword) return;
      const [source] = node.arguments;
      if (!source || !ts.isStringLiteral(source) || !source.text.startsWith("./")
          || !files.has(resolve(dirname(file.path), source.text))) return;
      // A native import of a CommonJS chunk wraps its default export. Use the
      // emitted export object directly and let Node share it with static requires.
      return `Promise.resolve().then(() => require(${JSON.stringify(source.text)}))`;
    });
    const chunk = await transform(code, {
      loader: "js", platform: "node", target: "node22", format: "cjs", minify: true,
    });
    await writeFile(resolve(temporary, basename(file.path)), chunk.code);
  }
  await writeFile(resolve(temporary, "package.json"), '{"type":"commonjs","private":true}\n');
  await rm(output, { recursive: true, force: true });
  await rename(temporary, output);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
