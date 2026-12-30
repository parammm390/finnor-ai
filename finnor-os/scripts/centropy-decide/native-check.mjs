// The CLI is a separate developer tool. Do not replace the pinned compiler
// library used by program synthesis, builders or release checks.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, realpathSync, rmSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const os = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const web = dirname(os);
const [scope, mode = "full", ...args] = process.argv.slice(2);
if (!["web","os"].includes(scope) || !["full","files","edits","probe"].includes(mode) ||
    (mode === "probe" ? !args.length : !!args.length)) {
  throw Error("Usage: node native-check.mjs web|os [full|files|edits|probe <file> ...]");
}
const root = scope === "web" ? web : os;
const tool = process.env.DECIDE_TS7;
if (!tool || !isAbsolute(tool)) throw Error("Set DECIDE_TS7 to an isolated npm prefix containing typescript@7.1.2");
const load = createRequire(join(tool, "package.json"));
const packagePath = load.resolve("typescript/package.json");
assert.equal(realpathSync(packagePath), realpathSync(join(tool,"node_modules/typescript/package.json")));
const pkg = load("typescript/package.json");
if (pkg.version !== "7.1.2") throw Error("Expected isolated TypeScript 7.1.2");
const temp = mkdtempSync(join(tmpdir(), "decide-check-"));

function backendConfig() {
  // Rebase only the two known config shapes. Refuse unexpected changes
  // rather than dropping new includes or changing resolution silently.
  const local = createRequire(join(os, "package.json"));
  const config = local("./tsconfig.json");
  const base = local("./tsconfig.base.json");
  assert.deepEqual(Object.keys(config).sort(), ["compilerOptions","exclude","extends","include"]);
  assert.deepEqual(Object.keys(base), ["compilerOptions"]);
  assert.equal(config.extends, "./tsconfig.base.json");
  const options = { ...base.compilerOptions, ...config.compilerOptions };
  assert.equal(options.baseUrl, ".");
  assert(!options.paths["*"] && !options.rootDirs);
  delete options.baseUrl;
  const rebase = path => resolve(os, path);
  options.paths = Object.fromEntries(Object.entries({ ...options.paths, "*": ["./*"] })
    .map(([key, paths]) => [key, paths.map(rebase)]));
  symlinkSync(join(os, "node_modules"), join(temp, "node_modules"), "junction");
  const types = join(temp, "assets");
  const assets = spawnSync("git", ["ls-files", "-z", "--", "*.css"], { cwd: os, encoding: "utf8" });
  if (assets.status !== 0) throw assets.error ?? Error(assets.stderr);
  for (const asset of assets.stdout.split("\0").filter(Boolean)) {
    const file = rebase(asset);
    local("postcss").parse(readFileSync(file, "utf8"), { from: file });
    const decl = join(types, asset.replace(/\.css$/, ".d.css.ts"));
    mkdirSync(dirname(decl), { recursive: true });
    writeFileSync(decl, "export {}\n");
  }
  const path = join(temp, "tsconfig.json");
  writeFileSync(path, JSON.stringify({
    compilerOptions: { ...options, rootDirs: [os, types], allowArbitraryExtensions: true, noUncheckedSideEffectImports: true },
    include: config.include.map(rebase), exclude: config.exclude.map(rebase),
  }));
  return path;
}

async function session(config) {
  const { API, formatDiagnostics } = await import(pathToFileURL(load.resolve("typescript/sync")));
  const api = new API();
  let snapshot;
  try {
    const start = performance.now();
    snapshot = api.createSnapshot({ openProjects: [config] });
    const project = () => snapshot.getConfiguredProject(config).program;
    const members = new Set(project().getSourceFileNames());
    function source(path) {
      const file = realpathSync(resolve(path));
      const rel = relative(root, file);
      if (!members.has(file) || rel.startsWith(".." + sep) || isAbsolute(rel) ||
          rel.split(sep).includes("node_modules") || !/\.[cm]?tsx?$/.test(file)) {
        throw Error("Expected an existing project source file");
      }
      return file;
    }
    // Each request is the complete set of changed files relative to disk.
    // Include consumers in check to see consequences in other modules.
    // Never report an editor diagnostic as a clean full build.
    let previous = [];
    function edit({ files, check }) {
      const before = performance.now();
      if (!files || typeof files !== "object" || Array.isArray(files)) throw Error("Expected a files object");
      const layer = {};
      for (const [name, value] of Object.entries(files)) {
        if (typeof value !== "string") throw Error("Expected complete file text");
        layer[source(name)] = value;
      }
      const paths = Object.keys(layer);
      // Layers inherit earlier overlay text. Omitting an edited file alone
      // would leave the stale buffer active, even on a reported reset.
      for (const file of previous) if (!(file in layer)) layer[file] = readFileSync(file,"utf8");
      const touched = Object.keys(layer);
      const targets = [...new Set([...touched, ...(check ?? []).map(source)])];
      if (!targets.length) throw Error("No files to check");
      const prior = snapshot;
      snapshot = prior.update({ fileSystem: { kind: "layer", files: layer },
        fileNotifications: { changed: touched }, ensurePrograms: true });
      prior.dispose();
      previous = paths;
      const program = project();
      const diagnostics = [...program.getSyntacticDiagnostics(targets), ...program.getSemanticDiagnostics(targets)];
      const result = { scope: "files", checked: targets.map(p => relative(root, p)),
        codes: diagnostics.map(d => d.code), message: formatDiagnostics(diagnostics, api) };
      return { ...result, ms: performance.now() - before };
    }
    console.log(JSON.stringify({ scope, readyMs: performance.now() - start }));
    if (mode === "edits") {
      for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
        console.log(JSON.stringify(edit(JSON.parse(line))));
      }
    } else {
      for (const path of args) {
        const file = source(path);
        const body = readFileSync(file, "utf8");
        // Discard an invalid buffer outright. It must disappear on reset.
        const malformed = edit({ files: { [file]: body + "\nconst __decideMissing = ;" } });
        assert(malformed.codes.includes(1109), malformed.message);
        assert.deepEqual(edit({ files: {} }).codes, []);
        const samples = [];
        for (let i = 0; i < 42; i++) {
          const text = body + "\nconst __decideProbe" + i + ": number = " + (i % 2 ? i : '"bad"') + ";\n";
          const result = edit({ files: { [file]: text } });
          assert.deepEqual(result.codes, i % 2 ? [] : [2322], result.message);
          if (i >= 2) samples.push(result.ms);
        }
        assert.deepEqual(edit({ files: {} }).codes, []);
        const sorted = [...samples].sort((a,b) => a-b);
        console.log(JSON.stringify({ file: relative(root, file), samples, medianMs: (sorted[19]+sorted[20])/2, p95Ms: sorted[37] }));
      }
      if (args.length > 1) {
        // A change in a dependency must invalidate an unchanged consumer,
        // including when an overlay is restored to the file on disk.
        const from = source(args[0]), to = source(args[1]);
        const path = "./" + relative(dirname(to),from).split(sep).join("/").replace(/\.[cm]?tsx?$/,"");
        const text = readFileSync(to,"utf8") + "\nexport const __decideSink: import(" +
          JSON.stringify(path) + ").__DecideInput = 1;";
        for (const type of ["number","string","number"]) {
          const files = { [to]:text, [from]:readFileSync(from,"utf8")+"\nexport type __DecideInput = "+type+";" };
          const result = edit({ files });
          assert.deepEqual(result.codes, type === "string" ? [2322] : [], result.message);
        }
        assert.deepEqual(edit({files:{}}).codes,[]);
        console.log(JSON.stringify({ dependencyProbe: "passed" }));
      }
    }
  } finally {
    snapshot?.dispose();
    api.close();
  }
}

try {
  const config = scope === "os" ? backendConfig() : join(web, "tsconfig.json");
  if (mode === "edits" || mode === "probe") await session(config);
  else {
    const bin = join(dirname(packagePath), pkg.bin.tsc);
    const run = spawnSync(process.execPath, [bin,"-p",config,"--noEmit","--pretty","false","--incremental","false",
      mode === "files" ? "--listFilesOnly" : "--extendedDiagnostics"], { cwd: root, stdio: "inherit" });
    if (run.error) throw run.error;
    process.exitCode = run.status ?? 1;
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
