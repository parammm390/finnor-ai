import { clearReliefCapacity, solveJointRelief } from "../../packages/epistemic-runtime/src/project-z/z3-viability/relief-allocation.ts";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { proposeReliefPolicy } from "../../packages/epistemic-runtime/src/project-z/z3-viability/relief-policy.ts";
import { verifyReliefPolicy, checkReliefBacking, liftReliefWitness } from "../../packages/epistemic-runtime/src/project-z/z3-viability/relief-verification.ts";
import { portfolioWire } from "./held-portfolio-fixture.mjs";

const start = Date.parse("2026-01-01T00:00:00.000Z");
const deliverAt = start + 3600000;
const distance = (a,b) => [...a].filter((c,i) => c !== b[i]).length;
function programme(n,kind,index = 0,k = 1) {
  const sites = Array.from({ length: n }, (_,i) => "site:" + index + ":" + i);
  const pattern = sites.map((_,i) => (i+index)%3 ? "B" : "A").join("");
  const nominations = [];
  // Generate originals via combinations. The checker gets no generator.
  for (const base of [pattern, [...pattern].map(c => c === "A" ? "B" : "A").join("")]) {
    function visit(v,first,left) {
      nominations.push(v);
      for (let i = first; left && i < n; i++)
        visit(v.slice(0,i) + (v[i] === "A" ? "B" : "A") + v.slice(i+1), i+1, left-1);
    }
    visit(base,0,k);
  }
  return { id: "p"+index, sites, pattern, nominations, exceptions:k,
    earlyActor:"buyer"+index, deliveryActor:"operator"+index, delivery:"OBSERVES_OWN_NOMINATION_AND_PLACEMENT",
    release:{kind,recipient:"buyer"+index,rawSite:sites.at(-1),disposition:"guaranteed",availableAt:start,expiresAt:deliverAt} };
}
const book = (...programmes) => ({revision:"cut-1",decideAt:start,deliverAt,deadline:deliverAt,programmes,joint:"CARTESIAN"});
function cut(capacity, held=0) {
  const { paths, ...current } = portfolioWire({periods:1,held,ordinary:true,kinds:["OCCUPANCY"]});
  current.resources[0].availability[1].amount = String(capacity);
  if (held) {
    const prior = current.outstanding[0];
    prior.status = "UNKNOWN_OUTCOME";
    prior.envelopes[0].quantities = ["0","1"];
    prior.envelopes[0].minimumQuantities = ["0","0"];
  }
  return current;
}
const check = (b,c,p=proposeReliefPolicy(b)) => checkReliefBacking(b,p,c,c.resources[0].resourceId,1);
function brute(p) {
  // Independently enumerate every early choice under each observation.
  const groups = new Map();
  for (const x of p.nominations) {
    const key = p.release.availableAt>start ? null : ({none:null, raw:x.at(-1),
      pattern:distance(x,p.pattern)<x.length/2,detail:x})[p.release.kind];
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(x);
  }
  return Math.max(...[...groups.values()].map(xs=>Math.min(...Array.from({length:2**p.sites.length},(_,mask)=>{
    const early = p.sites.map((_,i)=>mask & 2**i ? "A" : "B").join("");
    return Math.max(...xs.map(x=>x.length-distance(x,early)));
  }))));
}
for (const [n,k,expected] of [[7,1,[5,4,1,0,5]], [255,1,[129,128,1,0,129]], [7,2,[6,5,2,0,6]]]) {
  for (const [i,kind] of ["none","raw","pattern","detail","pattern"].entries()) {
    const p = programme(n,kind,1,k);
    if(i===4) p.release.availableAt++;
    if(n===7) assert.equal(brute(p), expected[i]);
    const b = book(p), cap = expected[i], result = check(b,cut(cap));
    assert.equal(result.status,"COVERED");
    assert.equal(result.proof.lowerBound,cap);
    assert.equal(result.proof.worst.units,cap);
    assert.equal(result.proof.histories,p.nominations.length);
    assert.equal(result.witness[0].assignments.filter(x=>x.late==="RELIEF").length,cap);
    if (cap) assert.equal(check(b,cut(cap-1)).status,"INFEASIBLE");
  }
}
const original = book(programme(7,"pattern")), policy = proposeReliefPolicy(original);
const expanded = book(programme(7,"pattern",0,2));
expanded.revision = "cut-2";
assert.equal(verifyReliefPolicy(expanded,policy).status,"UNRESOLVED");
const added = expanded.programmes[0].nominations.filter(x=>!original.programmes[0].nominations.includes(x));
assert.equal(added.length,42);
for(const x of added) {
  const message = distance(x,original.programmes[0].pattern)<=2 ? "first":"second";
  assert.equal(distance(x,policy.assignments[0].freeByMessage.find(a=>a.message===message).free),2);
}
assert.equal(check(expanded,cut(1)).status,"INFEASIBLE");
assert.equal(check(expanded,cut(2)).status,"COVERED");
for(const edit of [p=>p.nominations.pop(),p=>p.nominations[1]=p.nominations[0],p=>p.nominations[1]="AAAAAAA",
  p=>p.release.recipient="other",p=>p.release.availableAt++,p=>p.release.disposition="may_be_silent",p=>p.release.expiresAt=start]){
  const changed=structuredClone(original);edit(changed.programmes[0]);
  assert.notEqual(verifyReliefPolicy(changed,policy).status,"CHECKED");
  assert.notEqual(verifyReliefPolicy(changed,{...policy,sourceDigest:proposeReliefPolicy(changed).sourceDigest}).status,"CHECKED");
}
const silent = structuredClone(original);
silent.programmes[0].release.disposition="may_be_silent";
assert.equal(check(silent,cut(1)).status,"INFEASIBLE");
const hindsight = structuredClone(policy);
hindsight.assignments[0].freeByMessage.push({message:"first",free:"AAAAAAA"});
assert.equal(verifyReliefPolicy(original,hindsight).status,"UNRESOLVED");
const expired = cut(1);
expired.resources[0].validUntil = new Date(deliverAt).toISOString();
assert.equal(check(original,expired).status,"UNRESOLVED");
assert.equal(check(original,cut(1,1)).status,"INFEASIBLE");
const pair=book(programme(7,"pattern"),programme(7,"pattern",1));
assert.equal(check(pair,cut(1)).status,"INFEASIBLE");
const collision=structuredClone(pair);
collision.programmes[0].sites[0]=collision.programmes[1].sites[0];
assert.equal(check(collision,cut(5)).status,"UNSUPPORTED");
pair.joint={tuples:Array.from({length:16},(_,i)=>[i,0]).concat(Array.from({length:15},(_,i)=>[0,i+1]))};
const coupled = check(pair,cut(1));
assert.equal(coupled.status,"COVERED");
assert(coupled.proof.minimumProved);
assert.equal(coupled.proof.worst.units,1);
assert(pair.joint.tuples.some(row=>row.every((v,i)=>v===coupled.proof.worst.local[i].history)));
pair.joint.tuples.push([1,1]);
assert.equal(check(pair,cut(1)).status,"UNRESOLVED");
assert.equal(check(pair,cut(2)).proof.worst.units,2);
pair.joint.tuples.shift();
pair.joint.tuples.pop();
pair.joint.tuples.pop();
assert.equal(check(pair,cut(1)).status,"UNRESOLVED");
const negative = cut(2), r=negative.resources[0];
r.covenants=[{id:"minimum",terms:[{resourceId:r.resourceId,coefficient:"-1",coefficientUnit:r.unit+"/"+r.unit}],
  maximum:"0",safetyMargin:"1",unit:r.unit,periods:[1],rightsRef:r.rightsRef,sourceRef:r.sourceRef,basis:"CANONICAL_RESOURCE_USAGE"}];
const lower=check(original,negative);
assert.equal(lower.status,"UNRESOLVED");
assert.equal(lower.failure.scenarioId,"minimum-relief");
assert.equal(lower.failure.margin,"-1");
assert.equal(liftReliefWitness(original,policy,lower.proof.best)[0].assignments.filter(j=>j.late==="RELIEF").length,0);
const many = book(...Array.from({length:128},(_,i)=>programme(255,"pattern",i)));
const from=performance.now();
const result=check(many,cut(128));
const elapsed=performance.now()-from;
assert.equal(result.status,"COVERED");
assert.equal(result.proof.histories,65536);
assert.equal(result.proof.lowerBound,128);
assert.equal(result.witness.flatMap(p=>p.assignments).filter(x=>x.late==="RELIEF").length,128);
assert.equal(check(many,cut(128,1)).status,"INFEASIBLE");
console.log(JSON.stringify({sites:[7,255],newCounterexamples:added.length,programmes:128,originals:result.proof.histories,
  productProofMilliseconds:elapsed,qualification:"LOCAL_SYNTHETIC_ONLY"}));

const claims = b => b.programmes.map((p,i)=>({ programme:p.id, value:String(i+1), required:false }));
const clear = (b,c,offers=claims(b))=>clearReliefCapacity(b,offers,c,c.resources[0].resourceId,1);
const retained = clear(many,cut(128,1));
assert.equal(retained.status,"CHECKED");
assert.equal(retained.accepted.length,127);
assert.equal(retained.coverage.proof.worst.units,127);
assert.deepEqual(retained.displaced,[{programme:"p0",value:"1",required:false,relief:1,shortfall:1,date:deliverAt}]);
assert.deepEqual(retained.marginal,{date:deliverAt,additionalProgrammes:1,changeInPlanningValue:"1"});
assert.equal(clear(pair,cut(3)).status,"UNSUPPORTED");
assert.equal(clear(original,negative).status,"UNSUPPORTED");
const mixed=book(programme(7,"raw"),programme(7,"pattern",1),programme(7,"pattern",2),programme(7,"detail",3));
const bids=claims(mixed);
bids[0].value="9007199254740995";
for (let available=0;available<=7;available++) {
  const out=clear(mixed,cut(available),bids);
  const oracle=Array.from({length:16},(_,mask)=>bids.filter((_,i)=>mask & (1<<i)))
    .filter(xs=>xs.reduce((v,x)=>v+brute(mixed.programmes[bids.indexOf(x)]),0)<=available)
    .map(xs=>({count:xs.length,value:xs.reduce((sum,c)=>sum+BigInt(c.value),0n)}))
    .sort((a,b)=>b.count-a.count||(b.value>a.value?1:-1))[0];
  assert.equal(out.accepted.length,oracle.count);assert.equal(out.planningValue,String(oracle.value));
}
bids[0].required=true;
assert.equal(clear(mixed,cut(3),bids).status,"INFEASIBLE");
assert.deepEqual(clear(mixed,cut(4),bids).accepted.map(c=>c.programme),["p0","p3"]);
assert.equal(clear(original,cut(0)).accepted.length,0);
const covert=structuredClone(policy);
covert.assignments[0].freeByMessage[0].history=0;
assert.equal(verifyReliefPolicy(original,covert).status,"UNRESOLVED");
console.log("Displacement and every mixed-book capacity matched exhaustive selection");

// The two locals see no early information. Every joint row nominates the
// same vector on both programmes. Identical local choices need six units,
// while complementary assignments always consume exactly three.
const linked=book(programme(3,"none",0),programme(3,"none",1));
linked.programmes[1].pattern=linked.programmes[0].pattern;
linked.programmes[1].nominations=linked.programmes[0].nominations.slice();
linked.joint={tuples:linked.programmes[0].nominations.map((_,i)=>[i,i])};
assert.equal(check(linked,cut(3)).proof.worst.units,6);
const solved=solveJointRelief(linked,cut(3),cut(3).resources[0].resourceId,1);
assert.equal(solved.result.status,"COVERED");
assert(solved.evaluated>1);
const independent=verifyReliefPolicy(linked,solved.policy);
assert.equal(independent.worst.units,3);
assert.equal(independent.best.units,3);
assert.equal(independent.minimumProved,true);
assert.equal(check(linked,cut(2)).status,"INFEASIBLE");
