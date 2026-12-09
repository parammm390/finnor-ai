import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { basename, dirname, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { build, version } from "esbuild";
import ts from "typescript";

const root = process.cwd();
const destination = process.argv[2];
assert(destination, "Runtime image destination is required");
const image = resolve(destination);
await mkdir(image, { mode: 0o700 });
// Native third-party modules keep their installed resolution and initialization.
await symlink(resolve(root, "node_modules"), resolve(image, "node_modules"), "dir");

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const sourceHashes = new Map();
const built = await build({
  absWorkingDir: root,
  entryPoints: {
    run: "./scripts/qualification-fork/run.mts",
    child: "./scripts/qualification-fork/runtime-child.mts",
  },
  outdir: image,
  outExtension: { ".js": ".mjs" },
  tsconfig: "tsconfig.base.json",
  platform: "node",
  target: "node22",
  format: "esm",
  bundle: true,
  splitting: true,
  minifyWhitespace: true,
  minifySyntax: true,
  write: false,
  banner: { js: 'import {createRequire as __qualificationRequire} from "node:module";const require=__qualificationRequire(import.meta.url);' },
  plugins: [{
    name: "qualification-source",
    setup(builder) {
      builder.onResolve({ filter: /^[^./]/ }, ({ path }) => {
        if (isBuiltin(path) || (!path.startsWith("@finnor/") && !path.startsWith("@/")) || path === "@finnor/source-custody") {
          return { path, external: true };
        }
      });
      builder.onLoad({ filter: /\.(?:[cm]?[tj]s|tsx|json)$/ }, async ({ path }) => {
        if (!path.startsWith(root + sep) || path.includes("/node_modules/")) return;
        const original = await readFile(path, "utf8");
        sourceHashes.set(relative(root, path), hash(original));
        const extension = basename(path).split(".").at(-1);
        const loader = extension === "tsx" || extension === "json" ? extension : extension.endsWith("ts") ? "ts" : "js";
        if (!original.includes("import.meta")) return { contents: original, loader, resolveDir: dirname(path) };

        // Keep file-relative resources, metadata and ownership probes anchored to
        // the original module when its code is emitted into a shared chunk.
        const ast = ts.createSourceFile(path, original, ts.ScriptTarget.Latest, true);
        const values = { url: pathToFileURL(path).href, dirname: dirname(path), filename: path };
        const edits = [];
        function visit(node) {
          if (ts.isPropertyAccessExpression(node) && ts.isMetaProperty(node.expression)
              && node.expression.keywordToken === ts.SyntaxKind.ImportKeyword && Object.hasOwn(values, node.name.text)) {
            edits.push({ start: node.getStart(ast), end: node.end, value: JSON.stringify(values[node.name.text]) });
          }
          ts.forEachChild(node, visit);
        }
        visit(ast);
        let contents = original;
        for (const { start, end, value } of edits.sort((a, b) => b.start - a.start)) {
          contents = contents.slice(0, start) + value + contents.slice(end);
        }
        return { contents, loader, resolveDir: dirname(path) };
      });
    },
  }],
});

const files = [];
for (const file of built.outputFiles) {
  assert.equal(dirname(file.path), image);
  await writeFile(file.path, file.contents, { flag: "wx", mode: 0o600 });
  files.push({ file: basename(file.path), sha256: hash(file.contents) });
}
await writeFile(resolve(image, "manifest.json"), JSON.stringify({
  schema: 1, compiler: version, files: files.sort((a, b) => a.file.localeCompare(b.file)),
  sources: [...sourceHashes].sort(([a], [b]) => a.localeCompare(b)),
}), { flag: "wx", mode: 0o600 });
