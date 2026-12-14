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

it("withdraws approval-ready terms on incomplete or expired answer evidence, even after restart", () => {
  const { scope, terms, at } = commercialFixture();
  const pending = propose(terms, scope, permitted);
  const action = pending.methods[1]!.action!;
  const paid = consumeActionBudget(scope.usage, action, 1000);
  const receipt = testEvidence({ state: testState(), tenantId: scope.scope.tenantId, id: "receipt", propositionId: "routing",
    observedAt: at(1), ingestedAt: at(1), value: 1, kind: "PROVIDER_OBSERVATION", confidence: "VERIFIED", maxAgeMs: 750 });
  const certified: CommercialOwners = { ...permitted, boundTerm: () => "firm",
    inquire: () => ({ authorizationRefs: ["permitted"], independentlyVerified: true, observation: {
      tenantId: scope.scope.tenantId, adapterId: action.adapterId, actionId: action.id,
      propositionIds: ["routing"], observedAt: at(1), outcome: "OBSERVED", evidence: [receipt],
    } }) };
  const resume = (seconds: number, usage = paid) => proposeCommercialChoices(terms, {
    ...scope, now: Date.parse(at(seconds)), usage,
  }, certified);
  expect(resume(1.5)).toMatchObject({ status: "proposal", proposal: expect.any(String) });
  expect(resume(1.751)).toMatchObject({ status: "proposal", proposal: null });
  expect(resume(1.5, { ...paid, selectedActionFingerprints: [""] })).toMatchObject({ status: "hold" });
  expect(resume(1.5, { ...paid, costUnits: 0 })).toMatchObject({ status: "proposal", proposal: null });
});

it("does not assume additional collateral when the contingent payment exceeds collected funds", () => {
  const { scope, terms } = commercialFixture();
  const expansion = { ...terms, start: "300", minimumSurplus: "0", spendingLimit: "300", lossLimit: "300",
    collection: { ...terms.collection, amount: "4" }, dueNow: "3" };
  const result = propose(expansion, scope);
  expect(result.alternatives.filter(x => x.trigger === "on-collection").every(x => x.reasons.includes("unfunded-condition"))).toBe(true);
});
