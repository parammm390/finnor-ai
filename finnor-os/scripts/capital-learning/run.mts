/** Pass the unzipped French 10 Industry Portfolios monthly file. Only
 * aggregate scores are published. This tape contains no private deals. */
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { replay, type Episode } from "../../packages/private-equity/src/capital-learning/replay.ts";
import { strict as assert } from "node:assert";

const source = readFileSync(process.argv[2]!);
const start = source.toString("latin1").split("Average Value Weighted Returns -- Monthly")[1];
assert(start, "Expected value-weighted monthly returns");
const lines = start.trim().split(/\r?\n/);
const names = lines.shift()!.split(",").slice(1).map(x => x.trim());
assert.equal(names.join(","), "NoDur,Durbl,Manuf,Enrgy,HiTec,Telcm,Shops,Hlth,Utils,Other");
const returns: number[][] = [], historical: Episode[] = [];
for (const line of lines) {
  if (!line.trim()) break;
  const [date, ...fields] = line.split(",").map(x => x.trim());
  assert(date && /^\d{6}$/.test(date) && fields.length === 10);
  if (date > "202512") break;
  const month = Number(date.slice(0,4))*12 + Number(date.slice(4))-1;
  assert.equal(month, 1926*12 + 6 + returns.length);
  // A lagged, fixed 12-to-2 month momentum rule selects one sector.
  // No current-month return is parsed before the choice is frozen.
  const prior = returns.slice(-12,-1);
  const growth = names.map((_,j) => prior.reduce((v,r) => v*(1+r[j]!/10_000),1));
  const selected = growth.indexOf(Math.max(...growth));
  const market = growth.reduce((a,b) => a+b,0)/10 - 1;
  const regime = market < -0.1 ? "stress" : market < 0 ? "contraction" : market > 0.1 ? "expansion" : "transition";
  const p = growth[selected]! > 1 ? 0.55 : 0.45;
  const r = fields.map(x => { assert(/^-?\d+\.\d{2}$/.test(x)); return Math.round(Number(x)*100); });
  assert(r.every(x => x !== -9999 && x >= -10000), "Missing observation");
  // Month end is the optimistic release convention. Also rerun with one
  // additional month of latency. Neither convention recovers vintage data.
  const lastDay = new Date(Date.UTC(Math.floor(month/12),month%12+1,0)).getUTCDate();
  if (returns.length >= 12) historical.push({ id: date, at: date+"01", risk: names[selected]!, regime, p,
    result: { known: date+String(lastDay), marginBps: r[selected]! - Math.round(r.reduce((a,b) => a+b,0)/10) } });
  returns.push(r);
}
assert.equal(historical.length, 1182);
// Deliberate reversal, delayed labels and a return to the original regime.
// This fixture checks behavior only. No synthetic currency is created.
const controlled = Array.from({ length: 480 }, (_,i) => {
  const reverse = i >= 160 && i < 320;
  const hit = (i%5 !== 0) !== reverse;
  return { id: String(i), at: String(1000+i), p: 0.8, risk: "execution", regime: reverse ? "stress" : "expansion",
    result: { known: String(1003+i), marginBps: hit ? 1 : -1 } };
});
const delayed = historical.map((r,i) => ({...r,result:{
  known:historical[i+1]?.result?.known ?? "20260131",marginBps:r.result!.marginBps,
}}));
console.log(JSON.stringify({ sourceSha256: createHash("sha256").update(source).digest("hex"),
  historical: replay(historical), delayed: replay(delayed), controlled: replay(controlled), shadow: null, live: null }));
