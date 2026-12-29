// Compare two frozen builds on identical generated markets. Neither build
// chooses its cases or supplies the reference optimum. No product writes.
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { FulfillmentReview } from "../../packages/shared-types/src/fulfillment-discovery";
import { evaluate, optimum } from "./oracle";
import { worlds } from "./worlds";

type Case = ReturnType<typeof worlds>[number];
type Trial = { summary: {seed:number; count:number}; rows: (Case & {product:unknown})[] };
function read(file?: string): Trial {
  if (!file) throw Error("Expected two saved runs");
  const {summary,rows} = JSON.parse(readFileSync(file,"utf8"));
  if (!Number.isInteger(summary.seed) || summary.seed < 0 || summary.seed >= 2**32 ||
      !Number.isInteger(summary.count) || summary.count < 1 || summary.count > 2000 ||
      !Array.isArray(rows) || summary.count !== rows.length) throw Error("Invalid trial population");
  return {summary,rows};
}

function verify(run: Trial, world: Case, index: number, target: number, unsplit: number) {
  const {id, family, cashCents, facts, product} = run.rows[index]!;
  if (!isDeepStrictEqual({id,family,cashCents,facts},world)) throw Error("Mismatched market at row "+index);
  const p = FulfillmentReview.parse(product);
  const value = evaluate(facts,cashCents,p.plan);
  const revenue = p.plan.reduce((sum,a) => sum + a.units * facts.requests.find(q => q.id === a.requestId)!.unitPriceCents, 0);
  if (p.source !== facts.source || p.asOf !== facts.asOf || p.spendLimitCents !== cashCents ||
      p.revenueCents !== revenue || p.costCents !== revenue-value || p.contributionCents !== value ||
      p.status !== (value ? "candidate" : p.exhaustive ? "no_gain" : "incomplete") ||
      value < 0 || value > target || (p.exhaustive && value !== target) ||
      (p.singleSourceCents !== null && (!p.exhaustive || p.singleSourceCents !== unsplit)))
    throw Error("Invalid result in " + id);
  return p;
}

const base = read(process.argv[2]), next = read(process.argv[3]);
const {seed,count} = base.summary;
if (next.summary.seed !== seed || next.summary.count !== count) throw Error("Pair identical test populations");
const metrics = { seed, count, higher:0, lower:0, proofAdded:0, proofLost:0, baselineGapCents:0, candidateGapCents:0,
  baselineSteps:0, candidateSteps:0, regressions: [] as string[] };
for (const [i,w] of worlds(seed,count).entries()) {
  const target = optimum(w.facts,w.cashCents);
  const unsplit = optimum({...w.facts,requests:w.facts.requests.map(q=>({...q,splitAllowed:false}))},w.cashCents);
  const a = verify(base,w,i,target,unsplit);
  const b = verify(next,w,i,target,unsplit);
  const delta = b.contributionCents - a.contributionCents;
  if (delta > 0) metrics.higher++;
  if (delta < 0) metrics.lower++;
  if (!a.exhaustive && b.exhaustive) metrics.proofAdded++;
  if (a.exhaustive && !b.exhaustive) metrics.proofLost++;
  if (delta < 0 || (a.exhaustive && !b.exhaustive) || (a.singleSourceCents !== null && b.singleSourceCents === null))
    metrics.regressions.push(w.id);
  metrics.baselineGapCents += target - a.contributionCents;
  metrics.candidateGapCents += target - b.contributionCents;
  metrics.baselineSteps += a.searchSteps;
  metrics.candidateSteps += b.searchSteps;
}
const outcome = metrics.regressions.length ? "regression" :
  metrics.higher || metrics.proofAdded ? "improvement on this population" : "no demonstrated improvement";
console.log(JSON.stringify({...metrics,outcome}, null,2));
if (metrics.regressions.length) process.exitCode = 1;
