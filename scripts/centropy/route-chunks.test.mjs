import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { createRequire } from "node:module"
import { gzipSync } from "node:zlib"
import test from "node:test"
import { assessGraph, decodeJson, eagerClosure, forbiddenDeskModule, inspectRegistration, inspectRuntime, inspectSourceMap, modulePath } from "./route-chunks.mjs"
import { attributeProfile } from "./route-chunks-cpu.mjs"
import { artifactFileIncluded } from "./route-startup-api-artifacts.mjs"

const require = createRequire(import.meta.url)
const { SourceMapGenerator } = require("source-map-js")
const replay = "src/components/centropy/canvas/CausalReplayPanel.tsx"
const world = "src/components/centropy/world/WorldExplorer.tsx"

test("API artifact identity includes emitted code and tracing inventories while excluding compiler state", () => {
  for (const path of ["BUILD_ID", "required-server-files.json", "server/app/api/me/route.js", "server/app/api/me/route.js.nft.json", "server/chunks/native.wasm", "next-server.js.nft.json"])
    assert.equal(artifactFileIncluded(path), true, path)
  for (const path of ["cache", "cache/webpack/server-production/0.pack", "types/app/api/me/route.ts", "diagnostics/build-diagnostics.json", "trace", "trace-build"])
    assert.equal(artifactFileIncluded(path), false, path)
})

test("emitted source mappings, not unused source names, establish chunk membership", () => {
  const generator = new SourceMapGenerator()
  generator.addMapping({ generated: { line: 1, column: 0 }, original: { line: 1, column: 0 }, source: replay })
  generator.setSourceContent(replay, "export const completePanel = true")
  const map = generator.toJSON()
  map.sources.push(world)
  map.sourcesContent.push("unused")
  assert.deepEqual(inspectSourceMap(map), [{ path: replay, sourceSha256: createHash("sha256").update("export const completePanel = true").digest("hex") }])
})

test("a direct emitted full catalogue JSON fails Desk without its TypeScript resolver", () => {
  const catalogue = "src/lib/centropy/capability-manifest.generated.json"
  const payload = JSON.stringify({ schemaVersion: 1, capabilities: [{ capabilityId: "fixture", classification: "READ" }] })
  const code = `(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push([document.currentScript,1,e=>{e.s(["desk",0,true])},2,(e,t,a)=>{t.exports=JSON.parse(${JSON.stringify(payload)})}]);`
  const { registrations } = inspectRegistration(code)
  const generator = new SourceMapGenerator()
  const desk = "src/components/centropy/canvas/EmployeeDesk.tsx"
  generator.addMapping({ generated: { line: 1, column: registrations[0].startOffset }, original: { line: 1, column: 0 }, source: desk })
  generator.setSourceContent(desk, "export const desk = true")
  const map = generator.toJSON()
  map.sources.push(`turbopack:///[project]/checkout/${catalogue}.[json].cjs/turbopack:///checkout/${catalogue}`)
  map.sourcesContent.push(payload)
  assert.deepEqual(inspectSourceMap(map).map(module => module.path), [desk], "unused JSON source names are not emission evidence")
  const modules = inspectSourceMap(map, { code, registrations })
  assert.equal(modules.find(module => module.path === catalogue)?.provenance, "exact compiled JSON literal matches source body")
  assert.deepEqual(registrations[1].mappedModules, [catalogue])
  const clean = { unmappedChunks: [], forbiddenDeskModules: [], mappedModules: [], worldRendererModules: [], replayRendererModules: [] }
  const route = { ...clean, mappedModules: modules.map(module => module.path) }
  const graph = { routes: { home: clean, desk: route, deskWork: route, investigation: clean, world: { ...clean, worldRendererModules: [world] } }, replaySourceSha256: ["fixture"] }
  const failures = assessGraph(graph).filter(item => !item.pass)
  assert.equal(failures.length, 2)
  for (const failure of failures) assert.deepEqual(failure.evidence, [catalogue])
  const workspace = "src/components/centropy/shell/CentropyWorkspace.tsx"
  graph.routes.home = { ...clean, mappedModules: [workspace] }
  assert.deepEqual(assessGraph(graph).find(item => !item.pass && item.name.startsWith("home:"))?.evidence, [workspace])
})

test("async imports remain separate from eager dependencies in compiled registration", () => {
  const code = '(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push([document.currentScript,1,e=>{e.i(2);const panel=()=>e.A(3);e.s(["panel",0,panel])},3,e=>{e.v(i=>Promise.all(["static/chunks/replay.js"].map(p=>e.l(p))).then(()=>i(4)))}]);'
  const graph = inspectRegistration(code)
  assert.deepEqual(graph.eagerChunks, [])
  assert.deepEqual(graph.registrations[0].imports, ["2"])
  assert.deepEqual(graph.registrations[0].dynamicImports, ["3"])
  assert.deepEqual(graph.registrations[1].chunkReferences, ["static/chunks/replay.js"])
  assert.equal(graph.registrations[1].generatedAsyncLoader, true)
  assert.equal(inspectRegistration(code.replace("e.v(i=>", "doPrivateWork();e.v(i=>")).registrations[1].generatedAsyncLoader, false)
})

test("a missing compiled dependency fails closed and async chunk references are not eager", () => {
  const chunks = { "entry.js": { eagerChunks: ["shared.js"], registrations: [{ chunkReferences: ["world.js"] }] }, "shared.js": { eagerChunks: [] } }
  assert.deepEqual(eagerClosure(["entry.js"], chunks), ["entry.js", "shared.js"])
  assert.throws(() => eagerClosure(["missing.js"], chunks), /missing compiled chunk/)
})

test("portable module paths retain World and replay identities across linked roots", () => {
  assert.equal(modulePath(`turbopack:///[project]/checkout/${world}`), world)
  assert.equal(modulePath("file:///arbitrary/dependencies/node_modules/react/index.js"), "node_modules/react/index.js")
  assert.equal(forbiddenDeskModule(world), true)
  assert.equal(forbiddenDeskModule(replay), true)
  assert.equal(forbiddenDeskModule("src/components/centropy/world/world-context.ts"), false)
})

function fixtureChunk(modules) {
  return { bytes: 100, sourceMap: { sha256: "fixture" }, modules: modules.map(path => ({ path })), registrations: [{ ids: ["1"] }], eagerChunks: [] }
}
function deskEvidence(urls) {
  return { journeys: [{ entry: "desk", cache: "cold", trial: 1, status: "PASS", stages: ["first-action", "follow-up", "complete"].map(name => ({ name, scriptUrls: urls, executedScriptUrls: [] })) }] }
}

test("complete phase coverage preserves a failed or unverified signed browser journey", () => {
  const graph = { chunks: { "static/chunks/desk.js": fixtureChunk(["src/components/centropy/canvas/EmployeeDesk.tsx"]) } }
  const evidence = deskEvidence(["/_next/static/chunks/desk.js"])
  evidence.journeys[0].status = "INCOMPLETE"
  const result = inspectRuntime(graph, evidence)
  assert.equal(result.journeys[0].status, "INCOMPLETE")
  assert.equal(result.journeys[0].stages.length, 3)
  assert.deepEqual(result.assertions.filter(item => !item.pass).map(item => item.evidence), ["INCOMPLETE"])
  delete evidence.journeys[0].status
  assert.deepEqual(inspectRuntime(graph, evidence).assertions.filter(item => !item.pass).map(item => item.evidence), ["UNVERIFIED"])
  evidence.journeys[0].status = "PASS"
  assert(inspectRuntime(graph, evidence).assertions.every(item => item.pass))
})

test("a mapless namespace bridge requires the exact pure shape and a mapped import in its closure", () => {
  const code = '(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push([document.currentScript,2,t=>{"use strict";var o=t.i(1);t.s(["z",0,o])}]);'
  const registration = inspectRegistration(code).registrations[0]
  assert.deepEqual(registration.generatedNamespaceReexport, { importId: "1", exportName: "z" })
  assert.equal(inspectRegistration(code.replace('var o=', 'sideEffect();var o=')).registrations[0].generatedNamespaceReexport, undefined)
  assert.equal(inspectRegistration(code.replace('t.i(1)', 't[i](1)')).registrations[0].generatedNamespaceReexport, undefined)
  assert.equal(inspectRegistration(code.replace('["z",0,o]', '["z",0,other]')).registrations[0].generatedNamespaceReexport, undefined)
  const mapped = fixtureChunk(["node_modules/zod/index.js"])
  mapped.registrations = [{ ids: ["1"], mappedModules: ["node_modules/zod/index.js"] }]
  const bridge = { ...fixtureChunk([]), registrations: [registration] }
  const graph = { chunks: { "static/chunks/zod.js": mapped, "static/chunks/bridge.js": bridge } }
  const together = deskEvidence(["/_next/static/chunks/zod.js", "/_next/static/chunks/bridge.js"])
  assert(inspectRuntime(graph, together).assertions.every(item => item.pass))
  const alone = inspectRuntime(graph, deskEvidence(["/_next/static/chunks/bridge.js"]))
  assert(alone.assertions.some(item => !item.pass && item.name.includes("mapped")))
})

test("speculatively downloaded World code fails Desk even when no function executed", () => {
  const graph = { chunks: { "static/chunks/desk.js": fixtureChunk(["src/components/centropy/canvas/EmployeeDesk.tsx"]), "static/chunks/world.js": fixtureChunk([world]) } }
  const result = inspectRuntime(graph, deskEvidence(["https://local.invalid/_next/static/chunks/desk.js", "https://local.invalid/_next/static/chunks/world.js"]))
  assert.equal(result.assertions.filter(item => !item.pass).length, 3)
  assert.deepEqual(result.journeys[0].stages[0].evaluatedChunkContents.mappedModules, [])
})

test("empty maps and runtime scripts from a different build cannot produce a clean proof", () => {
  const graph = { chunks: { "static/chunks/desk.js": fixtureChunk([]) } }
  const result = inspectRuntime(graph, deskEvidence(["/_next/static/chunks/desk.js"]))
  assert(result.assertions.some(item => !item.pass && item.name.includes("mapped")))
  assert.throws(() => inspectRuntime(graph, deskEvidence(["/_next/static/chunks/stale.js"])), /not from this build/)
})

test("only positive coverage of the exact module factory proves initialization", () => {
  const chunk = fixtureChunk([replay])
  chunk.registrations = [{ ids: ["42"], startOffset: 10, endOffset: 90, mappedModules: [replay] }]
  const graph = { chunks: { "static/chunks/replay.js": chunk } }
  const evidence = deskEvidence(["/_next/static/chunks/replay.js"])
  for (const stage of evidence.journeys[0].stages) stage.coverage = [{ url: "/_next/static/chunks/replay.js", functions: [
    { ranges: [{ startOffset: 0, endOffset: 100, count: 1 }] },
    { ranges: [{ startOffset: 10, endOffset: 90, count: 0 }] },
    { ranges: [{ startOffset: 25, endOffset: 40, count: 1 }] },
  ] }]
  assert.deepEqual(inspectRuntime(graph, evidence).journeys[0].stages[0].initializedModules, [])
  evidence.journeys[0].stages[0].coverage[0].functions[1].ranges[0].count = 1
  assert.deepEqual(inspectRuntime(graph, evidence).journeys[0].stages[0].initializedModules, [replay])
})

test("compressed evidence retains diagnostic attribution and keeps idle, GC and unknown time separate", async () => {
  const frame = (functionName, url = "") => ({ functionName, url, lineNumber: 0, columnNumber: 0 })
  const profile = { startTime: 0, endTime: 9000, nodes: [
    { id: 1, callFrame: frame("(root)"), children: [2, 4, 5, 6] },
    { id: 2, callFrame: frame("load", "mapped"), children: [3] },
    { id: 3, callFrame: frame("JSON.parse") },
    { id: 4, callFrame: frame("(idle)") },
    { id: 5, callFrame: frame("(garbage collector)") },
    { id: 6, callFrame: frame("unknown") },
  ], samples: [3, 4, 5, 6], timeDeltas: [2000, 5000, 1000, 1000] }
  const report = { source: { buildId: "fixture" }, diagnostics: [{ cpuProfile: "fixture.cpuprofile.gz" }] }
  assert.deepEqual(decodeJson(gzipSync(Buffer.from(JSON.stringify(report))), "measurements.json.gz"), report)
  assert.deepEqual(decodeJson(Buffer.from(JSON.stringify(report)), "measurements.json"), report)
  const runtime = deskEvidence(["/_next/static/chunks/desk.js"])
  assert.deepEqual(decodeJson(gzipSync(Buffer.from(JSON.stringify(runtime))), "runtime-chunks.json.gz"), runtime)
  const result = await attributeProfile(decodeJson(gzipSync(Buffer.from(JSON.stringify(profile))), "fixture.cpuprofile.gz"), async call => call.url === "mapped"
    ? { source: "src/product.ts", category: "product", name: "load" } : null)
  assert.equal(result.sampledMs, 9)
  assert.equal(result.nonIdleSampledMs, 4)
  assert.equal(result.categories.find(item => item.name === "product").sampledMs, 2)
  assert.equal(result.categories.find(item => item.name === "(idle)").sampledMs, 5)
  assert.equal(result.categories.find(item => item.name === "(garbage collector)").sampledMs, 1)
  assert.equal(result.categories.find(item => item.name.includes("unattributed")).sampledMs, 1)
})
