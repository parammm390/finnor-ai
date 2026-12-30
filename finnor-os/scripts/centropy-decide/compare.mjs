// Run from finnor-os with node --import=tsx scripts/centropy-decide/compare.mjs [seed].
// Only synthetic terms reach the independent Rust executable.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomInt } from "node:crypto";
import { strict as assert } from "node:assert";
import fc from "fast-check";

const load = createRequire(import.meta.url);
const { allocateInvestigations, opportunityTerms } = load("../../packages/orchestration/src/mission-allocation.ts");
const { decimal } = load("../../packages/orchestration/src/mandate-intake.ts");
const seed = process.argv[2] === undefined ? randomInt(2**31) : Number(process.argv[2]);
assert(Number.isSafeInteger(seed));
console.log(JSON.stringify({ seed }));
const workspace = mkdtempSync(join(tmpdir(),"decide-shadow-"));
const binary = join(workspace,"shadow");
const scale = 1000000000001n;
const key = i => "offer" + String(i).padStart(2,"0");
const mask = ids => ids.reduce((m,i) => m | 1 << i,0);
const now = new Date("2030-01-01T00:00:00Z");
const mandate = { grant: { controllerDeadline: new Date(+now+3600000).toISOString() } };
const item = fc.record({ cash: fc.nat(20), value: fc.integer({min:-12,max:30}), group: fc.nat(5), dependency: fc.nat(16) });
const portfolios = fc.sample(fc.array(item, { minLength:1, maxLength:16 }), {seed,numRuns:100});
const cases = [];
for (const [i,items] of portfolios.entries()) {
  for (const kind of ["separable","limited","linked"]) {
    const cap = items.reduce((n,o) => n+o.cash,0);
    const budget = BigInt(kind === "limited" ? Math.floor(cap/2) : cap)*scale;
    const linked = kind === "linked";
    const rows = items.map((o,j) => {
      const requires = linked && j%3 === 0 ? [o.dependency] : [];
      const peers = items.flatMap((v,k) => linked && j!==k && v.group===o.group ? [k] : []);
      const exclusion = mask(requires.includes(j) ? [...peers,j] : peers);
      const cost = BigInt(o.cash)*scale, net = BigInt(o.value)*scale;
      const proposal = { key: "record/"+key(j), exposure: key(linked ? o.group : j),
        projectedNet: decimal(net), cashRequired: decimal(cost), objections: [],
        ...opportunityTerms({ requires: requires.map(key) }) };
      return { proposal, terms: [net,cost,exclusion,mask(requires)].join(",") };
    });
    cases.push({i,kind,budget,rows});
  }
}
function run(bin,args,options={}) {
  const p = spawnSync(bin,args,{encoding:"utf8",timeout:120000,...options});
  if (p.status !== 0) throw p.error ?? Error(p.stderr || "Native command failed");
  return p.stdout;
}
const summary = {};
function timing(name,ms) { (summary[name] ??= []).push(ms); }
try {
  run("rustc",["--edition=2021","-O","-C","overflow-checks=yes","-Dwarnings",fileURLToPath(new URL("./shadow.rs",import.meta.url)),"-o",binary]);
  const started = performance.now();
  const input = cases.map(c=>[c.budget,...c.rows.map(r=>r.terms)].join(" ")).join("\n")+"\n";
  const answers = run(binary,[],{ input }).trim().split("\n");
  const nativeBatchMs = performance.now()-started;
  assert.equal(answers.length,cases.length);
  let productMs=0;
  for (const [index,c] of cases.entries()) {
    const [ns,selected,value,...sensitivity] = answers[index].split(" ");
    const proposals = c.rows.map(v=>v.proposal);
    const before = performance.now();
    const out = allocateInvestigations(proposals,c.budget,mandate,now,null);
    const elapsed = performance.now()-before;
    productMs+=elapsed;
    timing(c.kind+".ts",elapsed);
    timing(c.kind+".rs",Number(ns)/1e6);
    const label = "seed "+seed+" portfolio "+c.i+" "+c.kind;
    assert.equal(out.best.toString(),value,label);
    assert.deepEqual(out.selected,proposals.filter((_,i)=>Number(selected)&1<<i).map(p=>p.key),label);
    assert.equal(sensitivity.length,proposals.length,label);
    for (const [i,p] of proposals.entries()) {
      const [alt,net,forced] = sensitivity[i].split(",");
      assert.equal(out.including.get(p)?.toString() ?? "-",forced,label);
      if (Number(selected)&1<<i) {
        assert.equal(mask(p.allocation.alternative),Number(alt),label);
        assert.equal(p.allocation.alternativeNet,decimal(BigInt(net)),label);
        assert.equal(p.allocation.foregoneNet,decimal(out.best-BigInt(net)),label);
      } else assert.equal(p.allocation,undefined,label);
    }
  }
  const timings = Object.fromEntries(Object.entries(summary).map(([k,v]) => {
    v.sort((a,b)=>a-b);
    const middle = (v.length-1)/2;
    return [k,{ medianMs:(v[Math.floor(middle)]+v[Math.ceil(middle)])/2,p95Ms:v[Math.ceil(v.length*0.95)-1] }];
  }));
  console.log(JSON.stringify({ portfolios:cases.length, nativeBatchMs, productMs, timings }));
} finally {
  rmSync(workspace,{recursive:true,force:true});
}
