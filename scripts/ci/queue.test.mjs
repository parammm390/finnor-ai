import assert from "node:assert/strict"
import {test} from "node:test"
import {expected,checks,validate} from "./queue.mjs"

const env = { GITHUB_RUN_ID:"10", GITHUB_RUN_ATTEMPT:"1", GITHUB_EVENT_NAME:"merge_group", GITHUB_SHA:"a".repeat(40) }
const event = {action:"checks_requested", merge_group:{base_ref:"refs/heads/main", head_sha:env.GITHUB_SHA}}
const needs = Object.fromEntries(["arm","backend","frontend","isolated","live","owners","readiness","replay","security"].map(k=>[k,{result:"success"}]))
const jobs = [...expected,"required-pr-verdict"].map((name,id)=>({
  id, name, run_id:10, run_attempt:1, head_sha:env.GITHUB_SHA,
  status:name==="required-pr-verdict"?"in_progress":"completed",conclusion:"success",
  steps:(checks[name]??[]).map(name=>({name,conclusion:"success"})),
}))
const grade = (rows,overrides={})=>validate([{jobs:rows,total_count:rows.length}],needs,event,{...env,...overrides})

test("accept one complete group for this SHA only",()=>{
  assert.equal(grade(jobs),52)
  assert.throws(()=>grade(jobs,{GITHUB_RUN_ATTEMPT:"2"}))
  assert.throws(()=>grade(jobs,{GITHUB_SHA:"b".repeat(40)}))
  assert.throws(()=>grade([...jobs,jobs[0]]))
  assert.throws(()=>grade(jobs,{GITHUB_RUN_ID:"wrong"}))
})
test("every omitted job, skipped check and failed matrix member blocks admission",()=>{
  for (const row of jobs.slice(0,-1)) {
    assert.throws(()=>grade(jobs.filter(j=>j!==row)))
    for(const conclusion of ["failure","cancelled","skipped","timed_out","neutral"]) {
      assert.throws(()=>grade(jobs.map(j=>j===row?{...j,conclusion}:j)))
    }
    for(const step of row.steps) {
      step.conclusion="skipped"
      assert.throws(()=>grade(jobs))
      step.conclusion="success"
    }
  }
})
