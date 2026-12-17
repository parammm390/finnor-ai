import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { load } from "js-yaml"

const workflow = name => load(readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), "utf8"))
const planner = workflow("planner-live-evals").jobs["live-eval"].steps
const staging = workflow("k6-nightly-lite").jobs.staging.steps

function execute(t, script, env) {
  const temp = mkdtempSync(join(tmpdir(), "eval-workflow-"))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  return spawnSync("bash", ["-ec", script], {
    cwd: new URL("../../", import.meta.url), encoding: "utf8",
    env: { PATH: process.env.PATH, RUNNER_TEMP: temp, ...env },
  })
}

test("planner preflight requires a credential and selects the corresponding transport", t => {
  const check = planner.find(step => step.name === "Check planner credential")
  const evaluate = planner.find(step => step.name === "Run the credentialed planner evaluation")
  for (const [mantle, groq] of [[false, false], [true, false], [false, true], [true, true]]) {
    const result = execute(t, check.run, { PLANNER_EVAL_MANTLE_API_KEY: String(mantle), GROQ_API_KEY: String(groq) })
    assert.equal(result.status, mantle || groq ? 0 : 1, result.stderr)
    if (!mantle && !groq) {
      assert.match(result.stdout, /PLANNER_EVAL_MANTLE_API_KEY_OR_GROQ_API_KEY/)
      continue
    }
    const run = execute(t, 'npm() { echo "$FINNOR_LLM_TRANSPORT/$LLM_PROVIDER_PLANNING/$LLM_PROVIDER_REPAIR"; }\n' + evaluate.run,
      { FINNOR_BEDROCK_MANTLE_API_KEY: mantle ? "fixture" : "", GROQ_API_KEY: groq ? "fixture" : "" })
    assert.equal(run.status, 0, run.stderr)
    assert.equal(run.stdout.trim(), mantle ? "bedrock-mantle//" : "/groq/groq")
  }
})

test("a missing write fixture still fails staging and leaves only the read probe eligible", t => {
  const fixtures = staging.find(step => step.id === "fixtures")
  const probe = staging.find(step => step.env?.K6_READ_ONLY === "1")
  const full = staging.find(step => step.env?.K6_FIXTURE_DEAL_ID)
  const missing = execute(t, fixtures.run, { K6_STAGING_FIXTURE_DEAL_ID: "true", K6_STAGING_FIXTURE_WORKSTREAM_ID: "false" })
  assert.equal(missing.status, 1)
  assert.match(missing.stdout, /K6_STAGING_FIXTURE_WORKSTREAM_ID/)
  assert.equal(fixtures["continue-on-error"], undefined)
  assert.equal(probe.if, "failure() && steps.fixtures.outcome == 'failure'")
  assert.equal(probe.env.K6_FIXTURE_DEAL_ID, undefined)
  assert.equal(full.if, undefined)
  assert.equal(full.env.K6_READ_ONLY, undefined)
})
