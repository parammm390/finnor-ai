/** Focused TypeScript verification using the real configured import graph.
 *
 * This requests syntactic and semantic diagnostics for every root declared by
 * tsconfig.recovery.json. Imported implementations and package declarations are
 * resolved normally; no stubs or noCheck mode are used. It intentionally does
 * not request body diagnostics for every transitive implementation and is not
 * a substitute for the full repository typecheck.
 */
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const args = process.argv.slice(2);
assert(args.length === 0 || args.length === 2 && args[0] === "--output", "Use --output <directory>");
const output = resolve(args[1] ?? join(workspace, "docs/recovery/evidence/typecheck"));
const configPath = join(workspace, "tsconfig.recovery.json");
const relativeName = file => relative(workspace, file).replaceAll("\\", "/");
const portable = value => value.replaceAll(workspace, "<checkout>/finnor-os");
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const began = performance.now(), cpuBegan = process.cpuUsage();
const report = {
  schema: "finnor.recovery.focused-typecheck.v1", status: "RUNNING", startedAt: new Date().toISOString(),
  command: "node --max-old-space-size=3072 scripts/recovery/typecheck.mjs",
  qualification: "FOCUSED_ROOT_DIAGNOSTICS_REAL_IMPORTED_TYPES_NOT_FULL_REPOSITORY_TYPECHECK",
  node: process.version, typescript: ts.version, config: "tsconfig.recovery.json", roots: [], diagnostics: [],
};
const log = [];
await mkdir(output, { recursive: true, mode: 0o700 });
const note = value => { const safe = portable(value); log.push(safe); console.log(safe); };
function resources() {
  const usage = process.memoryUsage(), cpu = process.cpuUsage(cpuBegan);
  return { elapsedMs: performance.now() - began, rssBytes: usage.rss, heapUsedBytes: usage.heapUsed,
    maximumRssKiB: process.resourceUsage().maxRSS, cpuUserMicros: cpu.user, cpuSystemMicros: cpu.system };
}
async function save() {
  report.resources = resources();
  await writeFile(join(output, "focused-typecheck.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  await writeFile(join(output, "focused-typecheck.log"), log.join("\n") + "\n", { mode: 0o600 });
}
function diagnostic(value) {
  const position = value.file && value.start !== undefined ? value.file.getLineAndCharacterOfPosition(value.start) : undefined;
  return { category: ts.DiagnosticCategory[value.category], code: value.code,
    ...(value.file ? { file: relativeName(value.file.fileName) } : {}),
    ...(position ? { line: position.line + 1, column: position.character + 1 } : {}),
    message: portable(ts.flattenDiagnosticMessageText(value.messageText, "\n")),
    ...(value.relatedInformation?.length ? { relatedInformation: value.relatedInformation.map(diagnostic) } : {}) };
}
function recordDiagnostics(values) {
  report.diagnostics.push(...values.map(diagnostic));
  if (values.length) note(ts.formatDiagnostics(values, {
    getCanonicalFileName: file => relativeName(file), getCurrentDirectory: () => workspace, getNewLine: () => "\n",
  }).trimEnd());
}

try {
  report.configuration = await Promise.all(["tsconfig.base.json", "tsconfig.recovery.json", "scripts/recovery/typecheck.mjs"]
    .map(async path => ({ path, sha256: digest(await readFile(join(workspace, path))) })));
  const configuration = ts.readConfigFile(configPath, ts.sys.readFile);
  if (configuration.error) { recordDiagnostics([configuration.error]); throw Error("Recovery TypeScript configuration could not be read"); }
  const parsed = ts.parseJsonConfigFileContent(configuration.config, ts.sys, workspace, undefined, configPath);
  recordDiagnostics(parsed.errors);
  assert.equal(parsed.errors.length, 0, "Invalid recovery TypeScript configuration");
  assert(parsed.fileNames.length > 0, "Recovery TypeScript configuration selects no roots");
  assert.equal(parsed.options.noEmit, true, "Focused verification must not emit application files");
  assert.notEqual(parsed.options.noCheck, true, "noCheck is prohibited in focused recovery verification");
  report.compilerOptions = { strict: parsed.options.strict, noUncheckedIndexedAccess: parsed.options.noUncheckedIndexedAccess,
    skipLibCheck: parsed.options.skipLibCheck, noCheck: parsed.options.noCheck ?? false,
    target: ts.ScriptTarget[parsed.options.target], module: ts.ModuleKind[parsed.options.module],
    moduleResolution: ts.ModuleResolutionKind[parsed.options.moduleResolution], noEmit: parsed.options.noEmit };
  const roots = [...new Set(parsed.fileNames)].sort();
  const rootHashes = new Map(await Promise.all(roots.map(async path => [path, digest(await readFile(path))])));
  report.roots = roots.map(path => ({ path: relativeName(path), sha256: rootHashes.get(path), status: "PENDING" }));
  note(`Creating real TypeScript ${ts.version} program for ${roots.length} declared roots`);
  await save();
  const program = ts.createProgram({ rootNames: roots, options: parsed.options, projectReferences: parsed.projectReferences });
  const files = program.getSourceFiles();
  report.program = { totalFiles: files.length, declarations: files.filter(file => file.isDeclarationFile).length,
    implementationFiles: files.filter(file => !file.isDeclarationFile).length, buildElapsedMs: performance.now() - began };
  recordDiagnostics([...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics()]);
  note(`Resolved ${files.length} real program files; checking only the ${roots.length} declared roots`);
  for (const [index, path] of roots.entries()) {
    const file = program.getSourceFile(path); assert(file, "Configured root was not in the actual program: " + relativeName(path));
    const start = performance.now();
    const syntactic = program.getSyntacticDiagnostics(file);
    const semantic = program.getSemanticDiagnostics(file);
    recordDiagnostics([...syntactic, ...semantic]);
    Object.assign(report.roots[index], { status: syntactic.length || semantic.length ? "FAIL" : "PASS",
      syntacticDiagnostics: syntactic.length, semanticDiagnostics: semantic.length, elapsedMs: performance.now() - start });
    note(`${report.roots[index].status} ${relativeName(path)} (${syntactic.length} syntactic, ${semantic.length} semantic diagnostics)`);
    await save();
  }
  const changed = [];
  for (const path of roots) if (digest(await readFile(path)) !== rootHashes.get(path)) changed.push(relativeName(path));
  report.sourceChangedDuringCheck = changed;
  assert.equal(changed.length, 0, "Declared recovery sources changed during typecheck");
  report.errorCount = report.diagnostics.filter(value => value.category === "Error").length;
  report.status = report.errorCount ? "FAIL" : "PASS";
  if (report.errorCount) process.exitCode = 1;
} catch (error) {
  report.status = "FAIL"; report.failure = portable(String(error)); process.exitCode = 1; note(report.failure);
} finally {
  report.finishedAt = new Date().toISOString();
  note(`FOCUSED RECOVERY TYPECHECK ${report.status}: ${report.diagnostics.length} diagnostics; max RSS ${process.resourceUsage().maxRSS} KiB`);
  await save();
}
