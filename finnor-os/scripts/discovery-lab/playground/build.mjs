import { createHash } from "node:crypto"
import { mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { resolve, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"

const directory = dirname(fileURLToPath(import.meta.url))
const output = resolve(process.argv[2] || "Centropy-Discovery.html")
const [terms, final] = process.argv.slice(3)
const samples = terms || final ? await sampleTrials(terms, final) : []
const { outputFiles } = await build({
  absWorkingDir: directory, entryPoints: ["lab.js"], write: false, bundle: true, minify: true,
  define: { __LAB_CASES__: JSON.stringify(samples) },
  platform: "browser", format: "iife", target: "es2020", legalComments: "inline",
})
const script = outputFiles[0].text.replaceAll(/<\/script/gi, "<\\/script")
const read = name => readFile(resolve(directory, name), "utf8")
const css = await read("lab.css")
const hash = content => createHash("sha256").update(content).digest("base64")
const html = (await read("lab.html"))
  .replace("CSS_HASH", hash(css)).replace("JS_HASH", hash(script))
  .replace("/*CSS*/", () => css).replace("/*JS*/", () => script)
await mkdir(dirname(output), { recursive: true })
await writeFile(output, html)
console.log(output)

// Preserve the engine's lexical tie order. Use the same alias wherever a site
// or SKU reappears, and never embed free text, solver results or raw reports.
function relabel(facts) {
  const fields = [
    ["Lot", [[facts.lots, "id"]]], ["Route", [[facts.lanes, "id"]]], ["Order", [[facts.requests, "id"]]],
    ["Item", [[facts.lots, "sku"], [facts.requests, "sku"]]],
    ["Site", [[facts.lots, "site"], [facts.lanes, "from"], [facts.lanes, "to"], [facts.requests, "destination"]]],
  ]
  for (const [label, groups] of fields) {
    const ids = [...new Set(groups.flatMap(([rows, key]) => rows.map(row => row[key])))].sort()
    for (const [rows, key] of groups) for (const row of rows)
      row[key] = label + String(ids.indexOf(row[key]) + 1).padStart(2, "0")
  }
  facts.source = "Synthetic lab case"
  return facts
}

async function sampleTrials(terms, final) {
  if (!terms || !final) throw new Error("Provide both the terms and final trial files, or neither.")
  const { require } = await import("tsx/cjs/api")
  const { FulfillmentFacts } = require("../../../packages/shared-types/src/fulfillment-discovery.ts", import.meta.url)
  const { reviewFulfillment } = require("../../../packages/orchestration/src/fulfillment-discovery.ts", import.meta.url)
  const { investigate } = require("../frontier.ts", import.meta.url)
  const integer = (n, max) => Number.isSafeInteger(n) && n >= 0 && n <= max
  async function readTrials(file, key) {
    if ((await stat(file)).size > 10_000_000) throw new Error("Trial file exceeds 10 MB")
    const { summary, rows } = JSON.parse(await readFile(file, "utf8"))
    const seed = summary?.seed
    if (!integer(seed, 0xffffffff) || !Array.isArray(rows) || rows.length > 2000) throw new Error("Invalid trial file")
    return rows.map(row => {
      const { id, cashCents } = row
      const target = row[key]
      if (typeof id !== "string" || !/^[A-Za-z0-9_-]{16}$/.test(id) ||
          !integer(cashCents, 99_999_999_900) || !integer(target, 2_400_000_000))
        throw new Error("Invalid trial metadata")
      const facts = relabel(FulfillmentFacts.parse(row.facts))
      return { facts, cashCents, target, id, seed }
    })
  }
  // Select compact teaching examples by rerunning the engine without any
  // answer keys or pre-labelled opportunities in the inputs.
  const size = ({ facts }) => facts.lots.length + facts.requests.length + facts.lanes.length
  const selected = new Map()
  for (const trial of (await readTrials(terms, "before")).sort((a, b) => size(a) - size(b))) {
    const review = reviewFulfillment(trial.facts, trial.cashCents)
    if (!review.exhaustive || review.contributionCents !== trial.target) continue
    const { best, possible, tested, unfinished } = investigate(trial.facts, trial.cashCents)
    if (!possible || tested !== possible || unfinished) continue
    const kind = best?.onlyTogether ? "pair" : best?.changes.length === 1 ? "single"
      : !best && !trial.target ? "none" : null
    if (kind && !selected.has(kind)) selected.set(kind, trial)
    if (selected.size === 3) break
  }
  let hardest = null, mostSteps = -1
  for (const trial of await readTrials(final, "target")) {
    const review = reviewFulfillment(trial.facts, trial.cashCents)
    if (!review.exhaustive && review.contributionCents <= trial.target) {
      hardest = trial
      break
    }
    // When all trials finish, replay the hardest certified positive instead.
    if (review.exhaustive && trial.target > 0 && review.contributionCents === trial.target && review.searchSteps > mostSteps) {
      hardest = trial
      mostSteps = review.searchSteps
    }
  }
  if (hardest) selected.set("challenge", hardest)
  return [...selected.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}
