import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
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

test("the stage document refuses to write artifacts without host tools and a live Caddy admin API", () => {
  const document = JSON.parse(readFileSync(new URL("../../infra/aws/finnor-ec2-stage.json", import.meta.url), "utf8"))
  const script = document.mainSteps[0].inputs.runCommand
  const python = script.slice(script.indexOf("python3 - <<'PY'") + 1, -1).join("\n")
  const result = spawnSync("python3", ["-c", `
import http.client
import os
import subprocess
import sys
import tarfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

stage = compile(sys.stdin.read(), "stageCertifiedWeb", "exec")
parameters = {
    "Account": "1" * 12, "Bucket": "finnor-stage", "CommitSha": "a" * 40,
    "ArtifactSha256": "b" * 64, "ArtifactBytes": "123", "ContractSha256": "c" * 64,
}
for missing, docker, caddy, expected in (
    ("psql", None, 200, "Missing EC2 release prerequisites: psql"),
    ("node", None, 200, "Missing EC2 release prerequisites: node"),
    ("aws", None, 200, "Missing EC2 release prerequisites: aws"),
    ("docker", None, 200, "Missing EC2 release prerequisites: docker"),
    (None, subprocess.CalledProcessError(1, "docker"), 200, "EC2 release prerequisite unavailable: Docker daemon"),
    (None, None, 503, "EC2 release prerequisite unavailable: Caddy admin API"),
    (None, None, 200, "staging directory reached"),
):
    with (
        patch.dict(os.environ, {"SSM_" + k: v for k, v in parameters.items()}),
        patch("platform.machine", return_value="aarch64"),
        patch("shutil.which", side_effect=lambda name: None if name == missing else "/usr/bin/" + name),
        patch.object(tarfile, "data_filter", create=True),
        patch.object(subprocess, "run", side_effect=docker),
        patch.object(http.client.HTTPConnection, "request"),
        patch.object(http.client.HTTPConnection, "getresponse", return_value=SimpleNamespace(status=caddy)),
        patch.object(Path, "mkdir", side_effect=SystemExit("staging directory reached")),
    ):
        try:
            exec(stage, {})
        except SystemExit as error:
            assert str(error) == expected, (str(error), expected)
        else:
            raise AssertionError("stage did not exit")
`], { input: python, encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr || result.error?.message)
})
