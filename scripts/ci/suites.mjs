import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync } from "node:fs"
import { resolve, join } from "node:path"
import { tmpdir } from "node:os"

const suite = process.argv[2]
const env = { ...process.env }
delete env.CI_SANDBOX
let files
if (suite === "live") {
  const creds = JSON.parse(process.env.CI_SANDBOX || "null")
  assert(creds, "Missing protected CI_SANDBOX for the disposable verification tenant")
  for (const key of ["AWS_ACCESS_KEY_ID","AWS_SECRET_ACCESS_KEY","AWS_SESSION_TOKEN","AWS_REGION","DATABASE_URL","STEEL_API_KEY","P2_M365_LIVE_SOURCE_SCOPE_IDS","P2_M365_LIVE_TENANT_ID",
    "P2_M365_LIVE_WEBHOOK_URL","P3_OFFICE_LIVE_TENANT_ID","P3_OFFICE_LIVE_INTEGRATION_ID","P3_OFFICE_LIVE_SOURCE_SCOPE_ID",
    "P3_OFFICE_LIVE_DELEGATED_PRINCIPAL_ID","P3_OFFICE_LIVE_DRIVE_ID","P3_OFFICE_LIVE_ITEM_ID",
    "P3_OFFICE_LIVE_WORKSHEET_ID","P3_OFFICE_LIVE_RANGE"]) {
    assert(typeof creds[key] === "string" && creds[key].trim(), "Missing sandbox field " + key)
    env[key] = creds[key]
  }
  const target = new URL(env.DATABASE_URL)
  assert.equal(target.protocol,"postgresql:")
  assert(!target.search && !target.hash && target.hostname===process.env.CI_SANDBOX_HOST,"Unapproved integration host")
  assert.equal(creds.candidate,process.env.GITHUB_SHA,"Sandbox does not belong to this merge group")
  env.SECRETS_PROVIDER = "aws-secrets-manager"
  assert(/^finnor_ci_[a-z0-9_]+$/.test(new URL(env.DATABASE_URL).pathname.slice(1)), "Expected a dedicated CI database")
  Object.assign(env,{ P2_M365_LIVE_CERTIFICATION:"1", P3_OFFICE_LIVE_CERTIFICATION:"1", STEEL_LIVE:"1" })
  files = ["microsoft365-nervous-system","microsoft-artifact-os","steel-provider"].map(name => "tests/live/"+name+".live.test.ts")
} else {
  assert(/^[a-z0-9-]+$/.test(suite))
  files = ["tests/integration/"+suite+".test.ts"]
}
const path = join(mkdtempSync(join(tmpdir(),"suite-")),"report.json")
execFileSync("node_modules/.bin/vitest",["run","--no-file-parallelism","--reporter=default","--reporter=json",
  "--outputFile.json="+path,...files],{stdio:"inherit",env})
const results = JSON.parse(readFileSync(path))
assert.equal(results.success,true)
assert.deepEqual(results.testResults.map(t=>t.name).sort(),files.map(f=>resolve(f)).sort())
let passed = 0
for (const result of results.testResults) {
  assert.equal(result.status,"passed")
  assert(result.assertionResults.length)
  for (const test of result.assertionResults) {
    assert.equal(test.status,"passed",result.name+" "+test.fullName)
    passed++
  }
}
assert.equal(passed,results.numTotalTests)
assert.equal(passed,results.numPassedTests)
console.log("Verified",files.length,"suites and",passed,"cases")
