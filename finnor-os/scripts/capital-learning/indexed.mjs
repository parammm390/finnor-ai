// Shadow-only candidate. The parent releases one set of features at a time.
// No raw source, IDs, clock, reward for the current action, or scorer.
import { createInterface } from "node:readline";
const buckets = new Map(), available = new Map();
const keys = ([p, regime, risk]) => {
  const bin = Math.min(4, Math.floor(p * 5));
  return ["*", JSON.stringify([bin]), JSON.stringify([bin,regime]), JSON.stringify([bin,regime,risk])];
};
function update([position, features, label], direction) {
  if (direction === 1) available.set(position,[position,features,label]);
  else available.delete(position);
  for (const key of keys(features)) {
    const [n,w] = buckets.get(key) ?? [0,0];
    if (n+direction === 0) buckets.delete(key);
    else buckets.set(key,[n+direction,w+direction*label]);
  }
}
let index = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const { current, releases, restart } = JSON.parse(line);
  if (restart) { buckets.clear(); available.clear(); index = 0; }
  if (available.has(index-257)) update(available.get(index-257),-1);
  for (const row of releases) update(row,1);
  if (available.size > 256 || buckets.size > 1024) throw Error("memory limit");
  const p = current[0];
  const [B,withoutRegimeAndRisk,withoutRisk,C] = keys(current).map(key => {
    const [n,w] = buckets.get(key) ?? [0,0];
    return (p*8+w)/(n+8);
  });
  const recent = [...available.keys()].sort((a,b) => b-a).slice(0,24);
  const D = (recent.reduce((n,i) => n+available.get(i)[2], 0)+1)/(recent.length+2);
  process.stdout.write(JSON.stringify({A:p,B,C,D,withoutRisk,withoutRegimeAndRisk})+"\n");
  index++;
}
