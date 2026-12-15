/** Complete-program diagnostics with bounded semantic cache lifetime.
 * Each partition sees the same full project, not declarations or changed files.
 */
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, existsSync, openSync, closeSync } from "node:fs";
import { join, isAbsolute } from "node:path";

const sha = value => createHash("sha256").update(value).digest("hex");
const json = path => JSON.parse(readFileSync(path, "utf8"));
const save = (path, body) => writeFileSync(path, JSON.stringify(body, null, 2) + "\n",
  { flag: "wx", mode: 0o600 });
const args = process.argv.slice(2);
const partitions = 12;
const childHeapMiB = 2048;
const aggregateRssBytes = 3072 * 1024 ** 2;
const recycleRssBytes = aggregateRssBytes * 0.75;

if (args[0] === "--worker") {
  assert.equal(args.length, 4);
  const [, project, output, part] = args;
  const require = createRequire(project), ts = require("typescript"), compiler = require.resolve("typescript");
  const configuration = [];
  const parsed = ts.getParsedCommandLineOfConfigFile(project, {}, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic: diagnostic => configuration.push(diagnostic),
  });
  assert(parsed && configuration.length === 0, "W3_TYPECHECK_CONFIGURATION_REQUIRED");
  assert.equal(parsed.options.noEmit, true, "W3_DIAGNOSTIC_ONLY_PROJECT_REQUIRED");
  assert(!parsed.options.noCheck, "W3_NO_CHECK_MUST_NOT_BE_ENABLED");
  assert.equal(parsed.options.skipLibCheck, true, "W3_DECLARED_PROJECT_SKIP_LIB_CHECK_REQUIRED");
  // Keep parsed syntax for this worker only. A fresh Program owns its own
  // checker and semantic caches. Re-read text on reuse and respect explicit
  // requests for a fresh SourceFile. Never share state across configurations.
  const backend = project === join(import.meta.dirname, "../../../tsconfig.json");
  const host = ts.createCompilerHost(parsed.options);
  const load = host.getSourceFile.bind(host), syntax = new Map();
  if (backend) host.getSourceFile = (path, language, onError, fresh) => {
    const source = syntax.get(path);
    if (source && !fresh) {
      assert(host.readFile(path) === source.text, "W3_TYPECHECK_COMPLETE_GRAPH_CHANGED");
      return source;
    }
    const loaded = load(path, language, onError, fresh);
    if (loaded) syntax.set(path, loaded);
    return loaded;
  };
  const create = () => ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options,
    projectReferences: parsed.projectReferences, host });
  let program = create();
  const all = [...program.getSourceFiles()].sort((a, b) => a.fileName.localeCompare(b.fileName));
  const graph = all.map(source => ({
    path: source.fileName, sha256: sha(source.text), declaration: source.isDeclarationFile, bytes: Buffer.byteLength(source.text),
  }));
  const identity = {
    compiler, compilerSha256: sha(readFileSync(compiler)), version: ts.version,
    configurationSha256: sha(JSON.stringify({ options: parsed.options, roots: parsed.fileNames,
      references: parsed.projectReferences ?? [] })), graphSha256: sha(JSON.stringify(graph)),
  };
  // Reuse the smaller owner graph across adjacent buckets. Keep at least
  // 378 MiB of heap free at the decision point. Larger or growing projects
  // keep the conservative threshold. RSS, wall and heap limits apply to both.
  const ownerGraph = project.endsWith("/scripts/postz/w3/tsconfig.json") && graph.length <= 4100;
  const recycleHeapBytes = childHeapMiB * 1024 ** 2 * (ownerGraph ? 0.815 : 0.7);
  const diagnosticsForProgram = () => [...parsed.errors, ...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics()];
  let commonDiagnostics = diagnosticsForProgram();
  const reportPart = (id, checked, diagnostics) => {
    const errors = diagnostics.map(diagnostic => {
      const at = diagnostic.file && diagnostic.start !== undefined
        ? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start) : null;
      return { category: ts.DiagnosticCategory[diagnostic.category], code: diagnostic.code,
        file: diagnostic.file?.fileName ?? null, line: at ? at.line + 1 : null, column: at ? at.character + 1 : null,
        message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n") };
    });
    save(join(output, id + ".json"), { identity, checked, diagnostics: errors,
      peakRssBytes: process.resourceUsage().maxRSS * 1024 });
    console.log(JSON.stringify({ part: id, checked: checked.length, diagnosticCount: errors.length, diagnostics: errors }));
    if (errors.length) process.exitCode = 1;
  };
  if (part === "discover") {
    const buckets = Array.from({ length: partitions }, (_, id) => ({ id, bytes: 0, files: [] }));
    // Walk compiler dependency order. Scattering every package into every
    // process repeatedly instantiates unrelated generic types and exhausts
    // the worker before it can return a receipt. Keep the sorted identity
    // and the independent exact-cover check over the whole program below.
    const sources = program.getSourceFiles().filter(source => !source.isDeclarationFile);
    // A single JSON schema or generated SQL literal can be larger than a
    // partition. Account for the fixed cost of each file and cap scheduling
    // weight only. Never trim source text or the actual graph byte counts.
    const weight = source => 2048 + Math.min(128 * 1024, Buffer.byteLength(source.text));
    const total = sources.reduce((sum, source) => sum + weight(source), 0);
    let offset = 0;
    for (const source of sources) {
      const bucket = buckets[Math.min(partitions - 1, Math.floor(offset * partitions / Math.max(1, total)))];
      const bytes = Buffer.byteLength(source.text);
      bucket.files.push(source.fileName);
      bucket.bytes += bytes;
      offset += weight(source);
    }
    save(join(output, "graph.json"), { identity, files: graph, buckets });
    reportPart(part, [], [...commonDiagnostics, ...program.getSyntacticDiagnostics()]);
  }
  // The discovering process already holds the complete compiler graph.
  // Start the first semantic partition on it only after clean syntax checks.
  if (!process.exitCode) {
    const manifest = json(join(output, "graph.json")), ordinal = part === "discover" ? 0 : Number(part);
    assert(Number.isSafeInteger(ordinal) && ordinal >= 0 && ordinal < partitions);
    assert.deepEqual(identity, manifest.identity, "W3_TYPECHECK_COMPLETE_GRAPH_CHANGED");
    let lookup = new Map(all.map(source => [source.fileName, source]));
    for (const bucket of manifest.buckets.slice(ordinal)) {
      const diagnostics = [...commonDiagnostics];
      for (const path of bucket.files) {
        assert(lookup.has(path), "W3_TYPECHECK_SEMANTIC_SOURCE_MISSING");
        console.log(JSON.stringify({ semanticFile: path, status: "STARTED" }));
        diagnostics.push(...program.getSemanticDiagnostics(lookup.get(path)));
        console.log(JSON.stringify({ semanticFile: path, status: "COMPLETED", heapUsed: process.memoryUsage().heapUsed }));
      }
      reportPart(String(bucket.id), bucket.files, diagnostics);
      if (process.exitCode || bucket.id + 1 === partitions
          || process.resourceUsage().maxRSS * 1024 >= recycleRssBytes) break;
      if (!backend) {
        if (process.memoryUsage().heapUsed >= recycleHeapBytes) break;
        continue;
      }
      // For the full backend the syntax alone nearly fills the recycle
      // threshold. Discard the checker first, then fall back to a new worker
      // if retained data leaves less than 640 MiB for semantic checking.
      program = undefined;
      global.gc();
      if (process.memoryUsage().heapUsed >= (childHeapMiB - 640) * 1024 ** 2) break;
      program = create();
      // Compiler redirects can produce a new SourceFile wrapper. Verify the
      // entire graph again and always pass this Program its own objects.
      const again = program.getSourceFiles();
      lookup = new Map(again.map(source => [source.fileName, source]));
      assert.equal(again.length, graph.length, "W3_TYPECHECK_COMPLETE_GRAPH_CHANGED");
      assert.equal(lookup.size, graph.length, "W3_TYPECHECK_COMPLETE_GRAPH_CHANGED");
      for (const pin of graph) {
        const current = lookup.get(pin.path);
        assert(current && current.isDeclarationFile === pin.declaration && sha(current.text) === pin.sha256,
          "W3_TYPECHECK_COMPLETE_GRAPH_CHANGED");
      }
      commonDiagnostics = diagnosticsForProgram();
    }
  }
} else {
  assert(args.length === 4 && args[0] === "--project" && args[2] === "--output"
    && isAbsolute(args[1]) && isAbsolute(args[3]), "W3_TYPECHECK_ABSOLUTE_PROJECT_AND_NEW_OUTPUT_REQUIRED");
  const project = args[1], output = args[3];
  assert(!existsSync(output), "W3_TYPECHECK_NEW_OUTPUT_REQUIRED");
  mkdirSync(output, { mode: 0o700 });
  const started = performance.now(), steps = [];
  let passed = false, graph = null, failure = null;
  const run = part => {
    assert(process.memoryUsage().heapUsed < 128 * 1024 ** 2, "W3_TYPECHECK_PARENT_HEAP_BOUND");
    const remaining = Math.floor(300000 - (performance.now() - started));
    assert(remaining > 0, "W3_TYPECHECK_ORIGINAL_TOTAL_TIME_BOUND");
    const log = join(output, part + ".log"), fd = openSync(log, "wx");
    const at = performance.now();
    let child;
    try {
      child = spawnSync(process.execPath, ["--expose-gc", "--max-old-space-size=" + childHeapMiB, import.meta.filename,
        "--worker", project, output, part], { stdio: ["ignore", fd, fd], timeout: remaining });
    } finally { closeSync(fd) }
    const step = { part, exitCode: child.status, signal: child.signal, elapsedMs: performance.now() - at,
      log, sha256: sha(readFileSync(log)), heapMiB: childHeapMiB };
    steps.push(step); console.log(JSON.stringify(step));
    assert.equal(child.status, 0, "W3_FULL_CONTEXT_TYPECHECK_PART_FAILED:" + part);
  };
  const checkReceipt = part => {
    const receipt = json(join(output, part + ".json"));
    assert(Number.isSafeInteger(receipt.peakRssBytes) && receipt.peakRssBytes > 0
      && receipt.peakRssBytes + process.resourceUsage().maxRSS * 1024 <= aggregateRssBytes,
      "W3_TYPECHECK_ORIGINAL_AGGREGATE_RSS_BOUND");
    assert.deepEqual(receipt.identity, graph.identity, "W3_TYPECHECK_COMPLETE_GRAPH_CHANGED");
    assert.deepEqual(receipt.diagnostics, [], "W3_TYPECHECK_DIAGNOSTICS_FAILED");
    return receipt.checked;
  };
  try {
    run("discover"); graph = json(join(output, "graph.json"));
    checkReceipt("discover");
    const checked = [];
    let next = 0;
    while (next < partitions) {
      const first = next;
      // Discovery wrote at least the first independent semantic receipt.
      // Every receipt, including that one, must cover the exact partition.
      if (first !== 0) run(String(first));
      while (next < partitions && existsSync(join(output, next + ".json"))) {
        const files = checkReceipt(String(next));
        assert.deepEqual(files, graph.buckets[next].files, "W3_TYPECHECK_PARTITION_POPULATION_CHANGED");
        checked.push(...files);
        next++;
      }
      assert(next > first, "W3_TYPECHECK_BATCH_DID_NOT_COMPLETE_A_PARTITION");
    }
    const expected = graph.files.filter(file => !file.declaration).map(file => file.path).sort();
    checked.sort();
    assert.deepEqual(checked, expected, "W3_COMPLETE_SEMANTIC_COVERAGE_REQUIRED");
    assert.equal(new Set(checked).size, checked.length, "W3_DUPLICATE_SEMANTIC_COVERAGE");
    assert(performance.now() - started < 300000, "W3_TYPECHECK_ORIGINAL_TOTAL_TIME_BOUND");
    passed = true;
  } catch (error) {
    failure = error.message; process.exitCode = 1;
  } finally {
    save(join(output, "report.json"), {
      schema: "finnor.w3.bounded-full-context-typecheck.v1", project,
      status: passed ? "PASS_COMPLETE_PROGRAM_DIAGNOSTICS" : "FAILED_RETAINED", failure,
      identity: graph?.identity ?? null, completeGraphFiles: graph?.files.length ?? null,
      semanticFiles: graph?.files.filter(file => !file.declaration).length ?? null,
      everyPartitionUsesCompleteProgram: true, changedOnly: false, substituteDeclarations: false,
      wallBoundMs: 300000, serialPartitions: partitions, childHeapMiB, parentHeapBoundMiB: 128, aggregateRssBytes,
      elapsedMs: performance.now() - started, steps, compilerProcesses: steps.length,
      originalProjectSkipLibCheckUnchanged: true,
    });
    console.log(JSON.stringify({ status: passed ? "PASS_COMPLETE_PROGRAM_DIAGNOSTICS" : "FAILED_RETAINED", failure }));
  }
}
