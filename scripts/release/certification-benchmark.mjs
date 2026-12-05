#!/usr/bin/env node
// Cost evidence is separate from release authority. Process accounting never
// becomes a claim about the entire runner, Docker daemon, or cache service.
import { spawn, execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { appendFileSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { arch, cpus, hostname, platform } from "node:os"
import { basename, dirname, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

export const COST_SCHEMA = "finnor.release-cost.v1"
export const PHASES = ["checkout", "toolchain", "install", "cache-transfer", "build", "check", "security", "readiness", "assembly", "verification"]
const scenarios = new Set(["cold-full", "warm-full", "warm-incremental"])
const digest = value => createHash("sha256").update(value).digest("hex")
const requireValue = (ok, message) => { if (!ok) throw new Error(message) }

function options(args) {
  const result = { command: [] }
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--") { result.command = args.slice(i + 1); break }
    requireValue(args[i].startsWith("--"), "Expected a named option")
    const key = args[i].slice(2)
    if (["exclusive-runner", "services-in-scope"].includes(key)) result[key] = true
    else {
      requireValue(args[i + 1] && !args[i + 1].startsWith("--"), `Missing --${key} value`)
      result[key] = args[++i]
    }
  }
  return result
}

function metadata(args) {
  requireValue(/^[0-9a-f]{40}$/.test(args.revision ?? ""), "Use the exact 40-character revision")
  requireValue(scenarios.has(args.scenario), "Choose cold-full, warm-full or warm-incremental")
  requireValue(args.label && args.ledger, "--label and --ledger are required")
  const actual = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()
  requireValue(actual === args.revision, "Measurement checkout differs from --revision")
  return {
    schema: COST_SCHEMA, id: randomUUID(), scenario: args.scenario,
    revision: args.revision, tree: execFileSync("git", ["rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).trim(),
    label: args.label, change: args.change ?? "unspecified", recordedAt: new Date().toISOString(),
    runnerProfile: args["runner-profile"] ?? "unspecified",
    runnerIdentity: digest(hostname() + ":" + (process.env.RUNNER_NAME ?? "local")),
    platform: platform(), architecture: arch(), logicalCpus: cpus().length,
    runId: process.env.GITHUB_RUN_ID ?? null, runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? null,
  }
}

function append(path, value) {
  mkdirSync(dirname(resolve(path)), { recursive: true })
  appendFileSync(path, JSON.stringify(value) + "\n", { mode: 0o600 })
}

const pythonMeter = String.raw`
import json, os, resource, signal, subprocess, sys, time
timeout = float(sys.argv[1])
begin = time.monotonic()
before = resource.getrusage(resource.RUSAGE_CHILDREN)
failure = None
try:
    proc = subprocess.Popen(sys.argv[2:], start_new_session=True)
    try:
        code = proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        failure = "COMMAND_TIMEOUT"
        os.killpg(proc.pid, signal.SIGTERM)
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
        code = 124
except OSError as error:
    code = 127
    failure = type(error).__name__
after = resource.getrusage(resource.RUSAGE_CHILDREN)
own = resource.getrusage(resource.RUSAGE_SELF)
result = {"exitCode": code, "failure": failure, "elapsedSeconds": time.monotonic()-begin,
          "userCpuSeconds": after.ru_utime-before.ru_utime,
          "systemCpuSeconds": after.ru_stime-before.ru_stime,
          "meterCpuSeconds": own.ru_utime+own.ru_stime,
          "maxResidentSetSizeKiB": after.ru_maxrss if sys.platform != "darwin" else after.ru_maxrss/1024}
os.write(3, (json.dumps(result)+"\n").encode())
sys.exit(code if 0 <= code <= 255 else 1)
`

export async function measureCommand(command, timeoutSeconds = 3600) {
  requireValue(command.length > 0, "A command after -- is required")
  requireValue(Number.isFinite(timeoutSeconds) && timeoutSeconds > 0, "Invalid command timeout")
  const child = spawn(process.env.FINNOR_BENCHMARK_PYTHON ?? "python3", ["-c", pythonMeter, String(timeoutSeconds), ...command],
    { stdio: ["inherit", "inherit", "inherit", "pipe"] })
  let measurement = ""
  child.stdio[3].setEncoding("utf8")
  child.stdio[3].on("data", chunk => { measurement += chunk })
  await new Promise((done, reject) => { child.once("error", reject); child.once("close", done) })
  requireValue(measurement.trim(), "The resource meter did not return evidence")
  return JSON.parse(measurement)
}

export function readCpuScope(directory) {
  requireValue(platform() === "linux", "Exclusive runner accounting needs Linux cgroup v2")
  const path = realpathSync(directory)
  requireValue(path === "/sys/fs/cgroup" || path.startsWith("/sys/fs/cgroup/"), "CPU scope must be a real cgroup")
  const values = Object.fromEntries(readFileSync(resolve(path, "cpu.stat"), "utf8").trim().split("\n").map(line => line.trim().split(/\s+/)))
  for (const key of ["usage_usec", "user_usec", "system_usec"]) requireValue(/^\d+$/.test(values[key] ?? ""), "Missing cgroup CPU counter: " + key)
  const stat = statSync(path)
  return { path, device: stat.dev, inode: stat.ino,
    bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
    usageUsec: values.usage_usec, userUsec: values.user_usec, systemUsec: values.system_usec,
    time: new Date().toISOString() }
}

export function cpuScopeDelta(start, end) {
  for (const key of ["path", "device", "inode", "bootId"]) requireValue(start[key] === end[key], "Runner CPU scope changed: " + key)
  const result = {}
  for (const [key, output] of [["usageUsec", "cpuSeconds"], ["userUsec", "userCpuSeconds"], ["systemUsec", "systemCpuSeconds"]]) {
    const difference = BigInt(end[key]) - BigInt(start[key])
    requireValue(difference >= 0n, "Runner CPU counter reset")
    result[output] = Number(difference) / 1e6
  }
  return result
}

export function summarize(rows) {
  requireValue(rows.length > 0, "Cost ledger is empty")
  const identities = new Set()
  for (const row of rows) {
    requireValue(row.schema === COST_SCHEMA, "Unknown cost ledger schema")
    if (row.id) { requireValue(!identities.has(row.id), "Duplicate cost record"); identities.add(row.id) }
    if (["command", "runner-scope"].includes(row.kind))
      for (const field of ["cpuSeconds", "elapsedSeconds"]) requireValue(Number.isFinite(row[field]) && row[field] >= 0, "Invalid cost measurement: " + field)
  }
  const groups = Map.groupBy(rows, row => [row.scenario, row.revision, row.change].join(":"))
  return [...groups.values()].map(entries => {
    const { scenario, revision, tree, change } = entries[0]
    requireValue(entries.every(row => row.tree === tree), "Inconsistent source trees inside one commit case")
    const commands = entries.filter(row => row.kind === "command")
    const scopes = entries.filter(row => row.kind === "runner-scope")
    const packaging = commands.filter(row => row.verifiedPackaging === true && row.exitCode === 0)
    const packageKinds = new Set(packaging.map(row => row.packageKind))
    const missingPhases = PHASES.filter(phase => !entries.some(row => row.phase === phase &&
      (row.kind === "command" && row.exitCode === 0 || row.kind === "not-applicable")))
    const incomplete = []
    if (!scopes.length) incomplete.push("No exclusive runner CPU interval; child CPU excludes services, actions and background processes")
    if (scopes.some(row => !row.exclusiveRunner || !row.servicesInScope)) incomplete.push("Runner scope is shared or does not include every service")
    if (scopes.some(row => row.runnerProfile === "unspecified")) incomplete.push("Runner profile was not fixed")
    if (commands.some(row => row.exitCode !== 0) && !packaging.length) incomplete.push("At least one measured command failed and no final package verification passed")
    if (new Set(entries.map(row => row.runnerProfile)).size !== 1) incomplete.push("Runner/toolchain profiles differ inside this case")
    const contains = (scope, row) => scope.runnerIdentity === row.runnerIdentity &&
      Date.parse(row.recordedAt) >= Date.parse(scope.counter?.time) && Date.parse(row.finishedAt) <= Date.parse(scope.endCounter?.time)
    if (scopes.some(scope => !scope.runnerIdentity || !(Date.parse(scope.counter?.time) < Date.parse(scope.endCounter?.time))))
      incomplete.push("Runner CPU interval identity or times are invalid")
    if (scopes.some((scope, index) => scopes.slice(index + 1).some(other => scope.runnerIdentity === other.runnerIdentity &&
      Date.parse(scope.counter?.time) < Date.parse(other.endCounter?.time) && Date.parse(other.counter?.time) < Date.parse(scope.endCounter?.time))))
      incomplete.push("Runner CPU intervals overlap on the same runner")
    if (scopes.length && commands.some(row => !scopes.some(scope => contains(scope, row))))
      incomplete.push("A command falls outside the measured runner intervals")
    if (scopes.some(scope => commands.filter(row => contains(scope, row)).reduce((sum, row) => sum + row.cpuSeconds, 0) > scope.cpuSeconds + 0.001))
      incomplete.push("Runner CPU interval reports less CPU than its covered commands")
    if (missingPhases.length) incomplete.push("Unaccounted phases: " + missingPhases.join(", "))
    if (!packageKinds.has("frontend") || !packageKinds.has("runtime"))
      incomplete.push("Certified package identity and trusted workflow coverage must be verified for both frontend and API/worker runtime")
    return { scenario, revision, tree, change,
      runnerProfiles: [...new Set(entries.map(row => row.runnerProfile))],
      processCpuSeconds: commands.reduce((sum, row) => sum + row.cpuSeconds, 0),
      runnerCpuSeconds: scopes.length ? scopes.reduce((sum, row) => sum + row.cpuSeconds, 0) : null,
      commandElapsedSeconds: commands.reduce((sum, row) => sum + row.elapsedSeconds, 0),
      failedCommands: commands.filter(row => row.exitCode !== 0).length,
      verifiedPackaging: packaging.map(row => ({ kind: row.packageKind, architecture: row.targetArchitecture,
        certificateSha256: row.certificateSha256, packageSealSha256: row.packageSealSha256 })),
      phases: PHASES.map(phase => ({ phase, commands: commands.filter(row => row.phase === phase).length,
        processCpuSeconds: commands.filter(row => row.phase === phase).reduce((sum, row) => sum + row.cpuSeconds, 0) })),
      complete: incomplete.length === 0, incomplete,
      targetWarmToFullRatio: 0.01, targetMet: null }
  })
}

export function compareCosts(cases) {
  const targets = value => [...new Set((value?.verifiedPackaging ?? []).map(row => row.kind + ":" + row.architecture))].sort()
  return cases.filter(value => value.scenario === "warm-incremental").map(warm => {
    const full = cases.find(value => value.scenario === "cold-full" && value.revision === warm.revision &&
      value.tree === warm.tree && value.change === warm.change &&
      JSON.stringify(value.runnerProfiles) === JSON.stringify(warm.runnerProfiles))
    const fullTargets = targets(full), warmTargets = targets(warm)
    const sameTargets = warmTargets.every(target => /^(frontend|runtime):linux-(x64|arm64)$/.test(target)) &&
      ["frontend", "runtime"].every(kind => warmTargets.some(target => target.startsWith(kind + ":linux-"))) &&
      JSON.stringify(fullTargets) === JSON.stringify(warmTargets)
    const qualified = full?.complete === true && warm.complete === true && full.runnerCpuSeconds > 0 && sameTargets
    const ratio = qualified ? warm.runnerCpuSeconds / full.runnerCpuSeconds : null
    return { revision: warm.revision, change: warm.change, basis: "clean full and warm incremental on the same commit/profile",
      fullRunnerCpuSeconds: full?.runnerCpuSeconds ?? null, warmRunnerCpuSeconds: warm.runnerCpuSeconds,
      fullPackageTargets: fullTargets, warmPackageTargets: warmTargets,
      ratio, targetRatio: 0.01, targetMet: ratio === null ? null : ratio <= 0.01,
      status: qualified ? "MEASURED" : "INCOMPLETE",
      reason: qualified ? null : !sameTargets && full ? "Certified frontend/runtime target architecture sets differ or are missing" :
        "Both complete, trusted, same-commit certified packaging measurements are required" }
  })
}

async function main() {
  const [mode, ...argv] = process.argv.slice(2)
  const args = options(argv)
  if (mode === "summarize") {
    requireValue(args.ledger, "--ledger is required")
    const rows = readFileSync(args.ledger, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
    const cases = summarize(rows)
    const output = JSON.stringify({ schema: "finnor.release-cost-summary.v1", cases, comparisons: compareCosts(cases) }, null, 2) + "\n"
    if (args.output) writeFileSync(args.output, output)
    else process.stdout.write(output)
    return
  }
  if (mode === "runner-finish") {
    requireValue(args.marker && args.ledger, "--marker and --ledger are required")
    const start = JSON.parse(readFileSync(args.marker, "utf8"))
    requireValue(start.schema === COST_SCHEMA && start.kind === "runner-start", "Invalid CPU scope marker")
    const end = readCpuScope(start.counter.path)
    append(args.ledger, { ...start, kind: "runner-scope", endCounter: end, ...cpuScopeDelta(start.counter, end),
      elapsedSeconds: (Date.parse(end.time) - Date.parse(start.counter.time)) / 1000 })
    return
  }
  const basis = metadata(args)
  if (mode === "runner-start") {
    requireValue(args.marker && args.cgroup, "--marker and --cgroup are required")
    writeFileSync(args.marker, JSON.stringify({ ...basis, kind: "runner-start", counter: readCpuScope(args.cgroup),
      exclusiveRunner: args["exclusive-runner"] === true, servicesInScope: args["services-in-scope"] === true }) + "\n", { mode: 0o600, flag: "wx" })
    return
  }
  if (mode === "verify-packaging") args.phase = "verification"
  requireValue([...PHASES, "deployment"].includes(args.phase), "Choose a known --phase")
  if (mode === "note") {
    requireValue(args.reason && args.status === "not-applicable", "Only explained --status not-applicable notes are accepted")
    append(args.ledger, { ...basis, kind: "not-applicable", phase: args.phase, reason: args.reason })
    return
  }
  requireValue(mode === "run" || mode === "verify-packaging", "Use run, note, verify-packaging, runner-start, runner-finish or summarize")
  let packaging = {}
  if (mode === "verify-packaging") {
    requireValue(args.certificate && args["package-seal"], "--certificate and --package-seal are required")
    requireValue(["frontend", "runtime"].includes(args.kind) && ["linux-x64", "linux-arm64"].includes(args.architecture), "Declare the exact --kind and --architecture")
    requireValue(args.artifact || args["image-ref"] && args["image-id"], "Provide --artifact or both --image-ref and --image-id for actual output verification")
    packaging = { certificateSha256: digest(readFileSync(args.certificate)), packageSealSha256: digest(readFileSync(args["package-seal"])),
      packageKind: args.kind, targetArchitecture: args.architecture }
    args.command = [process.execPath, fileURLToPath(new URL("./incremental-certification.mjs", import.meta.url)), "verify-package",
      "--sha", args.revision, "--certificate", resolve(args.certificate), "--seal", resolve(args["package-seal"]),
      "--kind", args.kind, "--architecture", args.architecture, "--require-github-context",
      ...(args.artifact ? ["--artifact", resolve(args.artifact)] : ["--image-ref", args["image-ref"], "--image-id", args["image-id"]])]
  }
  const observed = await measureCommand(args.command, Number(args["timeout-seconds"] ?? 3600))
  if (mode === "verify-packaging") {
    requireValue(packaging.certificateSha256 === digest(readFileSync(args.certificate)) &&
      packaging.packageSealSha256 === digest(readFileSync(args["package-seal"])), "Packaging proof changed during verification")
    packaging.verifiedPackaging = observed.exitCode === 0
  }
  const wrapper = process.resourceUsage()
  const wrapperCpuSeconds = (wrapper.userCPUTime + wrapper.systemCPUTime) / 1e6
  append(args.ledger, { ...basis, kind: "command", phase: args.phase,
    executable: basename(args.command[0]), commandSha256: digest(JSON.stringify(args.command)),
    ...observed, ...packaging, finishedAt: new Date().toISOString(), wrapperCpuSeconds,
    cpuSeconds: observed.userCpuSeconds + observed.systemCpuSeconds + observed.meterCpuSeconds + wrapperCpuSeconds,
    accounting: "waited process tree and meter; excludes external daemons, un-waited descendants and runner actions",
    runnerCpuComplete: false })
  process.exitCode = observed.exitCode === 0 ? 0 : 1
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => { console.error(error.message); process.exitCode = 1 })
}
