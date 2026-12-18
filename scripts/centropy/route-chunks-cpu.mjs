#!/usr/bin/env node
/** Diagnostic attribution only. Scored CPU comes from the separate unprofiled trials. */
import assert from "node:assert/strict"
import { readFile, mkdir, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { chunkPath, modulePath, readJsonFile } from "./route-chunks.mjs"

const require = createRequire(import.meta.url)
const { SourceMapConsumer } = require("source-map-js")
const sorted = values => [...new Set(values)].sort()

export function sourceCategory(source) {
  if (!source) return "unattributed"
  if (source.startsWith("generated/")) return "generated module (no original mapping)"
  if (source.includes("node_modules/@sentry/") || /^(instrumentation-client|sentry\.)/.test(source)) return "observability"
  if (/node_modules\/(?:next|react|react-dom|scheduler|@swc)\//.test(source)) return "Next/React framework"
  if (source.includes("node_modules/zod/")) return "validation"
  if (source.includes("node_modules/@supabase/")) return "authentication transport"
  if (source.includes("node_modules/framer-motion/")) return "animation"
  if (source.includes("node_modules/lucide-react/")) return "icons"
  if (source.startsWith("[turbopack]/")) return "bundler runtime"
  if (source.startsWith("src/") || source.startsWith("finnor-os/")) return "product"
  return "other mapped code"
}

function aggregate(rows, key) {
  const groups = new Map()
  for (const row of rows) {
    const name = key(row)
    const group = groups.get(name) ?? { name, sampledMs: 0, samples: 0 }
    group.sampledMs += row.sampledMs
    group.samples++
    groups.set(name, group)
  }
  return [...groups.values()].sort((a, b) => b.sampledMs - a.sampledMs)
}

async function mapper(build, graph) {
  const cache = new Map()
  async function load(path) {
    if (cache.has(path)) return cache.get(path)
    const chunk = graph.chunks[path]
    if (!chunk) return null
    const code = await readFile(join(build, path), "utf8")
    const lines = [0]
    for (let index = 0; index < code.length; index++) if (code[index] === "\n") lines.push(index + 1)
    const consumer = chunk.sourceMap ? new SourceMapConsumer(JSON.parse(await readFile(join(build, chunk.sourceMap.path), "utf8"))) : null
    const data = { code, lines, consumer, registrations: chunk.registrations }
    cache.set(path, data)
    return data
  }
  return {
    load,
    async frame(frame) {
      const path = chunkPath(frame.url)
      if (!path) return null
      const data = await load(path)
      if (!data) return null
      const offset = (data.lines[frame.lineNumber] ?? 0) + frame.columnNumber
      const factory = data.registrations.find(item => item.startOffset <= offset && offset < item.endOffset)
      const original = frame.lineNumber >= 0 && frame.columnNumber >= 0
        ? data.consumer?.originalPositionFor({ line: frame.lineNumber + 1, column: frame.columnNumber }) : null
      const source = original?.source ? modulePath(original.source) : null
      if (source && (!factory || factory.mappedModules?.includes(source))) return { chunk: path, source, category: sourceCategory(source), name: original.name || frame.functionName || "anonymous" }
      if (factory?.mappedModules?.length === 1) {
        const only = factory.mappedModules[0]
        return { chunk: path, source: only, category: sourceCategory(only), name: frame.functionName || "module factory", mapping: "sole source in exact enclosing factory" }
      }
      if (factory && !factory.mappedModules?.length) return { chunk: path, source: `generated/module-${factory.ids.join("-")}`, category: "generated module (no original mapping)", name: frame.functionName || "module factory" }
      return { chunk: path, source: null, category: factory ? "mixed factory (unmapped position)" : "unmapped chunk position", name: frame.functionName || "anonymous" }
    },
    dispose() { for (const data of cache.values()) data.consumer?.destroy?.() },
  }
}

export async function attributeProfile(profile, mapFrame) {
  const nodes = new Map(profile.nodes.map(node => [node.id, node]))
  const parents = new Map()
  for (const node of nodes.values()) for (const child of node.children ?? []) parents.set(child, node.id)
  const frames = new Map()
  for (const node of nodes.values()) frames.set(node.id, await mapFrame(node.callFrame))
  const rows = []
  assert(profile.samples?.length === profile.timeDeltas?.length, "Sample/time delta count differs")
  for (let index = 0; index < profile.samples.length; index++) {
    const id = profile.samples[index], leaf = nodes.get(id)
    assert(leaf, "Profile sample references an unknown node")
    const sampledMs = profile.timeDeltas[index] / 1000
    if (["(idle)", "(garbage collector)", "(program)"].includes(leaf.callFrame.functionName)) {
      rows.push({ category: leaf.callFrame.functionName, source: leaf.callFrame.functionName, name: leaf.callFrame.functionName, sampledMs })
      continue
    }
    let owner = id, mapped = frames.get(owner)
    while ((!mapped || !mapped.source) && parents.has(owner)) {
      owner = parents.get(owner)
      mapped = frames.get(owner)
    }
    rows.push({ category: mapped?.category ?? "native or injected automation (unattributed)", source: mapped?.source ?? "unattributed",
      name: mapped ? `${mapped.name}${owner !== id ? " [native/injected descendant]" : ""}` : leaf.callFrame.functionName || "anonymous", sampledMs })
  }
  const total = rows.reduce((sum, row) => sum + row.sampledMs, 0)
  const active = rows.filter(row => row.category !== "(idle)")
  return { durationMs: (profile.endTime - profile.startTime) / 1000, sampledMs: total,
    nonIdleSampledMs: active.reduce((sum, row) => sum + row.sampledMs, 0), categories: aggregate(rows, row => row.category),
    sources: aggregate(active, row => row.source).slice(0, 25), functions: aggregate(active, row => `${row.source} :: ${row.name}`).slice(0, 25) }
}

export async function analyzeDiagnostics({ build, graph, measurements, directory }) {
  assert(graph.build.id === (await readFile(join(build, "BUILD_ID"), "utf8")).trim(), "Compiled graph does not identify the current build")
  assert(graph.build.id === measurements.source.buildId, "Measurements are from a different build")
  const map = await mapper(build, graph)
  try {
    const decodedFactoryBytes = {}
    for (const [name, route] of Object.entries(graph.routes)) {
      const groups = new Map()
      let attributed = 0
      for (const path of route.chunks) {
        const data = await map.load(path)
        for (const registration of data.registrations) {
          const bytes = Buffer.byteLength(data.code.slice(registration.startOffset, registration.endOffset))
          const categories = sorted((registration.mappedModules ?? []).map(sourceCategory))
          const category = categories.length === 1 ? categories[0] : categories.length ? `mixed: ${categories.join(" + ")}`
            : registration.generatedAsyncLoader ? "generated async loaders" : "generated module (no original mapping)"
          groups.set(category, (groups.get(category) ?? 0) + bytes)
          attributed += bytes
        }
      }
      decodedFactoryBytes[name] = { totalChunkBytes: route.decodedBytes, categories: [...groups].map(([category, bytes]) => ({ category, bytes })).sort((a, b) => b.bytes - a.bytes),
        runtimeAndRegistrationBytes: route.decodedBytes - attributed }
    }
    const profiles = []
    for (const journey of measurements.diagnostics ?? []) {
      if (!journey.cpuProfile) continue
      assert(!journey.cpuProfile.includes("/") && !journey.cpuProfile.includes("\\"), "CPU profile must be a local artifact filename")
      const profile = await readJsonFile(join(directory, journey.cpuProfile))
      profiles.push({ entry: journey.entry, cache: journey.cache, trial: journey.trial, status: journey.status, profile: journey.cpuProfile,
        ...await attributeProfile(profile, frame => map.frame(frame)) })
    }
    return { schema: "centropy.production-route-cpu-attribution/v1", buildId: graph.build.id, decodedFactoryBytes, profiles,
      limitations: [
        "These are separate instrumented diagnostic trials; sampled times are not the scored CPU denominator or speedup.",
        "Profile covers the entire two-action journey. Idle, garbage collection, unclassified native/program time and injected automation remain visible.",
        "Sampled frames use emitted source maps. Missing mappings are reported as generated, mixed or unattributed; no module is assigned by chunk filename alone.",
        "Factory bytes partition actual generated function ranges. A concatenated factory spanning libraries remains mixed; runtime and registration bytes are separate.",
      ] }
  } finally { map.dispose() }
}

async function main() {
  const options = Object.fromEntries(process.argv.slice(2).map(arg => {
    const match = /^--([^=]+)=(.+)$/.exec(arg)
    assert(match, `Expected --name=value: ${arg}`)
    return [match[1], match[2]]
  }))
  for (const name of Object.keys(options)) assert(["build", "graph", "measurements", "out"].includes(name), `Unknown option: ${name}`)
  assert(options.graph && options.measurements && options.out, "--graph, --measurements and --out are required")
  const result = await analyzeDiagnostics({ build: resolve(options.build ?? ".next"), graph: await readJsonFile(options.graph),
    measurements: await readJsonFile(options.measurements), directory: dirname(resolve(options.measurements)) })
  await mkdir(dirname(resolve(options.out)), { recursive: true })
  await writeFile(options.out, JSON.stringify(result, null, 2) + "\n")
  console.log(JSON.stringify({ buildId: result.buildId, profiles: result.profiles.length, deskFactoryBytes: result.decodedFactoryBytes.desk }, null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch(error => { console.error(error.stack ?? error); process.exitCode = 1 })
