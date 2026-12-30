// Second scorer. The numerical reviewer receives no method name, CIK, case
// identifier, timing or model. Randomize presentation independently by case.
// This is an implementation check, never an independent human endorsement.
import { strict as assert } from "node:assert";
import { createHash, randomInt } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
const read = path => JSON.parse(readFileSync(join(dir, path), "utf8"));
const hash = path => createHash("sha256").update(readFileSync(join(dir, path))).digest("hex");
const cuts = JSON.parse(readFileSync(new URL("./cuts.json", import.meta.url)));
for (const [path, pin] of Object.entries(cuts)) assert.equal(hash(path), pin);

function review(pair, negative) {
  return pair.map(p => {
    assert(Number.isFinite(p) && 0 <= p && p <= 1);
    // Optimize expected penalty under this forecast independently of the event.
    const escalate = (1 - p) <= 4 * p;
    return {
      cell: negative ? (escalate ? 0 : 1) : (escalate ? 2 : 3),
      loss: negative ? (1 - p) ** 2 : p ** 2,
      penalty: negative ? (escalate ? 0 : 4) : Number(escalate),
    };
  });
}

const seen = new Set();
const results = [];
const regressions = ["cohort,case,negativeCash,candidate,comparator,penaltyDelta,squaredErrorDelta"];
for (const [year, prefix] of [[2016, null], [2018, ""], [2022, "followup-"], [2024, "parity-"]]) {
  const custody = read(year + "-custody.json");
  for (const { cik } of Object.values(custody)) {
    assert(!seen.has(cik), "Repeated CIK");
    seen.add(cik);
  }
  if (prefix === null) continue;
  const report = read(prefix + "report.json");
  const seal = prefix ? prefix + "lock.json" : "locked.json";
  assert.equal(hash(seal), report.predictionLock);
  for (const [path, pin] of Object.entries(read(seal).files)) assert.equal(hash(path), pin);
  const labels = read(year + "-outcomes.json");
  const rows = ["candidate", "baseline"].map(arm => {
    const data = read(prefix + arm + ".json");
    const indexed = new Map(data.map(row => [row.case, row]));
    assert.equal(data.length, indexed.size);
    assert.deepEqual([...indexed.keys()].sort(), Object.keys(custody).sort());
    return indexed;
  });
  const sums = rows.map(() => ({ cells: [0, 0, 0, 0], penalty: 0, loss: 0 }));
  const worse = [], better = [];
  let matched = 0, bridges = 0, worseLoss = 0;
  for (const {case: id, facts} of read(year + "-inputs.json")) {
    const [a, b] = rows.map(map => map.get(id));
    if (year === 2018) {
      for (const row of [a, b]) {
        assert.equal(BigInt(row.cashGap) + BigInt(facts.operatingCash), BigInt(facts.netIncome));
        assert.equal(BigInt(row.wc) + BigInt(facts.currentLiabilities), BigInt(facts.currentAssets));
      }
      bridges += 2;
    }
    if (!labels[id]) continue;
    matched++;
    const event = BigInt(labels[id].cash) < 0n;
    const flip = randomInt(2);
    const grades = review(flip ? [b.p, a.p] : [a.p, b.p], event);
    if (flip) grades.reverse();
    grades.forEach(({cell, penalty, loss}, i) => {
      sums[i].cells[cell]++;
      sums[i].penalty += penalty;
      sums[i].loss += loss;
    });
    const cost = grades[0].penalty - grades[1].penalty;
    const error = grades[0].loss - grades[1].loss;
    if (cost > 0) worse.push(id);
    if (cost < 0) better.push(id);
    if (error > 0) worseLoss++;
    if (cost > 0 || error > 0) regressions.push([year, id, Number(event), a.p, b.p, cost, error].join(","));
  }
  assert.equal(matched, report.observed);
  assert.deepEqual(worse.sort(), report.worseDecisions);
  assert.deepEqual(better.sort(), report.betterDecisions);
  assert.equal(worseLoss, report.worseSquaredErrorCount);
  [report.candidate, report.comparator].forEach((r, i) => {
    assert(Math.abs(r.brier - sums[i].loss / matched) < 1e-12);
    assert.equal(r.regretUnits, sums[i].penalty);
    assert.deepEqual(r.classificationTP_FN_FP_TN, sums[i].cells);
    assert.equal(r.late.length, 0);
  });
  results.push({year, matched, bridges, worseDecisions: worse.length, worseLoss, sums});
}
writeFileSync(join(dir, "audit.json"), JSON.stringify(results, null, 2) + "\n");
writeFileSync(join(dir, "regressions.csv"), regressions.join("\n") + "\n");
console.log("Masked numerical score checks passed", results.map(r => r.matched));
