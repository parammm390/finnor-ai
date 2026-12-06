import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { EXISTING_ORIGIN_ARTIFACT_LIMIT, verifyStageAccountPlan } from "./stage-ec2-release.mjs"

const account = "111122223333"
const region = "us-east-1"
function rejectAws(message) {
  return () => { throw Object.assign(new Error("Read failed"), { stderr: message }) }
}
const missing = "aws: [ERROR]: An error occurred (ResourceNotFoundException) when calling the GetAccountPlanState operation: Missing data for account: " + account
test("active Free remains valid for normal releases", () => {
  const readAws = (...args) => {
    assert.deepEqual(args, [region, "freetier", "get-account-plan-state"])
    return { accountPlanType: "FREE", accountPlanStatus: "ACTIVE" }
  }
  assert.equal(verifyStageAccountPlan(region, account, { readAws }), "free-active")
})
test("only the explicit preparation path accepts the exact member-account signal", () => {
  const readAws = rejectAws(missing)
  assert.throws(() => verifyStageAccountPlan(region, account, { readAws }))
  assert.equal(verifyStageAccountPlan(region, account, { readAws, existingOriginOnly: true }), "member-plan-unavailable")
  assert.equal(EXISTING_ORIGIN_ARTIFACT_LIMIT, 1024 ** 3)
})
test("all other unknown and non-eligible plan results fail closed in both modes", () => {
  for (const existingOriginOnly of [false, true]) {
    for (const error of [missing+"5", missing.replace("ResourceNotFoundException","AccessDeniedException"),
      missing.replace(account,"222233334444"), "timeout"]) {
      assert.throws(() => verifyStageAccountPlan(region, account, { readAws: rejectAws(error), existingOriginOnly }))
    }
    for (const response of [undefined, {}, { accountPlanType: "PAID", accountPlanStatus: "ACTIVE" },
      { accountPlanType: "FREE", accountPlanStatus: "EXPIRED" }]) {
      assert.throws(() => verifyStageAccountPlan(region, account, { readAws: () => response, existingOriginOnly }))
    }
  }
})
test("preparation-only is gated away from both deployment jobs and delivery verdict", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/production-release.yml", import.meta.url), "utf8")
  for (const job of ["ec2-deploy", "release", "production-delivery"]) {
    const stanza = workflow.split("\n  " + job + ":\n")[1].split(/\n  [a-z][a-z0-9-]*:\n/)[0]
    assert.match(stanza, /if: \$\{\{ inputs\.stage_existing_origin_only != true &&/)
  }
  const source = readFileSync(new URL("./stage-ec2-release.mjs", import.meta.url), "utf8")
  assert(source.indexOf("contentLength > EXISTING_ORIGIN_ARTIFACT_LIMIT") < source.indexOf('"put-object"'))
})
