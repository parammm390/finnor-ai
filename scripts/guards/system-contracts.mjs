import { createHash } from "node:crypto"
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { workflowJob } from "../release/ci-process-policy.mjs"

const registryPath = "infra/deployment/system-contracts.json"
const mapPath = "docs/release/system-contract-map.md"
const production = ".github/workflows/production-release.yml"
const source = ".github/workflows/source-checks.yml"
const deployment = "infra/deployment/production.contract.json"
const standalone = "scripts/release/build-standalone-frontend.sh"
const consoleDescriptor = "finnor-os/infra/deployment/vercel.json"
const m1Store = "finnor-os/packages/private-equity/src/decision-slice/store.ts"
const statuses = ["canonical", "gated", "recovery-only", "historical"]
const idPattern = /^[a-z][a-z0-9-]*$/
const historical = path => /^(?:docs\/release\/(?:evidence|completed-release-\d{4}-\d{2}-\d{2})(?:\/|$)|docs\/release\/private-equity-phase4\.md$|finnor-os\/docs\/(?:phase-status|history\/(?:execution-blueprint|certification|roadmap))\.md$)/.test(path)

function filesUnder(directory, list) {
  return list(directory).flatMap(entry => {
    const path = directory + "/" + entry.name
    if (entry.isFile()) return [path]
    if (!entry.isDirectory() || ["node_modules", "dist", "coverage"].includes(entry.name) || entry.name.startsWith(".")) return []
    return filesUnder(path, list)
  })
}

function workflowJobs(text) {
  const section = text.match(/^jobs:[ \t]*(?:#[^\r\n]*)?\r?\n([\s\S]*?)(?=^[\w-]+:|(?![\s\S]))/m)?.[1] ?? ""
  return [...section.matchAll(/^  ([\w-]+):[ \t]*(?:#[^\r\n]*)?\r?$/gm)].map(([, name]) => name)
}

function inspectRoutes({ list, read, json, has, entries, components, check }) {
  const workflows = list(".github/workflows").map(entry => ".github/workflows/" + entry.name).filter(path => /\.ya?ml$/.test(path))
  const packageNames = new Map()
  for (const directory of ["apps", "finnor-os/apps", "finnor-os/packages"]) {
    for (const entry of list(directory).filter(item => item.isDirectory())) {
      const path = directory + "/" + entry.name
      const manifest = json(path + "/package.json")
      if (manifest?.name) packageNames.set(manifest.name, path)
      if (directory.endsWith("apps") && (manifest || has(path + "/vercel.json"))) {
        const surface = manifest ? path : path + "/vercel.json"
        check(entries.has(surface), "Unowned runtime surface: " + surface)
      }
    }
  }

  const configs = ["", "finnor-os/", "infra/aws/finnor-virginia-origin/"].flatMap(directory =>
    list(directory).filter(entry => entry.isFile() && /^(?:Dockerfile(?:\.(?!.*ignore$)[\w.-]+)?|(?:docker-)?compose\.ya?ml)$/.test(entry.name))
      .map(entry => directory + entry.name))
  const buildScripts = ["scripts/release", "finnor-os/scripts/release"].flatMap(directory =>
    list(directory).filter(entry => entry.isFile() && /^(?:build|deploy|stage|activate|publish)-.*\.(?:mjs|mts|ts|sh)$/.test(entry.name))
      .map(entry => directory + "/" + entry.name))
  for (const path of [...workflows, ...configs]) check(entries.has(path), "Unowned workflow or runtime config: " + path)
  for (const path of [production, source]) {
    for (const job of workflowJobs(read(path))) check(entries.has(path + "#" + job), "Unowned workflow job: " + path + "#" + job)
  }
  for (const path of [...workflows, ...configs, ...buildScripts, "package.json", "finnor-os/package.json"]) {
    const text = read(path).replace(/^\s*#.*$/gm, "")
    for (const [, scope, app] of text.matchAll(/(?:^|[^\w/.-])(?:(finnor-os)\/)?apps\/([\w-]+)(?![\w.-])/gm)) {
      const alternate = (scope ? "finnor-os/" : "") + "apps/" + app
      const target = entries.has(alternate + "/vercel.json") && !scope && has(alternate + "/vercel.json") && !has(alternate + "/package.json")
        ? alternate + "/vercel.json" : "finnor-os/apps/" + app
      check(entries.has(target), path + ": unowned runtime reference " + target)
    }
    for (const [, name] of text.matchAll(/(?:--workspace(?:[=\s]+)|\s-w\s+)["']?(@finnor\/[\w-]+)/g)) {
      const target = packageNames.get(name)
      check(target && (!target.includes("/apps/") || entries.has(target)), path + ": unowned workspace " + name)
    }
    for (const [, workflow] of text.matchAll(/uses:\s*\.\/(\.github\/workflows\/[\w.-]+\.ya?ml)/g)) {
      check(entries.has(workflow) && has(workflow), path + ": unowned or missing reusable workflow " + workflow)
    }
    for (const [, dockerfile] of text.matchAll(/(?:\bfile:\s*|--file(?:[=\s]+))["']?(?:\.\/)?([\w./-]*Dockerfile(?:\.[\w.-]+)?)/g)) {
      check(entries.has(dockerfile) && has(dockerfile), path + ": unowned or missing image target " + dockerfile)
    }
    if (workflows.includes(path)) {
      for (const [script] of text.matchAll(/\b(?:finnor-os\/)?scripts\/release\/(?:build|deploy|stage|activate|publish)-[\w.-]+\.(?:mjs|mts|ts|sh)\b/g)) {
        check(entries.has(script) && has(script), path + ": unowned or missing release script " + script)
      }
      for (const name of workflowJobs(text)) {
        const job = workflowJob(text, name)
        for (const [, component] of job.matchAll(/\bnode\s+(?:\.\/)?scripts\/release\/deploy-production\.mjs\s+["']?([\w-]+)/g)) {
          check(components.has(component), path + "#" + name + ": unowned production deploy target " + component)
          check(false, path + "#" + name + ": retired Vercel deployment in production workflow")
        }
      }
    }
  }
}

function withoutSourceComments(text) {
  return text.replace(/"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|(\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)/g,
    (token, comment) => comment ? token.replace(/[^\r\n]/g, " ") : token)
}

function inspectWriters({ list, read, contracts, check }) {
  const writes = new Map([
    ["ic-basis", /\b(?:insert\s+into|update|delete\s+from|merge\s+into)\s+(?:(?:finnor_os|"finnor_os")\s*\.\s*)?(?:"pe_ic_cases"|pe_ic_cases(?![\w$]))|\.(?:insert|update|delete)\(\s*peIcCases\s*\)/i],
    ["underwriting-runs", /\b(?:insert\s+into|update|delete\s+from|merge\s+into)\s+(?:(?:finnor_os|"finnor_os")\s*\.\s*)?(?:"underwriting_runs"|underwriting_runs(?![\w$]))|\.(?:insert|update|delete)\(\s*underwritingRuns\s*\)/i],
    ["decision-slice-publication", /\b(?:writePrivate|writeRecord)\(\s*[^,]+,\s*["'](?:publications|heads)["']/],
    ["decision-slice-context", /\b(?:writePrivate|writeRecord)\(\s*[^,]+,\s*["'](?:contexts|context-heads|working)["']/],
  ])
  const seen = new Set()
  for (const path of ["finnor-os/apps", "finnor-os/packages"].flatMap(directory => filesUnder(directory, list))) {
    if (!/\.[cm]?[jt]sx?$/.test(path) || /(?:\.test\.|\.spec\.|\/migrations-bundle\.ts$)/.test(path)) continue
    const text = withoutSourceComments(read(path))
    for (const [id, pattern] of writes) {
      if (!pattern.test(text)) continue
      const owner = contracts.get(id)?.owners[0]
      check(path === owner, id + ": write outside registered owner " + path)
      if (path === owner) seen.add(id)
    }
    if (path !== m1Store) check(!/\bFINNOR_M1_STORE\b/.test(text) || !/\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|rename(?:Sync)?)\s*\(/.test(text), "Decision-slice store has a direct writer outside " + m1Store + ": " + path)
  }
  for (const id of writes.keys()) check(seen.has(id), id + ": registered writer has no recognized write")
}

export function verifySystemContracts(root, registry) {
  const errors = new Set()
  const check = (condition, message) => { if (!condition) errors.add(message) }
  const absolute = path => join(root, path)
  const safe = path => typeof path === "string" && !!path && !/[\\:\x00]/.test(path)
    && !path.startsWith("/") && !path.split("/").some(part => part === ".." || !part)
  const has = path => safe(path) && existsSync(absolute(path))
  const read = path => has(path) && statSync(absolute(path)).isFile() ? readFileSync(absolute(path), "utf8") : ""
  const list = path => existsSync(absolute(path)) ? readdirSync(absolute(path), { withFileTypes: true }) : []
  const json = path => {
    const text = read(path)
    if (!text) return null
    try { return JSON.parse(text) } catch { check(false, "Invalid JSON: " + path); return null }
  }
  const entryExists = value => {
    if (typeof value !== "string") return false
    const [path, name, ...extra] = value.split("#")
    return has(path) && !extra.length && (name === undefined || (/^\.github\/workflows\/.+\.ya?ml$/.test(path) && idPattern.test(name) && workflowJobs(read(path)).includes(name)))
  }
  const checkExists = reference => {
    if (!reference || typeof reference !== "object") return false
    if (typeof reference.script === "string") {
      const manifest = reference.package ?? "package.json"
      return typeof manifest === "string" && manifest.split("/").at(-1) === "package.json" && !!json(manifest)?.scripts?.[reference.script]
    }
    if (reference.job) return typeof reference.job === "string" && reference.job.includes("#") && entryExists(reference.job)
    return !!read(reference.path)
  }
  if (registry?.schemaVersion !== 1 || !Array.isArray(registry.contracts) || !Array.isArray(registry.exceptions)) return ["Invalid system contract registry schema"]

  const contracts = new Map(), entries = new Map(), components = new Map()
  for (const contract of registry.contracts) {
    if (!contract || typeof contract.id !== "string" || !idPattern.test(contract.id)) { errors.add("Invalid contract id"); continue }
    const { id, owners, status, entrypoints } = contract
    check(!contracts.has(id), "Duplicate contract: " + id)
    contracts.set(id, contract)
    check(statuses.includes(status), id + ": invalid status")
    check(Array.isArray(owners) && owners.length === 1, id + ": expected exactly one owner/writer")
    check(Array.isArray(owners) && owners.every(entryExists), id + ": missing owner/writer entry point")
    check(checkExists(contract.check), id + ": named acceptance check does not exist")
    check(typeof contract.summary === "string" && contract.summary.trim(), id + ": missing summary")
    if (!Array.isArray(entrypoints) || !entrypoints.length) { errors.add(id + ": missing entry points"); continue }
    for (const entry of entrypoints) {
      check(entryExists(entry), id + ": missing entry point " + entry)
      if (!entryExists(entry)) continue
      if (historical(entry)) check(status === "historical", id + ": historical proof must be marked historical: " + entry)
      if (status === "historical") check(!entry.endsWith(".md") || !!contract.seals?.[entry], id + ": historical receipt is not sealed: " + entry)
      if (entry.startsWith(".github/workflows/") || /^(?:finnor-os\/)?apps\/[\w-]+(?:\/vercel\.json)?$/.test(entry)) {
        check(!entries.has(entry), "Multiple owners for route " + entry)
      }
      entries.set(entry, id)
    }
    for (const [path, digest] of Object.entries(contract.seals ?? {})) {
      check(status === "historical" && entrypoints.includes(path) && historical(path), id + ": seal must belong to historical proof: " + path)
      check(/^[0-9a-f]{64}$/.test(digest) && !!read(path) && createHash("sha256").update(readFileSync(absolute(path))).digest("hex") === digest,
        id + ": historical seal mismatch: " + path)
    }
    for (const component of contract.releaseComponents ?? []) {
      check(!components.has(component), "Multiple owners for production deploy target " + component)
      components.set(component, id)
    }
    if (contract.current !== undefined) {
      check(status === "canonical" && has(contract.current) && !historical(contract.current), id + ": invalid current pointer")
      check(entrypoints.includes(contract.current) || contract.current === "." && entrypoints.includes("package.json"), id + ": current pointer is outside its contract")
    }
  }

  const historicalRoots = ["docs/release/evidence",
    ...list("docs/release").filter(item => item.isDirectory()).map(item => "docs/release/" + item.name).filter(historical),
    ...list("docs/release").filter(item => item.isFile()).map(item => "docs/release/" + item.name).filter(historical),
    ...list("finnor-os/docs/history").map(item => "finnor-os/docs/history/" + item.name).filter(historical),
    ...list("finnor-os/docs").filter(item => item.isFile()).map(item => "finnor-os/docs/" + item.name).filter(historical)]
  for (const path of historicalRoots) check(contracts.get(entries.get(path))?.status === "historical", "Historical proof missing from historical index: " + path)

  const current = id => contracts.get(id)?.current
  const declarations = new Set()
  for (const path of ["README.md", "AGENTS.md"]) {
    for (const [, id, pointer] of read(path).matchAll(/^Current contract `([\w-]+)`: `([^`]+)`\.$/gm)) {
      check(current(id) !== undefined && current(id) === pointer, path + ": conflicting current pointer for " + id + ": " + pointer + " (expected " + current(id) + ")")
      declarations.add(path + "#" + id)
    }
  }
  for (const [path, ids] of [["README.md", ["frontend", "production-selection", "production-inputs", "source-checks"]], ["AGENTS.md", ["documentation", "product-guidance"]]]) {
    for (const id of ids) check(declarations.has(path + "#" + id), path + ": missing current pointer for " + id)
  }

  const exceptionUses = new Set()
  function compare(path, claim, actual, expected) {
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
    if (same(actual, expected)) return
    const exception = registry.exceptions.find(value => value?.source === path && value.claim === claim && same(value.actual, actual) && same(value.expected, expected))
    if (exception && typeof exception.reason === "string" && exception.reason.trim()) exceptionUses.add(exception)
    else errors.add(path + ": conflicting " + claim + ": " + JSON.stringify(actual) + " (expected " + JSON.stringify(expected) + ")")
  }
  const releaseWorkflow = read(production)
  const artifact = workflowJob(releaseWorkflow, "frontend-artifact")
  const build = read(standalone)
  const [jobSettings, steps = ""] = artifact.split(/^    (?:steps|"steps"|'steps')[ \t]*:[ \t]*(?:#[^\r\n]*)?\r?$/m, 2)
  const packaging = steps.split(/^(?= {6}- )/m).find(step => step.split("\n")
    .some(line => line.trimStart().replace(/^(?:- )?run: */, "").startsWith("bash " + standalone + " ")))
  const npmBuild = build.split("\n").find(line => line.includes("FINNOR_FRONTEND_STANDALONE=1") && /\bnpm\b/.test(line) && /\brun build\b/.test(line))
  const prefix = text => text?.match(/--(?:prefix|workspace)(?:[=\s]+)["']?([^\s"']+)/)?.[1]
  const directory = packaging?.match(/^ {8}working-directory:[ \t]*["']?([^\s"'#]+)/m)?.[1]
    ?? jobSettings.match(/^ {8}working-directory:[ \t]*["']?([^\s"'#]+)/m)?.[1]
    ?? releaseWorkflow.split(/^jobs:/m, 1)[0].match(/^ {4}working-directory:[ \t]*["']?([^\s"'#]+)/m)?.[1]
  const cd = build.match(/^\s*cd\s+["']?([^\s"']+)/m)?.[1]
  compare(standalone, "standalone frontend build directory", packaging && npmBuild ? (prefix(npmBuild) ?? cd ?? directory ?? ".") : null, current("frontend"))
  const topology = json(deployment)?.topology
  compare(deployment, "topology.frontend.releaseWorkingDirectory", topology?.frontend?.releaseWorkingDirectory, current("frontend"))
  compare(deployment, "topology.providers", [topology?.frontend?.provider, topology?.api?.provider, topology?.worker?.provider], ["ec2", "ec2", "ec2"])
  const alternateInstruction = json(consoleDescriptor)?.comment
  compare(consoleDescriptor, "comment", alternateInstruction?.includes("apps/console") ? alternateInstruction : null, null)
  const exceptionIds = new Set()
  for (const exception of registry.exceptions) {
    check(idPattern.test(exception?.id ?? "") && !exceptionIds.has(exception.id), "Missing or duplicate exception id: " + exception?.id)
    exceptionIds.add(exception?.id)
    check(exceptionUses.has(exception), "Stale or invalid system contract exception: " + exception?.id)
  }

  if (errors.size === 0) {
    inspectRoutes({ list, read, json, has, entries, components, check })
    inspectWriters({ list, read, contracts, check })
  }
  return [...errors]
}

function link(entry, label = entry) {
  const [path, job] = entry.split("#")
  const target = (path === "." ? "/" : "/" + path).split("/").map(encodeURIComponent).join("/")
  return "[`" + label + "`](" + target + ")" + (job ? " (job `" + job + "`)" : "")
}

export function renderSystemMap(registry) {
  const rows = ["# System contract map", "", "Generated from " + link(registryPath) + " with `npm run system:contracts:generate`. Do not edit this file by hand.",
    "", "Owners are code or release entry points, not inferred team assignments. This map describes checked-in configuration, not deployed state. Before retiring a route, verify consumers, rollback obligations and signed readback.",
    "", "The guard checks literal workspace/app/image/workflow selectors, the current-pointer declarations below their living authorities, and direct SQL/producer writes for the pilot. It does not resolve dynamic shell, SQL or cloud-side configuration.",
    "", "Declare a living pointer in README or AGENTS as ``Current contract `id`: `entrypoint`.``. Revision-bound evidence belongs in the historical index.", ""]
  for (const status of statuses) {
    rows.push("## " + status, "")
    for (const { id, owners, check, entrypoints, summary, current, seals, releaseComponents } of registry.contracts.filter(contract => contract.status === status)) {
      const acceptance = check.script ? "`npm run " + check.script + "` (" + link(check.package ?? "package.json") + ")" : link(check.job ?? check.path)
      rows.push("### " + id, "", summary, "", "- Owner: " + link(owners[0]), "- Acceptance: " + acceptance)
      if (current !== undefined) rows.push("- Current pointer: " + link(current))
      if (releaseComponents) rows.push("- Deploy targets: " + releaseComponents.map(value => "`" + value + "`").join(", "))
      rows.push("- Entry points: " + entrypoints.map(path => link(path)).join(", "))
      if (seals) rows.push("- Receipt digests: SHA-256 pins in the registry.")
      rows.push("")
    }
  }
  rows.push("## Explicit exceptions", "")
  for (const { id, source: path, claim, actual, expected, reason } of registry.exceptions) {
    rows.push("- **" + id + "** — " + link(path) + " `" + claim + "`: `" + JSON.stringify(actual) + "` differs from `" + JSON.stringify(expected) + "`. " + reason)
  }
  return rows.join("\n") + "\n"
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = fileURLToPath(new URL("../..", import.meta.url))
  const registry = JSON.parse(readFileSync(join(root, registryPath), "utf8"))
  const errors = verifySystemContracts(root, registry)
  if (errors.length) {
    console.error(errors.join("\n"))
    process.exitCode = 1
  } else if (process.argv[2] === "--write") {
    writeFileSync(join(root, mapPath), renderSystemMap(registry))
    console.log("Generated " + mapPath)
  } else if (!existsSync(join(root, mapPath)) || readFileSync(join(root, mapPath), "utf8") !== renderSystemMap(registry)) {
    console.error(mapPath + " is out of date; run npm run system:contracts:generate")
    process.exitCode = 1
  } else {
    console.log("System contracts and generated map verified (" + registry.contracts.length + " contracts; " + registry.exceptions.length + " explicit exceptions).")
  }
}
