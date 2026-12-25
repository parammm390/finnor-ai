import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

// The application role cannot claim jobs or run the scheduler. Give only the
// worker a short-lived credential for this fixture, as in the native launcher.
export async function localWorkerUrl(Client, databaseUrl) {
  const url = new URL(databaseUrl)
  assert.equal(url.href, "postgres://finnor:finnor@127.0.0.1:55441/finnor")
  const admin = new Client({ connectionString: databaseUrl })
  await admin.connect()
  const password = randomBytes(32).toString("hex")
  try {
    const role = await admin.query(`SELECT rolsuper, rolbypassrls,
      pg_has_role('finnor_app', 'finnor_worker', 'MEMBER') AS inherited
      FROM pg_roles WHERE rolname = 'finnor_worker'`)
    assert.deepEqual(role.rows, [{ rolsuper: false, rolbypassrls: false, inherited: false }])
    await admin.query(`ALTER ROLE finnor_worker LOGIN PASSWORD '${password}'`)
  } finally { await admin.end() }
  url.username = "finnor_worker"
  url.password = password
  return url.href
}

async function waitFor(check, description) {
  const until = Date.now() + 120_000
  while (!check()) {
    if (Date.now() >= until) throw new Error(`Timed out waiting for ${description}`)
    await delay(200)
  }
}

function sourceState(root) {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 })
  const revision = git("rev-parse", "HEAD").trim()
  const status = git("status", "--porcelain")
  const changes = createHash("sha256").update(status).update(git("diff", "--binary", "HEAD")).digest("hex")
  return { revision, dirty: Boolean(status), changes }
}

export async function coldAuth({ root, stateDir, binary, project, child }) {
  const source = sourceState(root)
  assert(["desktop-chromium", "mobile-375"].includes(project), "Choose desktop-chromium or mobile-375")
  assert.match(process.version, /^v22\./)
  assert(binary, "Supply --auth-binary with the pinned local Supabase Auth installation")
  for (const folder of ["", "finnor-os", "finnor-os/apps/api"]) {
    for (const name of [".next", ".env", ".env.local", ".env.development", ".env.development.local", ".env.test", ".env.test.local"]) {
      assert(!existsSync(join(root, folder, name)), "Use a fresh checkout without build caches or environment files")
    }
  }
  const state = join(stateDir, "auth")
  assert(!existsSync(state), "Each cold review needs a new fixture name")
  const proc = child("auth", process.execPath, ["scripts/project-z/start-isolated-auth.mjs",
    "--state=" + state, "--auth-binary=" + binary], root, { PATH: process.env.PATH, HOME: stateDir })
  await waitFor(() => {
    assert(proc.exitCode === null && proc.signalCode === null, "Local Auth exited during setup")
    try { return JSON.parse(readFileSync(join(state, "state.json"), "utf8")).status === "READY_REAL_LOCAL_AUTH_AND_DATABASE" }
    catch { return false }
  }, "local Supabase and PostgreSQL")
  const env = JSON.parse(readFileSync(join(state, "environment.private.json"), "utf8"))
  assert.equal(env.DATABASE_URL, "postgres://finnor:finnor@127.0.0.1:55441/finnor")
  assert.equal(env.SUPABASE_URL, "http://127.0.0.1:54321")
  assert.equal(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_URL)
  assert(!env.AUTH_DEV_BYPASS && env.TEST_OWNER_EMAIL.endsWith("@verification.invalid"))
  return { source, local: { ...env, CI: "", LOG_LEVEL: "warn" } }
}

export async function runColdReview({ root, stateDir, project, child, env, adminUrl, revokeFirst, source }) {
  // Wait for both owned processes without visiting a route. HTTP health
  // probes would silently warm up the sign-in and identity code.
  await waitFor(() => ["api", "frontend"].every(label =>
    existsSync(join(stateDir, label + ".log")) && readFileSync(join(stateDir, label + ".log"), "utf8").includes("Ready in")), "both Next.js servers")
  assert.deepEqual(sourceState(root), source, "Source changed while starting the stack")
  assert(!revokeFirst || project === "desktop-chromium", "Revocation runs on desktop")
  const rows = []
  const tests = ["closing-review", "deal-delivery"]
  if (revokeFirst) tests.reverse()
  for (const test of tests) {
    const revoke = project === "desktop-chromium" && test === "deal-delivery"
    const proc = child(test, process.execPath, [join(root, "node_modules/@playwright/test/cli.js"), "test",
      "e2e/centropy-" + test + ".spec.ts", "--project=" + project, "--workers=1", "--retries=0", "--reporter=line,json"], root, {
      PATH: process.env.PATH, HOME: process.env.HOME, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
      TEST_OWNER_EMAIL: env.TEST_OWNER_EMAIL, TEST_OWNER_PASSWORD: env.TEST_OWNER_PASSWORD,
      CENTROPY_DISPOSABLE_E2E: "1", ...(revoke ? { CENTROPY_DISPOSABLE_REVOKE_URL: adminUrl } : {}),
      PLAYWRIGHT_BASE_URL: "http://127.0.0.1:3001", PLAYWRIGHT_OUTPUT_DIR: join(stateDir, test),
      PLAYWRIGHT_JSON_OUTPUT_FILE: join(stateDir, test + ".json"),
    })
    const code = await new Promise(done => proc.once("exit", done))
    const { stats } = JSON.parse(readFileSync(join(stateDir, test + ".json"), "utf8"))
    const end = sourceState(root)
    const sourceUnchanged = end.revision === source.revision && end.changes === source.changes
    const passed = sourceUnchanged && code === 0 && !stats.unexpected && !stats.skipped && !stats.flaky &&
      stats.expected === (test === "closing-review" ? 2 : 1)
    rows.push({ test, firstOnColdServers: rows.length === 0, revoke, sourceUnchanged, passed, stats })
    writeFileSync(join(stateDir, "review.json"), JSON.stringify({ ...source, project, rows, complete: passed && rows.length === tests.length }, null, 2) + "\n")
    console.log(test, passed ? "passed" : "failed", stats)
    if (!passed) throw new Error(`Inspect ${test}.log and the retained browser results`)
  }
}
