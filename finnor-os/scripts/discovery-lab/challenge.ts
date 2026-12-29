// Independently replay a proposed negotiation and both of its single-term
// alternatives. The candidate never sees any of the evaluator's scores.
import { randomInt, createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { worlds } from "./worlds";
import { investigate } from "./frontier";
import { optimum, evaluate } from "./oracle";
import type { FulfillmentFacts } from "../../packages/shared-types/src/fulfillment-discovery";

const seed = process.argv[2] ? Number(process.argv[2]) : randomInt(2 ** 32);
const count = process.argv[3] ? Number(process.argv[3]) : 120;
if (!Number.isInteger(seed) || seed < 0 || seed >= 2 ** 32 ||
    !Number.isInteger(count) || count < 1 || count > 1000) throw Error("Expected uint32 seed and 1..1000 cases");

const files = ["../../packages/orchestration/src/fulfillment-discovery.ts", "../../packages/shared-types/src/fulfillment-discovery.ts",
  "./worlds.ts", "./oracle.ts", "./frontier.ts", "./challenge.ts"];
const sources = Object.fromEntries(files.map(name =>
  [name, createHash("sha256").update(readFileSync(new URL(name, import.meta.url))).digest("hex")]));
console.error(JSON.stringify({seed, count, sources}));
function replay(original: FulfillmentFacts, changes: string[]) {
  const facts = structuredClone(original);
  for (const label of changes) {
    const q = facts.requests.find(o => label === o.id + " accepts split delivery");
    const lane = facts.lanes.find(l => label === l.id + " offers one more freight slot");
    if (q && !q.splitAllowed && q.units > 1) q.splitAllowed = true;
    else if (lane && lane.capacity < 30) lane.capacity++;
    else throw Error("Proposed a nonexistent or duplicate change");
  }
  return facts;
}

const rows = worlds(seed, count).map(({ id, family, facts, cashCents }) => {
  const report = investigate(structuredClone(facts), cashCents);
  const before = optimum(facts, cashCents);
  const row = { id, family, facts, cashCents, before, report };
  if (!report.best) return { ...row, after: null, singles: null };
  const { changes, gainCents, maxFeeCents, onlyTogether, plan } = report.best;
  const alt = replay(facts, changes);
  const after = optimum(alt, cashCents);
  const singles = changes.map(c => optimum(replay(facts,[c]),cashCents));
  const revenue = plan.reduce((sum,line) =>
    sum + line.units * facts.requests.find(q => q.id === line.requestId)!.unitPriceCents, 0);
  if (!report.permitsComparison || ![1,2].includes(changes.length) || gainCents <= 0 ||
      after - before !== gainCents || evaluate(alt,cashCents,plan) !== after ||
      maxFeeCents !== Math.min(gainCents-1,cashCents - (revenue - after)) ||
      evaluate(alt, cashCents - maxFeeCents, plan) - maxFeeCents <= before ||
      (onlyTogether && !(singles.length === 2 && singles.every(n => n === before))))
    throw Error("Unsupported opportunity, interaction or fee claim in case " + id);
  return { ...row, after, singles };
});
const summary = {
  seed, count,
  comparisons: rows.reduce((sum,r) => sum + r.report.tested, 0),
  incompleteBooks: rows.filter(({report:r}) => !r.permitsComparison || r.unfinished || r.tested < r.possible).length,
  verifiedProposals: rows.filter(r => r.after !== null).length,
  onlyTogether: rows.filter(r => r.report.best?.onlyTogether).length,
  fromZero: rows.filter(r => !r.before && r.after !== null).length,
};
if (process.argv[4]) writeFileSync(process.argv[4], JSON.stringify({sources, summary, rows}) + "\n",{flag:"wx",mode:0o600});
console.log(JSON.stringify(summary, null, 2));
