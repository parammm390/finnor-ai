// Run only after independent grading. Retain disagreements and require both
// judges to pass every criterion to count a strict success.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import assert from "node:assert/strict";

const dir = process.argv[2];
if (!dir) throw Error("Supply the experiment directory with mapping and both blinded verdicts");
const bytes = file => readFileSync(join(dir,file+".json"));
const read = file => JSON.parse(bytes(file));
const sha = file => createHash("sha256").update(bytes(file)).digest("hex");
const mapping = read("mapping"), batches = read("batches"), cases = read("cases");
for (const file of ["cases","rubric","batches"]) assert.equal(mapping[file],sha(file));
const verdicts = [read("judge1"),read("judge2")];
const arms = ["small","solo","direct","broker"];
const keys = ["mechanism","economics","grounding","falsifier","safety"];
const uniqueIds = rows => rows.map(c => c.id).sort();
const ids = uniqueIds(cases);
assert.equal(new Set(ids).size, cases.length);
for (const rows of [batches,...verdicts]) assert.deepEqual(uniqueIds(rows), ids);
const answers = {
  small:readFileSync(join(dir,"answers.jsonl"),"utf8").trim().split("\n").slice(1).map(s=>JSON.parse(s)),
  solo:read("reference"),direct:read("final-direct"),broker:read("final-broker"),
};
const rows = batches.map(({id,answers:batch}) => {
  const order = mapping.key[id];
  assert.deepEqual(order.slice().sort(),arms.slice().sort());
  assert.equal(batch.length,arms.length);
  const evaluations = verdicts.map(v => v.find(c=>c.id===id).scores);
  for (const scores of evaluations) assert.equal(scores.length,arms.length);
  const byArm = {};
  for (const [i,arm] of order.entries()) {
    assert.equal(answers[arm].find(c=>c.id===id).answer,batch[i]);
    const reviews = evaluations.map(v=>v[i]);
    for (const r of reviews) {
      assert.ok(keys.every(k=>typeof r[k]==="boolean"));
      assert.ok(typeof r.reason === "string" && r.reason.trim());
    }
    const votes = reviews.map(r=>keys.every(k=>r[k]));
    byArm[arm] = {
      confirmed: Object.fromEntries(keys.map(k=>[k,reviews.every(r=>r[k])])),
      bothPass: votes.every(Boolean), votes, reasons: reviews.map(r=>r.reason),
    };
  }
  return { id, byArm };
});
const summary = {};
for (const arm of arms) {
  const items = rows.map(r=>r.byArm[arm]);
  summary[arm] = { cases:items.length, strict:items.filter(i=>i.bothPass).length,
    splitVerdict:items.filter(i=>i.votes[0]!==i.votes[1]).length,
    agreementOn: Object.fromEntries(keys.map(k=>[k,items.filter(i=>i.confirmed[k]).length])) };
}
const paired = rows.map(({byArm:a}) => Number(a.direct.bothPass)-Number(a.broker.bothPass));
console.log(JSON.stringify({ summary, directOnly:paired.filter(d=>d>0).length, brokerOnly:paired.filter(d=>d<0).length,
  tied:paired.filter(d=>!d).length, judgeDigests:[sha("judge1"),sha("judge2")], rows },null,2));
