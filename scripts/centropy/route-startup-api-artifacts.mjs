#!/usr/bin/env node
/** Bind an unchanged owning API production build to its pinned source checkout. */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { execFile } from "node:child_process"
import { createRequire } from "node:module"
import { mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises"
import { dirname, join, relative, resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"

const execute = promisify(execFile)
const hash = bytes => createHash("sha256").update(bytes).digest("hex")
const STAMPS = [
  "finnor-os/packages/private-equity/src/enterprise-applications/source-manifest.generated.ts",
  "finnor-os/packages/private-equity/src/policy-learning/source-manifest.generated.ts",
  "finnor-os/packages/private-equity/src/system-identification/core-child.generated.mjs",
  "finnor-os/packages/private-equity/src/system-identification/source-manifest.generated.ts",
  "finnor-os/packages/epistemic-runtime/src/strategic-response/source-manifest.generated.ts",
]

export function artifactFileIncluded(path) {
  return !/^(?:cache|types|diagnostics|dev)(?:\/|$)/.test(path)
    && !["trace", "trace-build"].includes(path)
}

async function artifactManifest(build) {
  const files = []
  async function visit(directory) {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(directory, entry.name), name = relative(build, path).split(sep).join("/")
      if (!artifactFileIncluded(name)) continue
      assert(!entry.isSymbolicLink(), `Unexpected symbolic link in emitted build: ${name}`)
      if (entry.isDirectory()) await visit(path)
      else if (entry.isFile()) {
        const bytes = await readFile(path)
        files.push({ path: `.next/${name}`, bytes: bytes.length, sha256: hash(bytes) })
      }
    }
  }
  await visit(build)
  return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
}

export async function bindApiArtifacts(options) {
  const root = await realpath(resolve(options.root)), backend = join(root, "finnor-os"), app = join(backend, "apps/api"), build = join(app, ".next")
  const git = async (...args) => (await execute("git", args, { cwd: root, maxBuffer: 32 * 1024 * 1024 })).stdout
  const commit = (await git("rev-parse", "HEAD")).trim()
  assert.equal(commit, options.commit, "API checkout differs from the pinned source commit")
  const changed = (await git("diff", "--name-only", "-z", "HEAD")).split("\0").filter(Boolean)
  assert(changed.every(path => STAMPS.includes(path) || ["finnor-os/apps/api/next-env.d.ts", "finnor-os/apps/api/tsconfig.json"].includes(path)),
    `Unexpected product source changes in API checkout: ${changed.filter(path => !STAMPS.includes(path)).join(", ")}`)
  assert.equal((await git("ls-files", "--others", "--exclude-standard")).trim(), "", "Untracked files could change API runtime source custody")
  const buildId = (await readFile(join(build, "BUILD_ID"), "utf8")).trim()
  assert.equal(buildId, options["build-id"], "API production build ID differs")
  const required = JSON.parse(await readFile(join(build, "required-server-files.json"), "utf8"))
  assert.equal(required.config?.typescript?.ignoreBuildErrors, false, "API production type gate must remain enabled")
  const lockBytes = await readFile(join(backend, "package-lock.json")), lock = JSON.parse(lockBytes)
  const dependencies = [], omittedOptional = [], workspaceLinks = []
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!path || !`/${path}`.includes("/node_modules/")) continue
    if (entry.link) {
      const destination = await realpath(resolve(backend, entry.resolved))
      assert(destination.startsWith(`${root}${sep}`), `Workspace escapes pinned checkout: ${path}`)
      assert.equal(await realpath(join(backend, path)), destination, `Workspace resolves to a different checkout: ${path}`)
      workspaceLinks.push({ alias: path, target: entry.resolved })
      continue
    }
    const bytes = await readFile(join(backend, path, "package.json")).catch(error => {
      if (entry.optional && error.code === "ENOENT") return null
      throw error
    })
    if (bytes === null) { omittedOptional.push(path); continue }
    assert.equal(JSON.parse(bytes).version, entry.version, `Installed package differs from lock: ${path}`)
    dependencies.push({ path, version: entry.version, packageJsonSha256: hash(bytes) })
  }
  const require = createRequire(join(app, "package.json"))
  const custodyPath = await realpath(require.resolve("@finnor/source-custody"))
  assert.equal(custodyPath, join(backend, "packages/source-custody/index.cjs"), "Source custody must be owned by this pinned checkout")
  const custody = require("@finnor/source-custody")
  for (const path of ["finnor-os/packages/db/index.ts", "finnor-os/packages/underwriting/src/index.ts", "finnor-os/packages/data-platform/src/index.ts"])
    assert.equal(fileURLToPath(custody.sourceURL(path)), join(root, path), `Native source owner escaped checkout: ${path}`)
  const nextVersion = require("next/package.json").version
  assert.equal(nextVersion, lock.packages["node_modules/next"].version)
  const stampChecks = []
  for (const owner of ["x3", "x5", "x4", "y2"]) {
    const args = ["--import=tsx", `../../scripts/${owner}/stamp-source.mts`, "--check"]
    const result = await execute(process.execPath, args, { cwd: app, maxBuffer: 4 * 1024 * 1024, timeout: 60_000 })
    stampChecks.push({ owner, command: ["node", ...args], stdout: result.stdout.trim() })
  }
  const generatedSources = []
  for (const path of STAMPS) generatedSources.push({ path, sha256: hash(await readFile(join(root, path))) })
  const sourcePatch = await git("diff", "--binary", "HEAD")
  const paths = JSON.parse(await readFile(join(build, "server/app-paths-manifest.json"), "utf8"))
  const routes = Object.entries(paths).filter(([path]) => path.startsWith("/api/") && path.endsWith("/route"))
  assert(routes.length, "No emitted API route handlers")
  for (const [path, emitted] of routes) assert((await readFile(join(build, "server", emitted))).length, `Empty emitted API route: ${path}`)
  const files = await artifactManifest(build)
  const artifactSha256 = hash(JSON.stringify(files))
  let buildReceiptSha256 = null
  if (options["build-receipt"]) {
    const bytes = await readFile(options["build-receipt"]), receipt = JSON.parse(bytes)
    assert(receipt.status === "PASS" && receipt.exitCode === 0 && receipt.sourceCommit === commit && receipt.buildId === buildId,
      "Owning production build receipt is not successful for this source/build")
    buildReceiptSha256 = hash(bytes)
  }
  const manifest = { schema: "centropy.production-api-artifact-manifest/v1", commit, buildId, artifactSha256,
    algorithm: "sha256(JSON.stringify(files)); files sorted lexically by portable path; each item is {path,bytes,sha256}", files,
    excluded: [".next/cache/**", ".next/types/**", ".next/diagnostics/**", ".next/dev/**", ".next/trace", ".next/trace-build"],
    exclusionReason: "Compilation caches, generated type declarations and compiler diagnostics/traces are not runtime inputs. Emitted server and route tracing inventories remain included.",
  }
  const ready = { schema: "centropy.production-api-ready/v1", status: "READY_PRODUCTION_API", commit, buildId, artifactSha256,
    nodeVersion: process.version, nextVersion, routeHandlers: routes.length, artifactFiles: files.length,
    artifactManifest: relative(dirname(resolve(options.out)), resolve(options.manifest)).split(sep).join("/"),
    sourcePatchSha256: hash(sourcePatch), changedTrackedFiles: changed, generatedSources, stampChecks,
    sourceCustody: { module: "finnor-os/packages/source-custody/index.cjs", allWorkspaceLinksLocal: true, workspaceLinks },
    backendLockSha256: hash(lockBytes), installedPackageVersions: dependencies, omittedOptional, buildReceiptSha256,
    runtimeVerification: "Before measuring, the serving process must prove /api/release identity, unsigned refusal, real signed session/role resolution and ordinary SQL scope. This artifact receipt does not assert those runtime results.",
    qualification: "Local production API compile. Native producer owners retain their existing source-loaded TypeScript behavior. This is not a deployed provider or serverless cold-start attestation.",
  }
  return { ready, manifest }
}

async function main() {
  const options = Object.fromEntries(process.argv.slice(2).map(argument => {
    const match = /^--([^=]+)=(.+)$/.exec(argument)
    assert(match, `Expected --name=value: ${argument}`)
    return [match[1], match[2]]
  }))
  for (const key of Object.keys(options)) assert(["root", "commit", "build-id", "out", "manifest", "build-receipt"].includes(key), `Unknown option: ${key}`)
  for (const key of ["root", "commit", "build-id", "out", "manifest"]) assert(options[key], `--${key} is required`)
  const { ready, manifest } = await bindApiArtifacts(options)
  await mkdir(dirname(resolve(options.manifest)), { recursive: true })
  await writeFile(options.manifest, JSON.stringify(manifest, null, 2) + "\n")
  await mkdir(dirname(resolve(options.out)), { recursive: true })
  await writeFile(options.out, JSON.stringify(ready, null, 2) + "\n")
  console.log(JSON.stringify({ status: ready.status, commit: ready.commit, buildId: ready.buildId, artifactSha256: ready.artifactSha256,
    routeHandlers: ready.routeHandlers, artifactFiles: ready.artifactFiles, workspaceLinks: ready.sourceCustody.workspaceLinks.length }))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch(error => { console.error(error.stack ?? error); process.exitCode = 1 })
