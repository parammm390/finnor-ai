#!/usr/bin/env node
/**
 * Inspect the emitted Next/Turbopack production graph, never a source-import approximation.
 * Build with CENTROPY_ROUTE_CHUNK_PROOF=1 first. Browser source maps are evidence inputs;
 * they are not fetched by the measured page and remain disabled in ordinary releases.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFile, readdir, mkdir, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { gunzipSync } from "node:zlib"
import vm from "node:vm"

const require = createRequire(import.meta.url)
const { parse } = require("next/dist/compiled/acorn")
const { SourceMapConsumer } = require("source-map-js")
const hash = bytes => createHash("sha256").update(bytes).digest("hex")
const sorted = values => [...new Set(values)].sort()

export function decodeJson(bytes, path) {
  return JSON.parse((path.endsWith(".gz") ? gunzipSync(bytes) : bytes).toString("utf8"))
}

export async function readJsonFile(path) {
  return decodeJson(await readFile(path), path)
}

export const ROUTES = {
  home: "/centropy",
  desk: "/centropy/desk",
  deskWork: "/centropy/desk/work",
  investigation: "/centropy/investigations/[threadId]",
  world: "/centropy/world",
}

export function modulePath(value) {
  let name = decodeURIComponent(String(value)).replaceAll("\\", "/")
  // JSON source names include both a generated CommonJS wrapper identity and
  // the original file identity. The latter is the source whose body is stored.
  if (name.includes(".[json].") && name.includes("/turbopack:///")) name = name.slice(name.lastIndexOf("/turbopack:///") + 1)
  // Linked dependency roots and disposable checkouts must not become evidence paths.
  const dependency = name.indexOf("/node_modules/")
  if (dependency >= 0) return name.slice(dependency + 1)
  for (const root of ["/finnor-os/", "/src/", "/scripts/"]) {
    const index = name.indexOf(root)
    if (index >= 0) return name.slice(index + 1)
  }
  if (/(?:^|\/)(?:instrumentation(?:-client)?\.[jt]s|sentry\.(?:client|server|edge)\.config\.[jt]s)$/.test(name)) return name.split("/").at(-1)
  name = name.replace(/^turbopack:\/\/\//, "").replace(/^\[project\]\//, "")
  if (name.startsWith("file://") || isAbsolute(name)) return `<external>/${name.split("/").at(-1)}`
  return name
}

export function forbiddenDeskModule(name) {
  return /^src\/components\/centropy\/world\/(?!world-context\.ts$)/.test(name)
    || /^src\/components\/centropy\/canvas\/(?:CausalReplay|causal-replay)/.test(name)
}

function walk(node, visit) {
  if (!node || typeof node !== "object") return
  if (typeof node.type === "string") visit(node)
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) for (const child of value) walk(child, visit)
    else if (value && typeof value === "object") walk(value, visit)
  }
}

function staticValue(node) {
  if (!node) return undefined
  if (node.type === "Literal") return node.value
  if (node.type === "ArrayExpression") return node.elements.map(staticValue)
  if (node.type === "ObjectExpression") return Object.fromEntries(node.properties
    .filter(property => property.type === "Property")
    .map(property => [property.key.name ?? property.key.value, staticValue(property.value)]))
  return undefined
}

function propertyName(node) {
  return node?.type === "MemberExpression" ? node.property.name ?? node.property.value : undefined
}

function isAsyncLoaderFactory(factory, context) {
  // Turbopack's generated import() loader has no user source map. Permit that
  // exact wrapper shape, not an arbitrary mapless factory with a chunk string.
  const statement = factory.body.type === "BlockStatement" && factory.body.body.length === 1
    ? factory.body.body[0] : null
  const exportCall = statement?.type === "ExpressionStatement" ? statement.expression : null
  if (exportCall?.type !== "CallExpression" || exportCall.callee.object?.name !== context
    || propertyName(exportCall.callee) !== "v" || exportCall.arguments.length !== 1) return false
  const load = exportCall.arguments[0]
  if (load?.type !== "ArrowFunctionExpression" || load.params.length !== 1 || load.params[0].type !== "Identifier") return false
  const then = load.body
  const all = then?.callee?.object
  if (then?.type !== "CallExpression" || propertyName(then.callee) !== "then" || then.arguments.length !== 1
    || all?.type !== "CallExpression" || all.callee.object?.name !== "Promise") return false
  const result = then.arguments[0]
  if (result?.type !== "ArrowFunctionExpression" || result.params.length !== 0
    || result.body?.type !== "CallExpression" || result.body.callee.name !== load.params[0].name
    || result.body.arguments.length !== 1 || result.body.arguments[0].type !== "Literal") return false
  // import() can resolve an already present module without loading a new chunk.
  if (propertyName(all.callee) === "resolve" && all.arguments.length === 0) return true
  if (propertyName(all.callee) !== "all" || all.arguments.length !== 1) return false
  const map = all.arguments[0], assets = map?.callee?.object
  if (map?.type !== "CallExpression" || propertyName(map.callee) !== "map" || map.arguments.length !== 1
    || assets?.type !== "ArrayExpression" || !assets.elements.length
    || !assets.elements.every(item => item?.type === "Literal" && /^static\/chunks\/[^/]+\.(js|css)$/.test(item.value))) return false
  const each = map.arguments[0]
  return each?.type === "ArrowFunctionExpression" && each.params.length === 1 && each.params[0].type === "Identifier"
    && each.body?.type === "CallExpression" && each.body.callee.object?.name === context && propertyName(each.body.callee) === "l"
    && each.body.arguments.length === 1 && each.body.arguments[0].name === each.params[0].name
}

function namespaceReexport(factory, context) {
  // Turbopack emits mapless namespace bridges for optimized barrel imports.
  // Permit only a strict directive, one static namespace import, and its export.
  const body = factory.body.type === "BlockStatement" ? factory.body.body : []
  if (factory.params.length !== 1 || factory.params[0].type !== "Identifier" || factory.async || factory.generator
    || body.length !== 3 || body[0].type !== "ExpressionStatement" || body[0].directive !== "use strict") return undefined
  const declaration = body[1]
  if (declaration.type !== "VariableDeclaration" || declaration.kind !== "var" || declaration.declarations.length !== 1) return undefined
  const binding = declaration.declarations[0], call = binding.init
  if (binding.id.type !== "Identifier" || binding.id.name === context || call?.type !== "CallExpression"
    || call.callee.computed || call.callee.object?.name !== context
    || propertyName(call.callee) !== "i" || call.arguments.length !== 1 || call.arguments[0].type !== "Literal"
    || !["number", "string"].includes(typeof call.arguments[0].value)) return undefined
  const exported = body[2].type === "ExpressionStatement" ? body[2].expression : null
  const values = exported?.arguments?.[0]
  if (exported?.type !== "CallExpression" || exported.callee.computed || exported.callee.object?.name !== context || propertyName(exported.callee) !== "s"
    || exported.arguments.length !== 1 || values?.type !== "ArrayExpression" || values.elements.length !== 3) return undefined
  const [name, mode, value] = values.elements
  if (name?.type !== "Literal" || typeof name.value !== "string" || mode?.type !== "Literal" || mode.value !== 0
    || value?.type !== "Identifier" || value.name !== binding.id.name) return undefined
  return { importId: String(call.arguments[0].value), exportName: name.value }
}

function generatedJsonLiteralHash(factory) {
  // JSON modules have no generated source-map positions in Turbopack. Match
  // only its pure emitted wrapper, then bind the literal to exact source body
  // bytes. An unused JSON sources[] entry alone is never evidence of emission.
  const body = factory.body
  if (body.type !== "BlockStatement" || body.body.length !== 1) return undefined
  const assignment = body.body[0]?.type === "ExpressionStatement" ? body.body[0].expression : null
  const parseCall = assignment?.right
  if (assignment?.type !== "AssignmentExpression" || assignment.operator !== "="
    || assignment.left?.object?.name !== factory.params[1]?.name || propertyName(assignment.left) !== "exports"
    || parseCall?.type !== "CallExpression" || parseCall.callee.object?.name !== "JSON"
    || propertyName(parseCall.callee) !== "parse" || parseCall.arguments.length !== 1
    || parseCall.arguments[0]?.type !== "Literal" || typeof parseCall.arguments[0].value !== "string") return undefined
  return hash(parseCall.arguments[0].value)
}

export function chunkPath(value) {
  if (typeof value !== "string" || !value.includes("static/chunks/")) return null
  let path
  try { path = decodeURIComponent(new URL(value, "https://evidence.invalid").pathname) } catch { return null }
  path = path.replace(/^\/_next\//, "").replace(/^\//, "")
  return /^static\/chunks\/.+\.js$/.test(path) && !path.split("/").includes("..") ? path : null
}

export function inspectRegistration(code) {
  const ast = parse(code, { ecmaVersion: "latest", sourceType: "script", allowReturnOutsideFunction: true })
  const registrations = []
  const eagerChunks = []
  walk(ast, node => {
    if (node.type !== "CallExpression" || propertyName(node.callee) !== "push"
      || node.arguments[0]?.type !== "ArrayExpression") return
    const owner = code.slice(node.callee.object.start, node.callee.object.end)
    if (!owner.includes("TURBOPACK")) return
    const elements = node.arguments[0].elements
    let ids = []
    for (const element of elements.slice(1)) {
      if (element?.type === "Literal" && ["string", "number"].includes(typeof element.value)) {
        ids.push(String(element.value))
      } else if (element?.type === "ArrowFunctionExpression" || element?.type === "FunctionExpression") {
        const context = element.params[0]?.name
        const imports = [], dynamicImports = [], referencedChunks = []
        walk(element.body, child => {
          if (child.type === "Literal" && chunkPath(child.value)) referencedChunks.push(chunkPath(child.value))
          if (child.type !== "CallExpression" || child.callee?.object?.name !== context) return
          const method = propertyName(child.callee)
          const id = staticValue(child.arguments[0])
          if (!["number", "string"].includes(typeof id)) return
          if (method === "i" || method === "r") imports.push(String(id))
          if (method === "A") dynamicImports.push(String(id))
        })
        registrations.push({ ids, startOffset: element.start, endOffset: element.end, imports: sorted(imports), dynamicImports: sorted(dynamicImports), chunkReferences: sorted(referencedChunks), generatedAsyncLoader: isAsyncLoaderFactory(element, context), generatedNamespaceReexport: namespaceReexport(element, context), jsonLiteralSha256: generatedJsonLiteralHash(element) })
        ids = []
      } else if (element?.type === "ObjectExpression") {
        const metadata = staticValue(element)
        for (const item of metadata?.otherChunks ?? []) {
          const path = chunkPath(typeof item === "string" ? item : item?.path)
          if (path) eagerChunks.push(path)
        }
      }
    }
  })
  return { registrations, eagerChunks: sorted(eagerChunks) }
}

export function inspectSourceMap(map, { code, registrations = [] } = {}) {
  const modules = new Map()
  const jsonSources = new Set()
  const positions = [0]
  if (code) for (let index = 0; index < code.length; index++) if (code[index] === "\n") positions.push(index + 1)
  const factories = registrations.map(registration => ({ registration, sources: new Set() })).sort((a, b) => a.registration.startOffset - b.registration.startOffset)
  function factoryAt(offset) {
    let low = 0, high = factories.length - 1
    while (low <= high) {
      const mid = (low + high) >>> 1, factory = factories[mid]
      if (offset < factory.registration.startOffset) high = mid - 1
      else if (offset >= factory.registration.endOffset) low = mid + 1
      else return factory
    }
    return null
  }
  function visit(part, base = { line: 0, column: 0 }) {
    for (const section of part.sections ?? []) visit(section.map, { line: base.line + section.offset.line, column: section.offset.column + (section.offset.line === 0 ? base.column : 0) })
    if (!part.mappings || !part.sources?.length) return
    const consumer = new SourceMapConsumer(part)
    // An unused sources[] entry is not evidence that a module was emitted.
    const mapped = new Set()
    consumer.eachMapping(mapping => {
      if (mapping.source === null || mapping.originalLine === null) return
      mapped.add(mapping.source)
      if (code) {
        const line = base.line + mapping.generatedLine - 1
        const column = mapping.generatedColumn + (mapping.generatedLine === 1 ? base.column : 0)
        const offset = positions[line] + column
        factoryAt(offset)?.sources.add(modulePath(mapping.source))
      }
    })
    for (const source of mapped) {
      const content = consumer.sourceContentFor(source, true)
      const name = modulePath(source)
      const next = content === null ? null : hash(content)
      const previous = modules.get(name)
      assert(previous === undefined || previous === next, `Conflicting source content for ${name}`)
      modules.set(name, next)
    }
    for (const [index, source] of part.sources.entries()) {
      const name = modulePath(source)
      if (!name.endsWith(".json") || mapped.has(source)) continue
      // The synthetic JSON URI embeds another URI. SourceMapConsumer normalizes
      // that unusual name; the parallel raw arrays preserve its exact content.
      const content = part.sourcesContent?.[index]
      if (typeof content !== "string") continue
      const sha256 = hash(content)
      const matching = factories.filter(factory => factory.registration.jsonLiteralSha256 === sha256)
      if (!matching.length) continue
      const previous = modules.get(name)
      assert(previous === undefined || previous === sha256, `Conflicting source content for ${name}`)
      modules.set(name, sha256)
      jsonSources.add(name)
      for (const factory of matching) factory.sources.add(name)
    }
    consumer.destroy?.()
  }
  visit(map)
  for (const factory of factories) factory.registration.mappedModules = sorted(factory.sources)
  return [...modules].sort(([a], [b]) => a.localeCompare(b)).map(([path, sourceSha256]) => ({ path, sourceSha256,
    ...(jsonSources.has(path) ? { provenance: "exact compiled JSON literal matches source body" } : {}) }))
}

async function filesBelow(directory) {
  const entries = await readdir(directory, { withFileTypes: true })
  const result = []
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) result.push(...await filesBelow(path))
    else if (entry.isFile()) result.push(path)
  }
  return result
}

export function eagerClosure(seeds, chunks) {
  const seen = new Set()
  const queue = [...seeds]
  while (queue.length) {
    const file = queue.pop()
    if (seen.has(file)) continue
    assert(chunks[file], `Manifest references a missing compiled chunk: ${file}`)
    seen.add(file)
    queue.push(...chunks[file].eagerChunks)
  }
  return sorted(seen)
}

function summarizeChunks(files, chunks) {
  const names = sorted(files.flatMap(file => chunks[file].modules.map(module => module.path)))
  const mappedIds = new Set(files.flatMap(file => chunks[file].registrations
    .filter(factory => factory.mappedModules?.length).flatMap(factory => factory.ids)))
  return {
    chunks: sorted(files),
    decodedBytes: files.reduce((sum, file) => sum + chunks[file].bytes, 0),
    mappedModules: names,
    worldRendererModules: names.filter(name => name.startsWith("src/components/centropy/world/") && !name.endsWith("/world-context.ts")),
    replayRendererModules: names.filter(name => /^src\/components\/centropy\/canvas\/(?:CausalReplay|causal-replay)/.test(name)),
    forbiddenDeskModules: names.filter(forbiddenDeskModule),
    unmappedChunks: files.filter(file => {
      const chunk = chunks[file]
      if (/^static\/chunks\/turbopack-/.test(file) && !chunk.registrations.length) return false
      return !chunk.sourceMap || (!chunk.modules.length && !(chunk.registrations.length && chunk.registrations.every(item => item.generatedAsyncLoader
        || item.generatedNamespaceReexport && mappedIds.has(item.generatedNamespaceReexport.importId))))
    }),
  }
}

export async function readProductionGraph(buildDirectory) {
  const build = resolve(buildDirectory)
  const buildId = (await readFile(join(build, "BUILD_ID"), "utf8")).trim()
  assert(buildId && buildId !== "development", "A completed production build is required")
  const manifestBytes = await readFile(join(build, "build-manifest.json"))
  const buildManifest = JSON.parse(manifestBytes)
  assert(buildManifest.chunkLoadingGlobal === "TURBOPACK", "This proof requires the production Turbopack graph")
  const chunks = {}
  const files = (await filesBelow(join(build, "static", "chunks"))).filter(file => file.endsWith(".js"))
  for (const file of files) {
    const bytes = await readFile(file)
    const code = bytes.toString("utf8")
    const path = relative(build, file).split(sep).join("/")
    const registration = inspectRegistration(code)
    const match = [...code.matchAll(/\/\/[#@]\s*sourceMappingURL=(\S+)/g)].at(-1)
    let sourceMap = null, modules = []
    if (match && !match[1].startsWith("data:")) {
      const mapFile = resolve(dirname(file), match[1])
      assert(!relative(build, mapFile).startsWith(".."), `Source map escaped build: ${path}`)
      const mapBytes = await readFile(mapFile)
      sourceMap = { path: relative(build, mapFile).split(sep).join("/"), sha256: hash(mapBytes) }
      modules = inspectSourceMap(JSON.parse(mapBytes), { code, registrations: registration.registrations })
    }
    chunks[path] = { bytes: bytes.length, sha256: hash(bytes), sourceMap, modules, ...registration }
  }
  const importSources = new Map()
  for (const chunk of Object.values(chunks)) for (const factory of chunk.registrations) for (const id of factory.ids)
    importSources.set(id, sorted([...(importSources.get(id) ?? []), ...(factory.mappedModules ?? [])]))
  for (const chunk of Object.values(chunks)) for (const factory of chunk.registrations) if (factory.generatedNamespaceReexport)
    factory.generatedNamespaceReexport.mappedImportModules = importSources.get(factory.generatedNamespaceReexport.importId) ?? []
  const routes = {}
  for (const [name, route] of Object.entries(ROUTES)) {
    const manifestPath = `server/app${route}/page_client-reference-manifest.js`
    const bytes = await readFile(join(build, manifestPath))
    const sandbox = vm.createContext(Object.create(null))
    vm.runInContext(bytes.toString("utf8"), sandbox, { timeout: 1000 })
    const routeKey = `${route}/page`
    const manifest = sandbox.__RSC_MANIFEST?.[routeKey]
    assert(manifest?.entryJSFiles, `Missing emitted entryJSFiles for ${route}`)
    // entryJSFiles contains the complete route ancestry, including emitted error
    // boundaries. Include them conservatively; do not use the global clientModules
    // registry as though every registered module was an entry import.
    const entryEdges = Object.entries(manifest.entryJSFiles).map(([entry, files]) => ({
      entry: modulePath(entry), chunks: sorted(files.map(chunkPath).filter(Boolean)),
    }))
    const bootstrap = (buildManifest.rootMainFilesTree?.[routeKey] ?? buildManifest.rootMainFiles ?? []).map(chunkPath).filter(Boolean)
    const initial = eagerClosure(sorted([...bootstrap, ...entryEdges.flatMap(edge => edge.chunks)]), chunks)
    routes[name] = { route, manifest: { path: manifestPath, sha256: hash(bytes) }, entryEdges, bootstrap: sorted(bootstrap), ...summarizeChunks(initial, chunks) }
  }
  const assets = Object.values(chunks)
  const replay = assets.flatMap(chunk => chunk.modules).filter(module => module.path.endsWith("/CausalReplayPanel.tsx"))
  assert(replay.length, "No compiled complete CausalReplayPanel was found; missing output cannot pass the split proof")
  return {
    schema: "centropy.production-route-chunks/v1",
    build: { id: buildId, bundler: "Turbopack", manifestSha256: hash(manifestBytes), sourceMaps: "diagnostic production maps; source bodies excluded from this report" },
    routes,
    chunks,
    replaySourceSha256: sorted(replay.map(module => module.sourceSha256).filter(Boolean)),
  }
}

export function assessGraph(graph) {
  const assertions = []
  const check = (name, pass, evidence) => assertions.push({ name, pass, evidence })
  const home = graph.routes.home
  const privateModules = home.mappedModules.filter(path => /\/(?:PrivateHome|HomeCanvas|CentropyWorkspace)\.tsx$/.test(path))
  check("home: initial application chunks have source maps", !home.unmappedChunks.length, home.unmappedChunks)
  check("home: signed-out entry defers the private workspace", !privateModules.length, privateModules)
  for (const name of ["desk", "deskWork"]) {
    const route = graph.routes[name]
    check(`${name}: all initial application chunks have source maps`, !route.unmappedChunks.length, route.unmappedChunks)
    check(`${name}: initial compiled closure excludes World and Causal Replay`, !route.forbiddenDeskModules.length, route.forbiddenDeskModules)
    const sharedLeaks = route.mappedModules.filter(path => path.endsWith("/CentropyWorkspace.tsx")
      || path === "src/lib/centropy/capability-manifest.ts" || path === "src/lib/centropy/capability-manifest.generated.json")
    check(`${name}: shared shell excludes institutional workspace and full capability catalogue`, !sharedLeaks.length, sharedLeaks)
  }
  const investigation = graph.routes.investigation
  check("investigation: initial compiled closure excludes World renderer", !investigation.worldRendererModules.length, investigation.worldRendererModules)
  check("investigation: replay is an interaction boundary", !investigation.replayRendererModules.length, investigation.replayRendererModules)
  check("world: route owns WorldExplorer", graph.routes.world.worldRendererModules.some(name => name.endsWith("/WorldExplorer.tsx")), graph.routes.world.worldRendererModules)
  check("build: complete existing CausalReplayPanel has source provenance", graph.replaySourceSha256.length === 1, graph.replaySourceSha256)
  return assertions
}

export function compareGraphs(baseline, candidate) {
  assert(baseline.schema === candidate.schema, "Baseline graph schema differs")
  assert(baseline.replaySourceSha256?.length === 1 && candidate.replaySourceSha256?.length === 1, "Both builds must retain complete replay source provenance")
  const replayUnchanged = baseline.replaySourceSha256[0] === candidate.replaySourceSha256[0]
  return {
    baselineBuildId: baseline.build.id,
    replayUnchanged,
    assertions: [{ name: "CausalReplayPanel source is identical to the frozen production baseline", pass: replayUnchanged,
      evidence: { baseline: baseline.replaySourceSha256[0], candidate: candidate.replaySourceSha256[0] } }],
    // Earlier reports predate the home entry. Keep the other route pairs comparable.
    routes: Object.fromEntries(Object.keys(ROUTES).filter(name => name !== "home" || baseline.routes.home).map(name => [name, {
      baselineDecodedBytes: baseline.routes[name].decodedBytes,
      candidateDecodedBytes: candidate.routes[name].decodedBytes,
      candidateOverBaseline: candidate.routes[name].decodedBytes / baseline.routes[name].decodedBytes,
      baselineInitialChunks: baseline.routes[name].chunks.length,
      candidateInitialChunks: candidate.routes[name].chunks.length,
    }])),
  }
}

export function inspectRuntime(graph, evidence) {
  assert(Array.isArray(evidence.journeys) && evidence.journeys.length, "Runtime evidence must contain journeys")
  const journeys = evidence.journeys.map(journey => {
    assert(["desk", "investigation", "world"].includes(journey.entry), "Unknown runtime entry")
    assert(["cold", "warm"].includes(journey.cache), "Runtime cache mode must be explicit")
    const stages = journey.stages.map(stage => {
      assert(Array.isArray(stage.scriptUrls), "Each stage must include all downloaded script URLs")
      const fetched = sorted(stage.scriptUrls.map(chunkPath).filter(Boolean))
      const executed = sorted((stage.executedScriptUrls ?? []).map(chunkPath).filter(Boolean))
      for (const file of [...fetched, ...executed]) assert(graph.chunks[file], `Runtime script is not from this build: ${file}`)
      const initializedFactories = []
      for (const script of stage.coverage ?? []) {
        const path = chunkPath(script.url)
        if (!path) continue
        assert(graph.chunks[path], `Coverage script is not from this build: ${path}`)
        const functions = new Map((script.functions ?? []).filter(fn => fn.ranges?.length)
          .map(fn => [`${fn.ranges[0].startOffset}:${fn.ranges[0].endOffset}`, fn.ranges[0].count]))
        for (const registration of graph.chunks[path].registrations) {
          const count = functions.get(`${registration.startOffset}:${registration.endOffset}`) ?? 0
          if (count > 0) initializedFactories.push({ chunk: path, ids: registration.ids, sourceModules: registration.mappedModules ?? [], count,
            ...(registration.generatedNamespaceReexport ? { generatedNamespaceReexport: registration.generatedNamespaceReexport } : {}) })
        }
      }
      return { name: stage.name, fetched: summarizeChunks(fetched, graph.chunks), evaluatedChunkContents: summarizeChunks(executed, graph.chunks),
        ...(stage.coverage ? { initializedFactories, initializedModules: sorted(initializedFactories.flatMap(factory => factory.sourceModules)) } : {}) }
    })
    assert(stages.some(stage => stage.name === "first-action") && stages.some(stage => stage.name === "follow-up")
      && stages.some(stage => stage.name === "complete"), "Runtime evidence must include first action, follow-up and complete journey")
    return { entry: journey.entry, cache: journey.cache, trial: journey.trial, status: journey.status ?? "UNVERIFIED", stages }
  })
  const assertions = []
  for (const journey of journeys) {
    const label = `${journey.entry}/${journey.cache}/${journey.trial ?? 0}`
    assertions.push({ name: `${label}: signed browser journey completed without errors`, pass: journey.status === "PASS", evidence: journey.status })
    for (const stage of journey.stages) {
      assertions.push({ name: `${label}/${stage.name}: all downloaded application chunks mapped`, pass: !stage.fetched.unmappedChunks.length, evidence: stage.fetched.unmappedChunks })
      if (journey.entry === "desk") assertions.push({ name: `${label}/${stage.name}: no unused World or replay downloads`, pass: !stage.fetched.forbiddenDeskModules.length, evidence: stage.fetched.forbiddenDeskModules })
    }
    if (journey.entry === "investigation") {
      const followup = journey.stages.find(stage => stage.name === "follow-up")
      assertions.push({ name: `${label}: first replay open downloads the complete panel code`, pass: followup.fetched.replayRendererModules.some(name => name.endsWith("/CausalReplayPanel.tsx")), evidence: followup.fetched.replayRendererModules })
    }
  }
  return { journeys, assertions, executionScope: "evaluatedChunkContents lists code present in chunks with nonzero V8 coverage; it does not prove execution of every enclosed module. Where supplied, initializedModules uses exact generated factory ranges with positive outer V8 function counts and source mappings within those ranges. The signed browser outcome checks separately verify panel use." }
}

async function main() {
  const options = Object.fromEntries(process.argv.slice(2).map(arg => {
    const match = /^--([^=]+)=(.+)$/.exec(arg)
    assert(match, `Expected --name=value, received ${arg}`)
    return [match[1], match[2]]
  }))
  for (const name of Object.keys(options)) assert(["build", "out", "expect", "runtime", "baseline-report"].includes(name), `Unknown option: ${name}`)
  const expectation = options.expect ?? "split"
  assert(["split", "baseline", "report"].includes(expectation), "--expect must be split, baseline, or report")
  const graph = await readProductionGraph(options.build ?? ".next")
  graph.assertions = assessGraph(graph)
  if (options.runtime) {
    const runtime = await readJsonFile(options.runtime)
    assert(runtime.schema === "centropy.route-startup-runtime-chunks/v1" && runtime.source?.buildId === graph.build.id,
      "Runtime evidence must identify this exact production build")
    graph.runtime = inspectRuntime(graph, runtime)
  }
  if (options["baseline-report"]) graph.comparison = compareGraphs(await readJsonFile(options["baseline-report"]), graph)
  const failures = [...graph.assertions, ...(graph.runtime?.assertions ?? []), ...(graph.comparison?.assertions ?? [])].filter(assertion => !assertion.pass)
  graph.result = failures.length ? "BOUNDARY_VIOLATIONS" : "PASS"
  if (options.out) {
    await mkdir(dirname(resolve(options.out)), { recursive: true })
    await writeFile(options.out, `${JSON.stringify(graph, null, 2)}\n`)
  }
  console.log(JSON.stringify({ result: graph.result, buildId: graph.build.id, initial: Object.fromEntries(Object.entries(graph.routes).map(([name, route]) => [name, { bytes: route.decodedBytes, chunks: route.chunks.length, worldModules: route.worldRendererModules.length, replayModules: route.replayRendererModules.length }])), failures }, null, 2))
  if (expectation === "split") assert(!failures.length, "Compiled route boundary assertion failed")
  if (expectation === "baseline") assert(graph.routes.desk.forbiddenDeskModules.length && graph.routes.deskWork.forbiddenDeskModules.length, "Frozen baseline did not reproduce the shared renderer dependency")
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch(error => {
  console.error(error.stack ?? error)
  process.exitCode = 1
})
