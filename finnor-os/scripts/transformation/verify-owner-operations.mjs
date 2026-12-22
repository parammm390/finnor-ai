// Run with node --import=tsx from finnor-os. Always own the database and
// evidence directory. The test signs in through a local mailbox and browser.
import { spawn } from "node:child_process"
import { mkdtemp, readFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createNativeOwnerDatabase } from "../s7/native-owner-database.mjs"

process.umask(0o077)
const directory = await mkdtemp(join(tmpdir(), "finnor-owner-operations-"))
console.log("Private evidence", directory)
const database = await createNativeOwnerDatabase()
try {
  const url = new URL(database.appUrl)
  url.username = database.admin.user
  url.password = database.admin.password
  const child = spawn(process.execPath, [
    "node_modules/vitest/vitest.mjs", "run", "--maxWorkers=1", "--no-file-parallelism",
    "tests/integration/pe-objective-world-scope.test.ts", "-t", "preserves a private monitoring request",
  ], {
    stdio: "inherit",
    env: {
      HOME: process.env.HOME, PATH: process.env.PATH, TMPDIR: tmpdir(),
      FINNOR_TEST_CHROMIUM: process.env.FINNOR_TEST_CHROMIUM,
      NODE_ENV: "test", SECRETS_PROVIDER: "env", LOG_LEVEL: "silent", AUTH_DEV_BYPASS: "0",
      DATABASE_URL: url.href, ADMIN_DATABASE_URL: url.href, FINNOR_TEST_MANAGED_EXTENSIONS: "omit",
      FINNOR_VERIFY_OWNER_OPERATIONS: "1", FINNOR_MOUNTED_MONITOR_SCOPE: "1",
      FINNOR_PE_OBJECTIVE_EVIDENCE_DIR: directory,
    },
  })
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject)
    child.once("close", resolve)
  })
  if (code !== 0) throw new Error("Owner operation replay failed")
  // A skipped suite or changed test name must fail closed.
  const read = async file => JSON.parse(await readFile(join(directory, file), "utf8"))
  const browser = await read("mounted-browser-result.json")
  const probes = await read("operation-boundaries.json")
  const tasks = await read("mounted-tasks.json")
  if (browser.status !== "PASS" || browser.pageErrors.length || probes.length !== 114 ||
      tasks.length !== 98 || new Set(tasks).size !== tasks.length) throw new Error("Incomplete browser or route evidence")
  console.log("Browser checks passed. Inspect operation-boundaries.json for individual responses.")
} finally {
  await database.stop()
}
