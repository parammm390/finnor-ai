// Reproducible research only. Never called by a signed request or a worker.
import { createHash, randomInt } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { reviewFulfillment, searchFulfillment, SEARCH_LIMIT } from "../../packages/orchestration/src/fulfillment-discovery";
import { evaluate, optimum } from "./oracle";
import { worlds } from "./worlds";

const modes = ["solo", "isolated", "manager", "peer"] as const;
const budgets = [64, SEARCH_LIMIT] as const;
const seed = process.argv[2] ? Number(process.argv[2]) : randomInt(2 ** 32);
const count = process.argv[3] ? Number(process.argv[3]) : 300;
if (!Number.isInteger(seed) || seed < 0 || seed >= 2 ** 32 ||
    !Number.isInteger(count) || count < 1 || count > 2000) throw Error("Expected uint32 seed and 1..2000 cases");

const files = ["../../packages/orchestration/src/fulfillment-discovery.ts", "../../packages/shared-types/src/fulfillment-discovery.ts",
  "./worlds.ts", "./oracle.ts", "./run.ts"];
const sources = Object.fromEntries(files.map(name =>
  [name, createHash("sha256").update(readFileSync(new URL(name, import.meta.url))).digest("hex")]));
console.error(JSON.stringify({seed, count, sources}));

function run(world: ReturnType<typeof worlds>[number]) {
  // The candidate only receives the dated records and the pre-sale funding
  // cap. No case ID, family, generator seed or evaluation label.
  const { id, family, facts, cashCents } = world;
  const product = reviewFulfillment(structuredClone(facts), cashCents);
  const trials = budgets.flatMap(budget => modes.map(mode =>
    ({ mode, budget, ...searchFulfillment(structuredClone(facts), cashCents, mode, budget) })));
  const target = optimum(facts, cashCents);
  const unsplit = optimum({ ...facts, requests: facts.requests.map(r => ({...r, splitAllowed:false})) }, cashCents);
  for (const r of [...trials, product]) {
    const value = evaluate(facts, cashCents, r.plan);
    if (value !== r.contributionCents || value > target || (r.exhaustive && value !== target))
      throw Error("Invalid plan, forecast or proof in case " + id);
    if (r.revenueCents - r.costCents !== value || r.costCents > cashCents)
      throw Error("Invalid costs in case " + id);
  }
  if (product.executionAuthorityGranted || product.verifiedProfit !== null || product.verifiedCash !== null ||
      (product.singleSourceCents !== null && product.singleSourceCents !== unsplit))
    throw Error("Invalid review in case " + id);
  return { id, family, target, unsplit, facts, cashCents, product, trials };
}

const rows = worlds(seed, count).map(run);
if (rows.length !== count || new Set(rows.map(r => r.id)).size !== count) throw Error("Case population changed");
const paired = budgets.map(budget => {
  const pairedRows = rows.map(({trials, target}) => {
    const get = (mode: typeof modes[number]) => trials.find(t => t.mode === mode && t.budget === budget)!;
    return { get, target, delta: get("peer").contributionCents - get("manager").contributionCents };
  });
  return {
    budget, peerBetter: pairedRows.filter(r => r.delta > 0).length,
    managerBetter: pairedRows.filter(r => r.delta < 0).length, tied: pairedRows.filter(r => r.delta === 0).length,
    byMode: modes.map(mode => {
      const values = pairedRows.map(r => ({ ...r.get(mode), regret: r.target - r.get(mode).contributionCents }));
      return { mode, optimal: values.filter(t => !t.regret).length, proved: values.filter(t => t.exhaustive).length,
        regretCents: values.reduce((n,t) => n + t.regret, 0), steps: values.reduce((n,t) => n + t.steps, 0),
        deliveries: values.reduce((n,t) => n + t.deliveries, 0) };
    }),
  };
});
const summary = {
  seed, count, positive: rows.filter(r => r.target > 0).length, noGain: rows.filter(r => !r.target).length,
  found: rows.filter(r => r.product.contributionCents > 0).length,
  splitImproves: rows.filter(r => r.target > r.unsplit).length,
  falseGains: rows.filter(r => !r.target && r.product.contributionCents > 0).length,
  productOptimal: rows.filter(r => r.target === r.product.contributionCents).length,
  productCertified: rows.filter(r => r.product.exhaustive).length,
  paired,
};
if (process.argv[4]) writeFileSync(process.argv[4],JSON.stringify({ sources, summary, rows }) + "\n", {flag:"wx",mode:0o600});
console.log(JSON.stringify(summary, null, 2));
