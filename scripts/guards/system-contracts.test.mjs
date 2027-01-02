import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { verifySystemContracts } from "./system-contracts.mjs"

const repo = fileURLToPath(new URL("../..", import.meta.url))
const registryPath = "infra/deployment/system-contracts.json"
const mapPath = "docs/release/system-contract-map.md"
const checker = "scripts/guards/system-contracts.mjs"
const source = ".github/workflows/source-checks.yml"
const production = "infra/deployment/production.contract.json"
const ref = JSON.parse(readFileSync(join(repo, registryPath), "utf8"))

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "finnor-system-contracts-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const paths = new Set([registryPath, checker, "scripts/release/ci-process-policy.mjs", "package.json", "finnor-os/package.json"])
  for (const { owners, entrypoints, check } of ref.contracts) {
    for (const entry of [...owners, ...entrypoints, check.package ?? check.path ?? check.job ?? "package.json"]) {
      paths.add(entry.split("#")[0])
      if (/^finnor-os\/apps\/[\w-]+$/.test(entry)) paths.add(entry + "/package.json")
    }
  }
  for (const path of paths) {
    const target = join(root, path)
    if (statSync(join(repo, path)).isDirectory()) mkdirSync(target, { recursive: true })
    else {
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(join(repo, path), target)
    }
  }
  return {
    root,
    registry: structuredClone(ref),
    replace(path, from, to) {
      const target = join(root, path)
      const text = readFileSync(target, "utf8")
      assert.ok(text.includes(from), "Fixture does not contain " + from)
      writeFileSync(target, text.replace(from, to))
    },
  }
}

test("the repository satisfies the registered ownership and exceptions", () => {
  assert.deepEqual(verifySystemContracts(repo, ref), [])
})

test("contracts require exactly one existing owner, not zero or a second writer", () => {
  for (const owners of [[], ["README.md", "AGENTS.md"]]) {
    const registry = structuredClone(ref)
    registry.contracts.find(value => value.id === "frontend").owners = owners
    assert.ok(verifySystemContracts(repo, registry).includes("frontend: expected exactly one owner/writer"))
  }
})

test("entry point and acceptance references must resolve to real files, jobs and scripts", () => {
  const registry = structuredClone(ref)
  registry.contracts.find(value => value.id === "frontend").entrypoints.push("missing.ts", source + "#not-a-job")
  registry.contracts.find(value => value.id === "source-checks").check = { job: source + "#not-a-job" }
  registry.contracts.find(value => value.id === "api").check = { script: "not-a-script" }
  registry.contracts.find(value => value.id === "ic-basis").check = { path: "missing.test.ts" }
  const errors = verifySystemContracts(repo, registry)
  for (const message of [
    "frontend: missing entry point missing.ts",
    "frontend: missing entry point " + source + "#not-a-job",
    ...["source-checks", "api", "ic-basis"].map(id => id + ": named acceptance check does not exist"),
  ]) assert.ok(errors.includes(message), errors.join("\n"))
})

test("unowned apps, workflow jobs, image references and deploy targets are rejected", t => {
  const { root, replace } = fixture(t)
  appendFileSync(join(root, source), "  orphan:\n    steps:\n      - run: npm --workspace=@finnor/other run dev\n      - run: docker build --file finnor-os/Dockerfile.other .\n")
  replace(".github/workflows/production-release.yml", "node scripts/release/ec2-worker-credential.mjs", "node scripts/release/deploy-production.mjs other")
  const app = join(root, "finnor-os/apps/other")
  mkdirSync(app)
  writeFileSync(join(app, "package.json"), '{"name":"@finnor/other"}')
  const errors = verifySystemContracts(root, ref)
  for (const message of [
    "Unowned runtime surface: finnor-os/apps/other",
    "Unowned workflow job: " + source + "#orphan",
    source + ": unowned workspace @finnor/other",
    source + ": unowned or missing image target finnor-os/Dockerfile.other",
    ".github/workflows/production-release.yml#ec2-deploy: unowned production deploy target other",
  ]) assert.ok(errors.includes(message), errors.join("\n"))
})

test("inline job comments do not hide owned or unowned jobs", t => {
  const { root, replace } = fixture(t)
  const release = ".github/workflows/production-release.yml"
  replace(release, "  frontend-artifact:", "  frontend-artifact: # web artifact")
  assert.deepEqual(verifySystemContracts(root, ref), [])
  appendFileSync(join(root, source), "  orphan: # unowned check\n    steps:\n      - run: echo hello\n")
  assert.ok(verifySystemContracts(root, ref).includes("Unowned workflow job: " + source + "#orphan"))
})

test("standalone build cannot silently point to the alternate console", t => {
  const { root, replace } = fixture(t)
  replace("scripts/release/build-standalone-frontend.sh", "npm run build", "npm --prefix finnor-os/apps/console run build")
  assert.ok(verifySystemContracts(root, ref).some(message => message.includes('conflicting standalone frontend build directory: "finnor-os/apps/console"')))
})

test("only the packaging step's working directory affects the standalone build", t => {
  const { root, replace } = fixture(t)
  const release = ".github/workflows/production-release.yml"
  const neighbor = "      - name: Install locked frontend and workspace dependencies\n"
  const packaging = "      - name: Package the standalone server and its static assets\n"
  replace(release, neighbor, neighbor + "        working-directory: finnor-os\n")
  assert.deepEqual(verifySystemContracts(root, ref), [])
  replace(release, packaging, packaging + "        working-directory: apps/console\n")
  assert.ok(verifySystemContracts(root, ref).some(message => message.includes('conflicting standalone frontend build directory: "apps/console"')))
})

test("the packaging steps key can be quoted", t => {
  const { root, replace } = fixture(t)
  const release = ".github/workflows/production-release.yml"
  const steps = "      NEXT_PUBLIC_SUPABASE_ANON_KEY: ${{ vars.FINNOR_PRODUCTION_SUPABASE_PUBLISHABLE_KEY }}\n    "
  let key = "steps:"
  for (const quoted of ['"steps":', "'steps':"]) {
    replace(release, steps + key, steps + quoted)
    assert.deepEqual(verifySystemContracts(root, ref), [])
    key = quoted
  }
})

test("current pointers conflict across authorities and native deployment inputs", t => {
  const { root, replace } = fixture(t)
  appendFileSync(join(root, "AGENTS.md"), "\nCurrent contract `frontend`: `finnor-os/apps/console`.\n")
  replace(production, '"releaseWorkingDirectory": "."', '"releaseWorkingDirectory": "finnor-os/apps/console"')
  const errors = verifySystemContracts(root, ref)
  assert.ok(errors.includes("AGENTS.md: conflicting current pointer for frontend: finnor-os/apps/console (expected .)"), errors.join("\n"))
  assert.ok(errors.some(message => message.includes("conflicting topology.frontend.releaseWorkingDirectory")), errors.join("\n"))
})

test("a reviewed exception cannot silently cover a different provider", t => {
  const { root, replace } = fixture(t)
  replace(production, '"provider": "vercel"', '"provider": "another-provider"')
  const errors = verifySystemContracts(root, ref)
  assert.ok(errors.some(message => message.includes("conflicting topology.providers")), errors.join("\n"))
  assert.ok(errors.includes("Stale or invalid system contract exception: legacy-topology-in-shared-release-inputs"), errors.join("\n"))
})

test("historical proof cannot be promoted to current guidance or silently rewritten", t => {
  const { root, registry } = fixture(t)
  const receipt = "finnor-os/docs/history/certification.md"
  const historical = registry.contracts.find(value => value.id === "historical-proof")
  historical.status = "canonical"
  assert.ok(verifySystemContracts(root, registry).includes("historical-proof: historical proof must be marked historical: " + receipt))
  appendFileSync(join(root, receipt), "\nUnreviewed change\n")
  assert.ok(verifySystemContracts(root, ref).includes("historical-proof: historical seal mismatch: " + receipt))
})

test("a second implementation of a pilot mutation fails even with a single registered owner", t => {
  const { root } = fixture(t)
  const path = "finnor-os/apps/api/other-writer.ts"
  writeFileSync(join(root, path), "await query('UPDATE finnor_os.pe_ic_cases SET primary_underwriting_run_id = $1');\n"
    + "await query('INSERT INTO finnor_os.underwriting_runs (id) VALUES ($1)');\n"
    + "await writePrivate(ctx, 'heads', key, value);\n")
  const errors = verifySystemContracts(root, ref)
  for (const id of ["ic-basis", "underwriting-runs", "decision-slice-publication"]) {
    assert.ok(errors.includes(id + ": write outside registered owner " + path), errors.join("\n"))
  }
})

test("checker rejects a stale generated map and accepts regeneration", t => {
  const { root } = fixture(t)
  const run = (...args) => spawnSync(process.execPath, [checker, ...args], { cwd: root, encoding: "utf8" })
  const generated = run("--write")
  assert.equal(generated.status, 0, generated.stderr)
  const before = run()
  assert.equal(before.status, 0, before.stderr)
  appendFileSync(join(root, mapPath), "\nstale\n")
  const after = run()
  assert.equal(after.status, 1, after.stdout)
  assert.match(after.stderr, /system-contract-map\.md is out of date/)
})

test("quoting SQL identifiers does not hide a second writer", t => {
  const { root } = fixture(t)
  const path = "finnor-os/apps/api/other-writer.ts"
  writeFileSync(join(root, path), `await query('UPDATE "finnor_os"."pe_ic_cases" SET primary_underwriting_run_id = $1');
await query('INSERT INTO finnor_os."underwriting_runs" (id) VALUES ($1)');\n`)
  const errors = verifySystemContracts(root, ref)
  assert.ok(errors.includes("ic-basis: write outside registered owner " + path), errors.join("\n"))
  assert.ok(errors.includes("underwriting-runs: write outside registered owner " + path), errors.join("\n"))
})

test("source comments are not writers, while comment-like text in a literal does not hide a write", t => {
  const { root } = fixture(t)
  const path = "finnor-os/apps/api/other-writer.ts"
  writeFileSync(join(root, path), "// UPDATE finnor_os.pe_ic_cases SET primary_underwriting_run_id = $1\n"
    + "/* INSERT INTO finnor_os.underwriting_runs (id) VALUES ($1); */\n"
    + "// writePrivate(ctx, 'heads', key, value);\n")
  assert.deepEqual(verifySystemContracts(root, ref), [])
  appendFileSync(join(root, path), 'const url = "https://example.com"; await query("UPDATE finnor_os.pe_ic_cases SET primary_underwriting_run_id = $1");\n')
  assert.ok(verifySystemContracts(root, ref).includes("ic-basis: write outside registered owner " + path))
})
