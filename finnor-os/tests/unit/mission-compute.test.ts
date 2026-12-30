import { it } from "vitest";
import assert from "node:assert/strict";
import { admitMissionCompute, type ComputeParent, type MissionFrontier, type InspectionRoute } from "../../packages/orchestration/src/compute-admission";

const parent: ComputeParent = {
  tenantId: "t", companyId: "c", principalId: "p", workId: "w", workInputId: "i", mandateRevision: "1",
  policyEpoch: "1", budgetParent: "original", deadlineAt: 2000, evidenceVersions: { capacity: "1", offers: "1" },
};
const envelope = { nowMs: 1000, available: 120, cap: 120, used: 0, held: 0, unknown: 0 };
function facts(backup = true): MissionFrontier {
  return {
    unit: "USD", knownFacts: [], observedKeys: [], currentRights: ["contact:B"],
    capacity: [{ period: "d1", available: 40, ...(backup ? { backup: { slots: 20, fee: "8000" } } : {}) },
      { period: "d2", available: 40 }],
    opportunities: [
      { id: "A", choices: [{ id: "today", period: "d1", slots: 30, contribution: "24000" }] },
      { id: "B", choices: [{ id: "today", period: "d1", slots: 30, contribution: "22000" },
        { id: "tomorrow", period: "d2", slots: 30, contribution: String(22000-5000), requires: ["moves"] }] },
    ],
    routes: [{ id: "ask", evidenceKey: "flexibility:B", kind: "buyer_test", requiredRight: "contact:B",
      upperTokens: 0, costs: { fee: "2000", delay: "0", displacement: "0", verification: "0" },
      elapsedMs: { queue: 10, coldStart: 20, reconstruction: 10, switching: 10, run: 100, retry: 0, verification: 30, review: 20 },
      outcomes: [{ id: "B accepts day two", probability: "0.6", facts: ["moves"] }, { id: "B refuses", probability: "0.4", facts: ["refuses"] }] }],
  };
}
const assess = (f: MissionFrontier) => admitMissionCompute(parent, f, envelope);
const quote = (f: MissionFrontier) => assess(f).estimates[0]!;

it("keeps a decisive late-listed investigation when earlier observations change no feasible choice", () => {
  const f = facts(false);
  // A one-slot choice per independent period has a known optimum. Each of
  // the 1,024 combinations must remain available to the capacity solver.
  for (let i = 0; i < 10; i++) {
    const period = `p${i}`;
    f.capacity.push({ period, available: 1 });
    f.opportunities.push({ id: period, choices: [{ id: "only", period, slots: 1, contribution: "1" }] });
  }
  const decisive = f.routes[0]!;
  for (let i = 0; i < 16; i++) {
    const id = `survey-${i}`;
    f.routes.unshift({ ...decisive, id, evidenceKey: id, outcomes: Array.from({ length: 16 }, (_, n) => ({
      id: String(n), probability: "0.0625", facts: [`${id}-noise-${n}`],
    })) });
  }
  const result = assess(f);
  assert.equal(result.fallback.value.display, "24010");
  assert.equal(result.selected, "ask");
  assert.equal(result.estimates.at(-1)!.marginal?.display, "8200");
  assert.deepEqual(result.estimates.at(-1)!.branches.map(b => b.choice.value.display), ["41010", "24010"]);
  assert.ok(result.estimates.slice(0, -1).every(e => e.reason === "dominated" && e.branches.length === 16));
  assert.equal(result.executionAuthorityGranted, false);
});

it("still rejects a genuinely oversized allocation without using a partial solution", () => {
  const f = facts(false);
  f.opportunities = [];
  for (let i = 0; i < 13; i++) {
    const period = `p${i}`;
    f.capacity.push({ period, available: 1 });
    f.opportunities.push({ id: period, choices: [
      { id: "only", period, slots: 1, contribution: "1000", requires: ["moves"] },
    ] });
  }
  const result = assess(f);
  assert.equal(result.selected, null);
  assert.equal(result.estimates[0]!.reason, "search_exhausted");
  assert.equal(result.estimates[0]!.marginal, null);
});

it("re-optimizes each branch and reverses on the lost outside option alone", () => {
  const f = facts(), before = assess(f);
  assert.equal(before.fallback.value.display, "38000");
  assert.deepEqual(before.fallback.backup, ["d1"]);
  assert.equal(before.decision, "retain");
  const a = before.estimates[0]!;
  assert.deepEqual(a.branches.map(b => b.choice.value.display), ["41000","38000"]);
  assert.deepEqual([a.gross?.display, a.expected?.display, a.marginal?.display], ["1800","37800","-200"]);
  assert.deepEqual([a.breakEven?.probability.numerator,a.breakEven?.probability.denominator],["2","3"]);
  delete f.capacity[0]!.backup;
  const after = assess(f), b = after.estimates[0]!;
  assert.equal(after.selected, "ask");
  assert.equal(after.fallback.value.display, "24000");
  assert.deepEqual(b.branches.map(x => x.choice.value.display), ["41000","24000"]);
  assert.deepEqual([b.gross?.display,b.expected?.display,b.marginal?.display],["10200","32200","8200"]);
  assert.deepEqual([b.breakEven?.probability.numerator,b.breakEven?.probability.denominator],["2","17"]);
  assert.equal(b.downside?.display,"-2000");
  assert.equal(b.breakEvenFee?.display,"10200");
  assert.equal(before.fallback.value.display,"38000");
  assert.notEqual(after.inputDigest,before.inputDigest);
  assert.equal(after.executionAuthorityGranted,false);
  assert.equal(after.verifiedCash,null);
  assert.equal(after.reservation,null);
  assert.equal(after.latestSafeStart,1800);
  f.knownFacts.push("office-wall-repainted");
  assert.deepEqual(quote(f),b);
});

it("keeps the fallback at an exact tie, without rounding or double charging", () => {
  const f = facts(false);
  f.routes[0]!.costs.delay = "8200";
  assert.equal(quote(f).reason,"retain_on_tie");
  assert.equal(assess(f).selected,null);
  f.routes[0]!.costs.delay = "8199.99";
  assert.equal(quote(f).marginal?.display,"0.01");
  f.routes[0]!.costs.verification = "0.02";
  assert.equal(quote(f).marginal?.display,"-0.01");
  f.routes[0]!.costs.displacement = null;
  assert.equal(quote(f).marginal,null);
  const monday = facts();
  monday.capacity[0]!.backup!.fee = "8333.33";
  assert.equal(assess(monday).decision,"retain");
  monday.capacity[0]!.backup!.fee = "8333.34";
  assert.equal(assess(monday).decision,"investigate");
});

it("re-solves if one or both opportunities expire on refusal", () => {
  const f = facts(false);
  for (const item of f.opportunities) {
    item.choices[0]!.excludes = ["refuses"];
    if (item.id === "A") assert.equal(quote(f).expected?.display,"31400");
  }
  assert.equal(quote(f).expected?.display,"22600");
  assert.equal(assess(f).decision,"retain");
  const g = facts(false);
  g.opportunities[0]!.choices[0]!.validUntil = 1200;
  assert.equal(assess(g).decision, "retain");
});

it("asks only for an economically relevant right and preserves unknowns", () => {
  const f = facts(false);
  f.currentRights = [];
  const gated = assess(f);
  assert.equal(gated.decision,"request_permission");
  assert.equal(gated.permissionFor,"ask");
  assert.equal(gated.selected,null);
  const monday = facts(); monday.currentRights = [];
  assert.equal(assess(monday).permissionFor,null);
  f.routes[0]!.outcomes[0]!.probability = null;
  assert.equal(quote(f).reason,"unknown_probability");
  assert.equal(quote(f).marginal,null);
  assert.equal(assess(f).permissionFor,null);
  f.routes[0]!.outcomes[0]!.probability = "0.61";
  assert.equal(quote(f).reason,"invalid_distribution");
  f.observedKeys.push("flexibility:B");
  assert.equal(quote(f).reason,"duplicate_evidence");
});

it("scores all method families without charging for another model that cannot change the action", () => {
  const f = facts(false);
  for (const kind of ["query","exact_read","stronger_model","solver","rival_hypothesis","wait"] as const) {
    const r: InspectionRoute = { ...structuredClone(f.routes[0]!), id: kind, kind, requiredRight: undefined,
      evidenceKey: kind, upperTokens: kind === "stronger_model" ? 90 : 0,
      outcomes: [{ id: "same", probability: "1", facts: ["irrelevant"] }] };
    r.costs.fee = kind === "stronger_model" ? "1" : "0";
    f.routes.push(r);
  }
  const decision = assess(f);
  assert.equal(decision.modelRequired,false);
  assert.equal(decision.estimates.length,7);
  assert.equal(decision.estimates.find(r => r.id === "stronger_model")?.marginal?.display,"-1");
  assert.equal(decision.selected,"ask");
  const e = f.routes.find(r => r.kind === "exact_read")!;
  e.outcomes = structuredClone(f.routes[0]!.outcomes);
  assert.equal(assess(f).selected,"exact_read");
  const tighter = admitMissionCompute(parent,f,{ ...envelope, held: 90, available: 30 });
  assert.equal(tighter.estimates.find(r => r.id === "stronger_model")?.reason,"insufficient_compute");
  assert.equal(tighter.selected,"exact_read");
  assert.equal(admitMissionCompute(parent,f,{ ...envelope, nowMs: 1801 }).selected,null);
});

it("charges a capacity lot only if used and explores every legal combination independent of order", () => {
  for (let room=0; room<=70; room+=5) for (let cost=0; cost<=25000; cost+=1250) {
    const f = facts();
    f.capacity[0]!.available = room;
    f.capacity[0]!.backup!.fee = String(cost);
    f.opportunities.reverse();
    const day = (slots: number, value: number) => slots<=room ? value : slots<=room+20 ? value-cost : -Infinity;
    const now = Math.max(0,day(30,24000),day(30,22000),day(60,46000));
    const yes = Math.max(now,17000,day(30,41000));
    const result = assess(f);
    assert.equal(result.fallback.value.display,String(now));
    assert.equal(Number(result.estimates[0]!.marginal!.display),(yes-now)*3/5-2000);
  }
});

it("keeps an independently permitted read when token coverage is unknown or uncapped", () => {
  const f = facts(false);
  const free: InspectionRoute = { ...f.routes[0]!, id: "read", evidenceKey: "document", kind: "exact_read", requiredRight: undefined };
  const model: InspectionRoute = { ...free, id: "expensive", kind: "stronger_model", evidenceKey: "inference",
    upperTokens: 50, costs: { ...free.costs, fee: "1" } };
  f.routes = [model, free];
  for (const unknown of [0,1]) {
    const q = admitMissionCompute(parent, f, { ...envelope, cap: null, available: null, unknown });
    assert.equal(q.selected, "read");
    assert.equal(q.estimates[0]?.reason, "insufficient_compute");
  }
});

it("does not let an ill-formed optional forecast suppress the other routes or buy extra search", () => {
  const f = facts(false);
  const broken = structuredClone(f.routes[0]!);
  broken.id = "untrusted";
  broken.outcomes[0]!.probability = "-0.4";
  f.routes.unshift(broken);
  const result = assess(f);
  assert.equal(result.selected, "ask");
  assert.equal(result.estimates[0]?.reason, "invalid_distribution");
});

it("limits provider expiry to the route that depends on it, including metered queries", () => {
  const f = facts(false), method = f.routes[0]!;
  const model = { ...method, id:"metered", kind:"query" as const, upperTokens:2,
    usableUntil:1190, costs:{...method.costs,fee:"0"} };
  f.routes.unshift(model);
  const denied = assess(f);
  assert.equal(denied.selected,method.id);
  assert.equal(denied.estimates[0]!.reason,"late");
  assert.equal(denied.latestSafeStart,1800);
  model.usableUntil=1300;
  const available = assess(f);
  assert.equal(available.selected,"metered");
  assert.equal(available.latestSafeStart,1100);
  assert.equal(available.modelRequired,true);
});
