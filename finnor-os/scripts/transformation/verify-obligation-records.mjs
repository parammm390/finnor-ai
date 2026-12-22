// Run in finnor-os. Both the database and the transport belong to this run.
import { spawn } from "node:child_process"
import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createNativeOwnerDatabase } from "../s7/native-owner-database.mjs"

process.umask(0o077)
const python = process.env.FINNOR_S3_PYTHON
if (!python) throw new Error("Set FINNOR_S3_PYTHON to the pinned Python 3.12 solver environment")
const output = await mkdtemp(join(tmpdir(), "finnor-obligation-records-"))
const transport = join(output, "transport")
console.log("Private evidence", output)
const database = await createNativeOwnerDatabase()
try {
  const admin = new URL(database.appUrl)
  admin.username = database.admin.user
  admin.password = database.admin.password
  async function run(script, options) {
    const child = spawn(process.execPath, ["--import=tsx", "scripts/s6/" + script], {
      stdio: "inherit",
      env: {
        HOME: process.env.HOME, PATH: process.env.PATH, TMPDIR: tmpdir(), CI: "1", NODE_ENV: "test",
        LOG_LEVEL: "silent", SECRETS_PROVIDER: "env", FINNOR_TEST_MANAGED_EXTENSIONS: "omit",
        DATABASE_URL: database.appUrl, FINNOR_S6_ADMIN_DATABASE_URL: admin.href,
        FINNOR_P4_PROFILE: "ordinary_disposable", RATE_LIMIT_PER_MINUTE: "100000",
        FINNOR_S3_PYTHON: python, FINNOR_S5_PYTHON: process.env.FINNOR_S5_PYTHON ?? python,
        FINNOR_S3_MODEL_STORE: join(output, "ordinary-models"), FINNOR_S4_POLICY_STORE: join(output, "ordinary-policies"),
        FINNOR_TEST_CHROMIUM: process.env.FINNOR_TEST_CHROMIUM, ...options,
      },
    })
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject)
      child.once("close", resolve)
    })
    if (code !== 0) throw new Error(script + " failed")
  }
  await run("run-obligation-e2e.mts", {
    AUTH_DEV_BYPASS: "0", FINNOR_S6_AUTHENTICATED_LOCAL: "1", FINNOR_S6_OBLIGATION_EVIDENCE_DIR: output,
  })
  // The native transport challenges use local header identities. The browser
  // fixture switches back to signed sessions before serving its first request.
  await run("run-owner-transport-e2e.mts", {
    AUTH_DEV_BYPASS: "1", FINNOR_S6_MOUNTED_OWNER: "1", FINNOR_S6_OWNER_EVIDENCE_DIR: transport,
    FINNOR_S6_NATIVE_OBLIGATION_RESULTS: join(output, "results.json"),
  })
  const read = async name => JSON.parse(await readFile(join(transport, name), "utf8"))
  const { results } = await read("results.json")
  const browser = await read("mounted-browser-result.json")
  const routes = await read("live-owner.json")
  if (!(await read("manifest.json")).sourcesUnchanged || results.length !== 8 || results.some(row => row.status !== "PASS") ||
      browser.status !== "PASS" || browser.pageErrors.length || routes.length !== 8 ||
      new Set(routes.map(row => row.route)).size !== 8 || routes.some(row => row.status !== 200 || !row.requestMatched || !row.verifiedDisplay)) {
    throw new Error("Incomplete owner ledger or browser evidence")
  }
  console.log("Verified original obligation, separate ledger, eight signed form submissions and a single retained origin.")
} finally {
  await database.stop()
}
