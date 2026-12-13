import { expect, it } from "vitest";
import { commercialFixture } from "../helpers/commercial-choices";
import { proposeCommercialChoices, type CommercialOwners } from "../../packages/orchestration/src/commercial-choices";
import { reconcileOrigination } from "../../packages/orchestration/src/commercial-origination";
import { testEvidence, testState } from "../../packages/epistemic-runtime/src/test-support";
import { consumeActionBudget } from "../../packages/epistemic-runtime/src/information-actions";

function propose(...args: Parameters<typeof proposeCommercialChoices>) {
  const result = proposeCommercialChoices(...args);
  if (result.status === "hold") throw new Error(result.reason);
  return result;
}

it("reconciles every dated prefix of both revisions with independent cash arithmetic", () => {
  const { terms, scope } = commercialFixture();
  for (const [due, expected] of [[0, [84, 100, 99, 105]], [3, [81, 97, 96, 102]]] as const) {
    const result = propose({ ...terms, dueNow: String(due) }, scope);
    const plans = result.alternatives.filter(a => a.offer === "whole" || a.method);
    expect(plans.map(a => Number(a.worst.balance))).toEqual(expected);
    for (const [index, plan] of plans.entries()) {
      for (const h of plan.histories) {
        const cash = 180 - 36 - due - [60, 44, 39, 39][index]!;
        const receipt = index === 3 ? 56 : 62;
        const early = h.collection === "early" ? receipt : 0;
        const fixed = index === 2 ? 6 : 0;
        expect(h.points.map(p => Number(p.balance))).toEqual([cash, cash + early, cash + early - fixed,
          cash + (h.collection === "absent" ? 0 : receipt) - fixed]);
      }
    }
    expect(plans[2]!.defeatingFuture).toMatchObject({ collection: "late", breach: { at: terms.fixedDue } });
    expect(plans[3]!.histories[2]).toMatchObject({ outstanding: "6", surplus: "-39" });
    expect(plans[3]).toMatchObject({ maxFee: String(5 - due > 4 ? 4 : 5 - due), maxUpfrontPrice: String(44 - due) });
    expect(result.proposal).toBe(plans[due ? 3 : 1]!.key);
    expect(result.authorityGranted).toBe(false);
    expect(plans[3]!.missingRights).toContain("binding-supplier-term");
  }
});

it("changes the clause when the source changes, and refuses funded but unprofitable or reserved alternatives", () => {
  const { scope, terms } = commercialFixture();
  terms.dueNow = "3";
  const split = terms.offers[1]!.flexibility!;
  split.reductions = ["1", "8", "2"];
  split.premium = "3";
  const alt = propose(terms, scope);
  expect(alt.alternatives.find(a => a.key === alt.proposal)).toMatchObject({ dueNow: "36", deferred: "11", trigger: "on-collection" });
  expect(propose({ ...terms, lossLimit: "30" }, scope).proposal).toBeNull();
  expect(propose({ ...terms, spendingLimit: "44" }, scope).proposal).toBeNull();
  terms.offers[1]!.displaced = "18";
  expect(propose(terms, scope).proposal).toBeNull();
  terms.offers[1]!.displaced = "0";
  split.reserveRegardless = true;
  expect(propose(terms, scope).proposal).toBeNull();
  terms.collection.irrevocable = false;
  expect(propose(terms, scope).alternatives.every(a => a.trigger !== "on-collection")).toBe(true);
});

const permitted: CommercialOwners = {
  current: () => true, boundTerm: () => null,
  inquire: () => ({ authorizationRefs: ["fixture-scope"], independentlyVerified: false }),
};

it("prices permission, refusal and exposure, and discovers the cheapest sufficient timely method across mechanisms", () => {
  const { scope, terms, quote, at } = commercialFixture();
  const histories = Array.from({ length: 128 }, (_, n) => n.toString(2).padStart(7, "0"))
    .filter(x => ![2, 3, 4, 5].includes(x.split("1").length - 1));
  const methods = [
    { ...quote, kind: "site", id: "raw", position: 0 },
    { ...quote, kind: "binary", id: "fast", feeMinor: "1" },
    { ...quote, kind: "binary", id: "late", availableAt: terms.commitBy },
    { ...quote, kind: "option", id: "wait", exerciseBy: at(16), availableAt: at(15), feeMinor: "3" },
    { ...quote, kind: "substitute", id: "different", disclosureMinor: "4" },
  ];
  const book = { ...terms, start: "195", lossLimit: "60", reliefAvailable: 1, histories, methods };
  const result = propose(book, scope, permitted);
  expect(result.methods.map(m => m.reserve)).toEqual([5, 4, 1, 5, 0, 0]);
  expect(result.alternatives.find(a => a.key === result.proposal)).toMatchObject({
    method: "fast", reserve: 1, onRefusalOrSilence: { move: "decline", cost: "1" },
  });
  const refusal: CommercialOwners = { ...permitted, inquire: request => request.action
    ? { independentlyVerified: false, authorizationRefs: ["allowed"], observation: {
      tenantId: scope.scope.tenantId, adapterId: request.action.adapterId, actionId: request.action.id,
      observedAt: at(1), evidence: [], propositionIds: [request.method], outcome: "NO_RESULT" } }
    : { independentlyVerified: true, authorizationRefs: ["firm"] } };
  const action = result.methods.find(m => m.method === "fast")!.action!;
  const declined = propose(book, { ...scope, now: Date.parse(at(2)), usage: consumeActionBudget(scope.usage, action, 1000) }, refusal);
  expect(declined.methods.find(m => m.method === "fast")?.state).toBe("NO_RESULT");
  expect(declined.alternatives.find(a => a.key === declined.proposal)?.method).toBe("wait");
  expect(declined.fallback.decline.priorInquiryLoss).toBe("1");
  expect(declined.alternatives.find(a => a.key === declined.proposal)?.onRefusalOrSilence.cost).toBe("4");
  const revoked = propose(book, scope, { ...permitted, inquire: q => q.method === "different"
    ? { independentlyVerified: true, authorizationRefs: ["equivalent"] } : null });
  expect(revoked.alternatives.find(a => a.key === revoked.proposal)?.method).toBe("different");
  expect(propose({ ...book, maxInquiryLoss: "0" }, scope, permitted).proposal).toBeNull();
});

it("restarts on the same Work, rejects a stale answer and preserves the consumed budget", () => {
  const { terms, scope, at } = commercialFixture();
  const first = propose(terms, scope, permitted);
  const action = first.methods.find(m => m.action)!.action!;
  const usage = consumeActionBudget(scope.usage, action, 1000);
  const resumed = { ...scope, now: Date.parse(at(2)), usage };
  const evidence = testEvidence({ state: testState(), tenantId: scope.scope.tenantId, id: "receipt", propositionId: "routing",
    observedAt: at(1), ingestedAt: at(1), value: 1, kind: "PROVIDER_OBSERVATION", confidence: "VERIFIED" });
  const received: CommercialOwners = { ...permitted, inquire: () => ({
    authorizationRefs: ["allowed"], independentlyVerified: true, observation: {
      actionId: action.id, adapterId: action.adapterId, tenantId: scope.scope.tenantId, observedAt: at(1),
      outcome: "OBSERVED", propositionIds: ["routing"], evidence: [evidence],
    },
  }) };
  const actual = propose(terms, resumed, received);
  expect(actual.methods[1]).toMatchObject({ selectedAnswer: 1, state: "observed", observedAt: at(1) });
  expect(actual.methods[1]!.branches).toHaveLength(1);
  expect(actual.authorityGranted).toBe(false);
  expect(propose(terms, resumed, permitted).methods[1]!.state).toBe("budget");
  const edit = { ...terms, dueNow: "3" };
  expect(propose(edit, { ...resumed, basis: "v18" }, received).proposal).toBeNull();
  expect(propose(terms, { ...resumed, rightsRevision: "revoked" }, received).proposal).toBeNull();
  expect(propose(terms, scope, received).proposal).toBeNull();
  expect(propose(terms, { ...resumed, usage: scope.usage }, received).proposal).toBeNull();
  const earlyEvidence = { ...evidence, observedAt: at(0.5) };
  expect(propose(terms, resumed, { ...received, inquire: q => {
    const result = received.inquire(q)!;
    return { ...result, observation: { ...result.observation!, evidence: [earlyEvidence] } };
  } }).proposal).toBeNull();
  expect(proposeCommercialChoices(terms, { ...resumed, usage: { ...usage, costUnits: 10 } }, received).status).toBe("hold");
  expect(proposeCommercialChoices(terms, { ...scope, now: Date.parse(at(28)) })).toMatchObject({ status: "hold" });
  let current = true;
  expect(proposeCommercialChoices(terms, resumed, { ...received, current: () => current,
    boundTerm: () => { current = false; return null; } })).toMatchObject({ status: "hold", reason: "source-or-consent-changed" });
  expect(resumed.usage.actions).toBe(1);
});

it("rejects forged authority and gives a deadline no benefit from a late response", () => {
  const { terms, scope, at } = commercialFixture();
  expect(proposeCommercialChoices({ ...terms, approved: true }, scope)).toMatchObject({ status: "hold" });
  expect(proposeCommercialChoices({ ...terms, histories: ["0", "0"] }, scope)).toMatchObject({ status: "hold" });
  const budget = { ...scope.budget, deadline: at(0.5) };
  expect(propose(terms, { ...scope, budget }, permitted).methods[1]!.state).toBe("late");
  expect(propose(terms, scope, { ...permitted, inquire: () => null }).proposal).toBeNull();
});

it("counts aliases once while retaining people, denials, expired and missing units", () => {
  const { at } = commercialFixture();
  const effort = { sourcingMs: 1000, diligenceMs: 1000, reviewMs: 900000, recoveryMs: 2000,
    remoteCalls: 1, modelTokens: 0, toolUnits: 3 };
  const roster = (["offered", "offered", "denied", "expired"] as const).map((disposition, i) =>
    ({ companyId: String(i), economicUnit: String(Math.max(1, i)), eligible: true, disposition, effort }));
  const read = { programmeId: "one", workId: "w", workRevision: "v", originalDeadline: at(28), status: "COMPLETE" as const,
    artifacts: [0, 1].map(i => ({ artifactId: "receipt-" + i, terms: { companyId: String(i) }, contentDigest: "digest",
      workRef: "w", workRevision: "v", originationClass: "CREATED_BILATERAL" as const, knowledgeTime: at(1),
      validityAndExpiry: { validFrom: at(1), expiresAt: at(27) } })),
    frozenCut: { eligibleCompanyIds: ["0", "1"] }, candidates: [0, 1].map(i => ({
      company_id: String(i), disposition: "QUALIFIED", artifact_id: "receipt-" + i,
    })) };
  const accepted = () => ({ receipt: "accepted", acceptedAt: at(2) });
  expect(reconcileOrigination(roster, { ...read, artifacts: [] }, accepted).accepted).toBe(0);
  expect(reconcileOrigination(roster, { ...read, workRevision: "revised" }, accepted).accepted).toBe(0);
  expect(reconcileOrigination(roster, read, () => ({ ...accepted(), acceptedAt: at(27) })).accepted).toBe(0);
  expect(reconcileOrigination(roster, read, accepted)).toMatchObject({
    offered: 4, duplicates: 1, accepted: 1, missed: 2, reviewHours: 1, effort: { toolUnits: 12, remoteCalls: 4 },
  });
  expect(reconcileOrigination(roster, null, () => null)).toMatchObject({ accepted: 0, missed: 3 });
});

it("keeps substitute delivery, later exercise and advice distinct from a present right to spend", () => {
  const { terms, scope, at, quote } = commercialFixture();
  const book = { ...terms, dueNow: "3", methods: [
    { ...quote, kind: "substitute", id: "sub", availableAt: at(0) },
    { ...quote, kind: "option", id: "lapsed", exerciseBy: at(1) },
    { ...quote, kind: "option", id: "beyond", exerciseBy: at(29), expiresAt: at(32) },
    { ...quote, kind: "binary", id: "withheld" },
  ] };
  const result = propose(book, scope, { ...permitted, boundTerm: digest => "bound-" + digest,
    inquire: q => q.method === "sub" ? { independentlyVerified: true, authorizationRefs: ["equivalence", "reserved"] } : null });
  expect(result.methods.map(m => m.state)).toEqual(["unobserved", "right-held", "late", "late", "denied"]);
  expect(result.methods.at(-1)?.action).toBeNull();
  const proposed = result.alternatives.find(a => a.key === result.proposal)!;
  expect(proposed).toMatchObject({ method: "sub", trigger: "on-collection", maxFee: "2", termRef: "bound-" + proposed.key,
    missingRights: ["funding-reservation", "fresh-vote", "destination-acceptance"] });
  expect(result.authorityGranted).toBe(false);
  expect(propose({ ...book, offers: [terms.offers[0], { ...terms.offers[1], kind: "license", price: "41",
    flexibility: undefined }] }, scope).alternatives.some(a => a.kind === "license")).toBe(true);
});

it("retains a refusal on the original attempt and does not reuse the spent request", () => {
  const { scope, terms, at } = commercialFixture();
  const action = propose(terms, scope, permitted).methods[1]!.action!;
  const result = propose(terms, { ...scope, now: Date.parse(at(2)), usage: consumeActionBudget(scope.usage, action, 1000) },
    { ...permitted, inquire: () => ({ authorizationRefs: ["prior-release"], independentlyVerified: true,
      observation: { tenantId: scope.scope.tenantId, actionId: action.id, adapterId: action.adapterId,
        observedAt: at(1), propositionIds: [], evidence: [], outcome: "FAILED", failureCode: "COUNTERPARTY_REFUSED" } }) });
  expect(result.proposal).toBeNull();
  expect(result.methods[1]).toMatchObject({ state: "refused", selectedAnswer: null });
  expect(result.assumptions.usage.actions).toBe(1);
  expect(result.fallback.decline.priorHold).toBe("36");
});

it.each([7,255])("compares complete, partial, later and missing nomination rights at %i sites", width => {
  const { terms, scope, quote } = commercialFixture();
  const histories = ["0","1"].flatMap(x => {
    const h = x.repeat(width);
    return [h, ...Array.from(h, (_, i) => h.slice(0,i) + (x === "0" ? "1" : "0") + h.slice(i+1))];
  });
  const book = { ...terms, start:"260", lossLimit:"60", reliefAvailable:1,
    roster:"complementary-one-inversion", histories, methods:[
      { ...quote, id:"position", kind:"site", position:width-1 },
      { ...quote, id:"signal", kind:"binary", feeMinor:"1" },
      { ...quote, id:"file", kind:"detail", disclosureMinor:"3" },
      { ...quote, id:"slow", kind:"binary", availableAt:terms.commitBy },
    ]};
  const result = propose(book,scope,permitted);
  expect(result.methods.map(m => m.reserve)).toEqual(width === 7 ? [5,4,1,0,5] : [129,128,1,0,129]);
  expect(result.alternatives.find(a => a.key === result.proposal)?.method).toBe("signal");
  expect(result.methods[3]!.branches.every(b => b.members.length === 1)).toBe(true);
  expect(proposeCommercialChoices({...book,histories:histories.slice(1)},scope).status).toBe("hold");
});

it("derives a common service from quantities, destinations, certifications and dates without a nominated winner", () => {
  const { terms, quote, scope, at } = commercialFixture();
  const lot = { product:"valve",destination:"port",units:8 };
  const requirements = ["safety","origin","tolerance"].map((q,i) =>
    ({ ...lot, history:["00","01","10"][i]!, qualifications:[q], at:at(26) }));
  const capacity = [["safety","tolerance"],["safety","origin"],["origin","tolerance"]].map((qualifications,i) =>
    ({ ...lot, id:"line"+i, qualifications, source:"quote"+i, at:at(21) }));
  const book = { ...terms, start:"200", lossLimit:"55", histories:requirements.map(r=>r.history),
    service:{ requirements,capacity }, competingUse:{ id:"service-renewal", net:"11",expiresAt:at(18) },
    offers:[{...terms.offers[1], sellerMinimumNow:"38", buyerMaximumNow:"49"}],
    methods:[
      {...quote,kind:"binary",id:"audit",feeMinor:"1",disclosureMinor:"1"},
      {...quote,kind:"option",id:"extend",feeMinor:"3",availableAt:at(14),exerciseBy:at(16)},
      {...quote,kind:"substitute",id:"transport",capacityId:"other"},
    ]};
  const first = propose(book,scope,permitted);
  expect(first.comparison.initial[0]!.future).toEqual(["00","01","10"]);
  expect(first.methods[1]!.branches).toHaveLength(2);
  for (const b of first.methods[1]!.branches) {
    if (!("fulfilment" in b)) throw Error("Missing service assignment");
    const line = capacity.find(c=>c.id===b.fulfilment)!;
    for (const h of b.members) expect(line.qualifications).toContain(requirements.find(r=>r.history===h)!.qualifications[0]);
  }
  const chosen = (p:typeof first) => p.alternatives.find(a=>a.key===p.proposal);
  expect(chosen(first)).toMatchObject({method:"audit",surplus:"16",maxFee:"3"});
  expect(first.methods[3]!.state).toBe("non-equivalent");
  // The seller can withhold just the useful signal. The paid option buys
  // time to choose, before any actual nomination is known.
  const refused = {...book, methods:book.methods.map(m => m.id==="audit" ? {...m,restrictions:["seller-refused"]} : m)};
  const fallback = propose(refused,scope,permitted);
  expect(chosen(fallback)).toMatchObject({method:"extend",fee:"3",onRefusalOrSilence:{cost:"3"}});
  expect(fallback.methods[2]!.selectedAnswer).toBeNull();
  expect(fallback.methods[2]!.branches).toHaveLength(3);
  const slow = {...book,methods:book.methods.map(m=>m.id==="audit"?{...m,delayLoss:"2"}:m)};
  expect(chosen(propose(slow,scope,permitted))?.method).toBe("extend");
  expect(propose({...book,competingUse:{...book.competingUse,net:"16"}},scope).proposal).toBeNull();
  expect(propose({...book,offers:[{...book.offers[0],restrictions:["buyer-consent-denied"]}]},scope).proposal).toBeNull();
  expect(propose({...book,offers:[{...book.offers[0],sellerMinimumNow:"45"}]},scope).proposal).toBeNull();
  const alternate = {...lot, id:"other", source:"new", at:at(22), qualifications:["safety","origin","tolerance"]};
  const revised = (edit:Partial<typeof alternate>) => propose({...refused,service:{requirements,capacity:[...capacity,{...alternate,...edit}]}},scope);
  expect(chosen(revised({}))?.method).toBe("transport");
  for (const edit of [{destination:"other"}, {units:7}, {at:at(27)}, {qualifications:[]}]) {
    expect(chosen(revised(edit))?.method).toBe("extend");
  }
});

it("preserves a concrete failure even when all the commercial terms other than the trigger match", () => {
  const {terms,scope} = commercialFixture();
  const result = propose({...terms,dueNow:"3"},scope);
  expect(result.comparison).toMatchObject({binding:["liquidity"],maximumNow:"41",maximumFee:"2",
    nearestFailure:{shortfall:"4",future:{collection:"late",breach:{at:terms.fixedDue,balance:"96"}}}});
  expect(result.comparison.initial.every(x=>x.reasons.length>0)).toBe(true);
  expect(result.comparison.proposedQuestion).toBe("0-if-member-else-1:0");
});

it("reopens the original attempt only with an intact charge history and current evidence", async () => {
  const { resumeCommercialChoices } = await import("../../packages/orchestration/src/commercial-choices");
  const { scope, terms, at } = commercialFixture();
  scope.budget.maxActions = 2;
  scope.budget.maxCostUnits = 8; // two four-unit inspections, fixed before admission
  const attempt = propose(terms,scope,permitted);
  const usage = consumeActionBudget(scope.usage,attempt.methods[1]!.action!,1000);
  const original = { ...scope, usage, now:Date.parse(at(1)) };
  const stored = JSON.stringify(original);
  const read = () => JSON.parse(stored);
  const current = { ...original, now:Date.parse(at(3)), basis:"v18", rightsRevision:"2" };
  const revised = {...terms,dueNow:"3"};
  const exhausted = resumeCommercialChoices(revised,{...current,budget:{...scope.budget,maxCostUnits:4}},permitted,read);
  expect(exhausted).toMatchObject({status:"proposal",proposal:null});
  expect(resumeCommercialChoices(revised,current,permitted,read)).toMatchObject({
    proposal:null, charges:{ priorInquiryLoss:null, unpriced:1 },
  });
  const charged = (fee:string, currency = "USD"): CommercialOwners => ({ ...permitted,
    priorCharge:(s,fingerprint)=>({ ...s.scope, fingerprint,currency,fee,disclosure:"1",delayLoss:"0" }) });
  expect(resumeCommercialChoices(revised,current,charged("0","CAD"),read)).toMatchObject({proposal:null});
  expect(resumeCommercialChoices(revised,current,charged("3"),read)).toMatchObject({proposal:null});
  const decision = resumeCommercialChoices(revised,current,charged("1"),read);
  expect(decision.status).toBe("proposal");
  if(decision.status!=="proposal") throw Error("Missing proposal");
  expect(decision.basis).not.toBe(attempt.basis);
  expect(decision.charges).toMatchObject({ priorInquiryLoss:"2", unpriced:0 });
  expect(decision.comparison.maximumNow).toBe("40");
  expect(decision.alternatives.find(a=>a.key===decision.proposal)?.trigger).toBe("on-collection");
  expect(decision.assumptions.usage).toEqual(usage);
  for (const edit of [{usage:scope.usage}, {usage:{...usage,costUnits:0}},
    {usage:{...usage,selectedActionFingerprints:["other"]}}, {now:scope.now},
    {scope:{...scope.scope,workId:"substituted"}}, {budget:{...scope.budget,deadline:at(29)}}]) {
    expect(resumeCommercialChoices(revised,{...current,...edit},permitted,read).status).toBe("hold");
  }
  expect(resumeCommercialChoices(revised,current,permitted,()=>null).status).toBe("hold");
  expect(resumeCommercialChoices(revised,current,{...permitted,current:()=>false},read).status).toBe("hold");
});
