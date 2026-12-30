import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

export const {names:expected,checks} = JSON.parse(readFileSync(new URL("./required-jobs.json",import.meta.url)))
const administrative = new Set([
  "Queue owners / Verify integrated source contracts / Z4 setup - Build locked proof binaries",
])
export function validate(pages, results, event, env) {
  assert.equal(env.GITHUB_EVENT_NAME,"merge_group")
  assert.equal(event.action,"checks_requested")
  assert.equal(event.merge_group.base_ref,"refs/heads/main")
  assert.match(env.GITHUB_SHA,/^[a-f0-9]{40}$/)
  assert.equal(env.GITHUB_SHA,event.merge_group.head_sha)
  assert.equal(env.GITHUB_RUN_ATTEMPT,"1","Require a new merge group after any failed attempt")
  assert.deepEqual(Object.keys(results).sort(),["arm","backend","frontend","isolated","live","owners","readiness","replay","security"])
  for (const [key,job] of Object.entries(results)) assert.equal(job.result,"success",key)
  const jobs = pages.flatMap(p=>p.jobs)
  assert(pages.length && pages.every(p=>p.total_count === jobs.length))
  assert.equal(new Set(jobs.map(j=>j.id)).size,jobs.length)
  const seen = new Set()
  for (const job of jobs) {
    assert.equal(String(job.run_id),env.GITHUB_RUN_ID)
    assert.equal(job.run_attempt,1)
    assert.equal(job.head_sha,env.GITHUB_SHA)
    assert(!seen.has(job.name),job.name)
    seen.add(job.name)
    if (job.name === "required-pr-verdict") {
      assert.equal(job.status,"in_progress")
      continue
    }
    if (administrative.has(job.name) && job.conclusion === "skipped") continue
    assert.equal(job.status,"completed",job.name)
    assert.equal(job.conclusion,"success",job.name)
    const required = checks[job.name]
    assert(required?.length && expected.includes(job.name), "Unregistered job "+job.name)
    for (const name of required) {
      const matches = job.steps.filter(s=>s.name===name)
      assert(matches.length===1 && matches[0].conclusion==="success",job.name+" missing successful "+name)
    }
    assert(!job.steps.some(s=>["failure","cancelled","timed_out"].includes(s.conclusion)),job.name)
  }
  for (const name of [...expected,"required-pr-verdict"]) assert(seen.has(name),"Missing job "+name)
  return expected.length
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const read = file => JSON.parse(readFileSync(file))
  console.log("Verified", validate(read(process.argv[2]),JSON.parse(process.env.RESULTS),read(process.env.GITHUB_EVENT_PATH),process.env),"required jobs")
}
