import { createHash } from "node:crypto";
import { inspectSourcingRevision } from "../../packages/private-equity/src/economic-orchestration/sourcing-indication";
import { quotedAlternatives } from "../../packages/orchestration/src/quoted-alternatives";
import { quoteWorkbook } from "../artifact-corpus/quote-workbook";
import { describe, expect, it } from "vitest";
import { commercialAnnexWorkbook, commercialFixture } from "../helpers/commercial-choices";
import { compareCommercialRevision, proposeCommercialChoices, type CommercialOwners } from "../../packages/orchestration/src/commercial-choices";
import { conditionalAnnex } from "../../packages/orchestration/src/commercial-annex";
import { withTermsWorksheet } from "../artifact-corpus/eligibility-distribution";
import { sourcingIndicationWorkbook } from "../artifact-corpus/sourcing-indication";
import { reconcileOrigination, reviewFinancingChange, screenFinancing } from "../../packages/orchestration/src/commercial-origination";
import { testEvidence, testState } from "../../packages/epistemic-runtime/src/test-support";
import { consumeActionBudget } from "../../packages/epistemic-runtime/src/information-actions";

function propose(...args: Parameters<typeof proposeCommercialChoices>) {
  const result = proposeCommercialChoices(...args);
  if (result.status === "hold") throw new Error(result.reason);
  return result;
}

const funding = {
  lender: { leverageBps: 42500, coverageBps: 27500 }, committee: { leverageBps: 42000, coverageBps: 28000 },
  fundCash: "34000000", protectedCash: "15000000", priorOutflow: "5000000", otherwiseDue: "2500000",
  cashRepayment: "0", freshEquity: "11500000", concession: "4100000", debtFundedFees: "0",
  addBackCapBps: 3000, priceStep: "100000",
};
const borrower = {
  grossDebt: "450000000", nettedCash: "30000000", baseEbitda: "70000000",
  supportedAdditions: "26300000", eligibleCharges: "34300000",
};

it("separates netted cash, new capital, charge eligibility and both unrounded tests", () => {
  const original = { ...funding, ...borrower, freshEquity: "0", concession: "0", eligibleCharges: "35000000" };
  const revised = { ...original, supportedAdditions: "26000000" };
  expect(screenFinancing({ ...original, supportedAdditions: "34000000" })).toMatchObject({
    screensClear: true, committee: { debtRoom: "0" } });
  expect(screenFinancing({ ...revised, cashRepayment: "12000000" })).toMatchObject({
    netDebt: "420000000", postCash: "18000000", lender: { leveragePass: false, coveragePass: false, earningsShortfall: "2823530" } });
  expect(screenFinancing({ ...revised, freshEquity: "12000000" })).toMatchObject({
    funded: false, remaining: "-500000", lender: { leveragePass: true, coveragePass: false, earningsShortfall: "250000" } });
  expect(screenFinancing({ ...original, freshEquity: "10800000" })).toMatchObject({
    lender: { leveragePass: true, coveragePass: true }, committee: { leveragePass: false, coveragePass: false } });
  expect(screenFinancing({ ...funding, ...borrower })).toMatchObject({
    netDebt: "404400000", remaining: "0", screensClear: true, authorityGranted: false,
    committee: { minimumReduction: "15540000", concessionAtFullCapacity: "4040000", roundedConcession: "4100000",
      maximumCharges: "34392857", coverageRoom: "260000", debtRoom: "60000", maximumDebtFundedFees: "60000" } });
  expect(screenFinancing({ ...funding, ...borrower, debtFundedFees: "100000" })).toMatchObject({
    screensClear: false, committee: { debtRoom: "-40000" }, lender: { leveragePass: true, coveragePass: true } });
  // Independent inverse oracle: smallest whole-dollar debt reduction and
  // largest eligible charge from direct cross multiplication, not rounded ratios.
  for (const changed of ["34392857", "34392858", "34500000"]) {
    for (const fee of ["0", "60000", "60001", "100000"]) {
      const result = screenFinancing({ ...funding, ...borrower, eligibleCharges: changed, debtFundedFees: fee });
      expect(result?.screensClear).toBe((404400000 + Number(fee)) * 10 <= 96300000 * 42
        && Number(changed) * 28 <= 96300000 * 10);
    }
  }
});

it("rounds the exact earnings margin only once, including fractional add-back caps", () => {
  // 100 / (1 - 30%) = 1000/7. Coverage of 50 at 2.855 requires
  // 142.75. Both tests pass with less than one whole unit to spare.
  const limits = { leverageBps: 10000, coverageBps: 28550 };
  const input = { ...funding, grossDebt: "142", nettedCash: "0", baseEbitda: "100",
    supportedAdditions: "50", eligibleCharges: "50", freshEquity: "0", concession: "0",
    lender: limits, committee: limits };
  expect(screenFinancing(input)).toMatchObject({ screensClear: true, committee: {
    leveragePass: true, coveragePass: true, coverageRoom: "0", earningsShortfall: "0" } });
  // Independently verify whole-unit changes against the exact 1000/7
  // earnings. Test both binding constraints and both sides of the cutoff.
  for (const coverageBps of [28000, 28550, 28571, 28572, 28600, 29000]) {
    for (const leverageBps of [9999, 10000, 10010, 10100]) {
      for (const debt of [140, 142, 143, 145]) {
        const rule = { coverageBps, leverageBps };
        const result = screenFinancing({ ...input, grossDebt: String(debt), lender: rule, committee: rule })!;
        const covers = (delta: number) => (1000 + delta * 7) * 10000 >= 50 * coverageBps * 7;
        const leverages = (delta: number) => (1000 + delta * 7) * leverageBps >= debt * 10000 * 7;
        const margin = Number(result.committee.coverageRoom);
        const needed = Number(result.committee.earningsShortfall);
        expect(covers(-margin) && !covers(-margin - 1)).toBe(true);
        expect(needed >= 0 && covers(needed) && leverages(needed)).toBe(true);
        expect(needed === 0 || !(covers(needed - 1) && leverages(needed - 1))).toBe(true);
        expect(result.screensClear).toBe(needed === 0);
      }
    }
  }
});

it("joins source occurrences to a distinct current mandate and prices the lost confirmation window", () => {
  type Link = Parameters<typeof reviewFinancingChange>[0];
  const at = (hm: string) => Date.parse("2026-09-01T" + hm + ":00Z");
  const deadline = at("16:00"), periodEnd = "2026-06-30T00:00:00Z";
  const mandate: Link["mandate"] = {
    tenantId: "fund", principalId: "partner", workId: "active", workInputId: "cut-5", rightsRevision: 4,
    decisionId: "proposal", evidenceWorkId: "diligence", entityId: "company", currency: "USD",
    constraintsRef: "treasury-book", expires: deadline, originalDeadline: deadline, optionDeadline: at("16:10"),
    packMinutes: 15, voteMinutes: 20, handoffMinutes: 10, sellerMinutes: 25, lenderMinutes: 30,
    sharedPartner: false, terms: funding, displaced: { unit: "packaging", net: "900" }, economics: null,
  };
  const keys = Object.keys(borrower) as (keyof typeof borrower)[];
  const pins = Object.fromEntries(keys.map(metric => [metric, { metric, reviewBindingDigest: "pin-" + metric,
    basis: { entityId: "company", entityType: "borrower", periodStart: ["grossDebt", "nettedCash"].includes(metric) ? periodEnd : "2025-07-01T00:00:00Z",
      periodEnd, unit: "currency",
      currencyCode: "USD", frequency: ["grossDebt", "nettedCash"].includes(metric) ? "instant" : "annual", consolidation: "STANDALONE", instrument: metric,
      calendar: "GREGORIAN", sign: "AS_RECORDED", scale: "1" } }])) as Link["pins"];
  const link = { mandate, pins };
  function register(metric: keyof typeof borrower) {
    const { basis, reviewBindingDigest } = pins[metric];
    return { reviewBindingDigest, currentDigest: "v19", dependencyDigest: "source-" + metric,
      executable: false, authenticated: true, reviewState: "as_reviewed", status: "reported",
      singleOccurrence: "supported", expires: deadline, excluded: [],
      boundary: { complete: true, ranges: ["Financials!A:M"], revision: "registry" },
      scope: { tenantId: "fund", principalId: "partner", rightsRevision: 4, workId: "diligence", use: "diligence",
        root: { entityId: "company", entityType: "borrower" }, question: { metric, basis, deadline } },
      facts: [{ occurrence: "row-" + metric, value: borrower[metric], basis, effective: { periodStart: basis.periodStart, periodEnd: basis.periodEnd },
        documentId: "source", versionId: "v19", sha256: "digest", location: { row: metric }, knownAt: periodEnd }] };
  }
  const reads = Object.fromEntries(keys.map(key => [key, register(key)])) as Record<keyof typeof borrower, ReturnType<typeof register>>;
  const owners = { now: () => at("14:21"), current: () => true, term: () => null };
  expect(reviewFinancingChange(link, reads, owners)).toMatchObject({ completeBy: at("15:15"), lenderStart: at("14:45"),
    sellerStart: at("14:50"), sequentialStart: at("14:20"), recommendation: "negotiate", authorityGranted: false });
  expect(reviewFinancingChange({ pins, mandate: { ...mandate, sharedPartner: true } }, reads, owners)?.recommendation).toBe("walk");
  expect(reviewFinancingChange(link, reads, { ...owners, now: () => at("14:47") })?.recommendation).toBe("walk");
  expect(reviewFinancingChange(link, reads, { ...owners, now: () => at("15:15") })).toBeNull();
  const term = (kind: string, cut: string) => ({ cut, ref: "offer-" + kind, owner: kind, effectiveAt: at("14:00"),
    expires: at("16:01"), enforceable: true });
  expect(reviewFinancingChange(link, reads, { ...owners, term })?.recommendation).toBe("wait");
  const decision = (netAfterCosts: string) => reviewFinancingChange({ pins, mandate: { ...mandate,
    economics: { ref: "risk", netAfterCosts, downsideWithinMandate: true } } }, reads, { ...owners, term });
  expect(decision("900")?.recommendation).toBe("walk");
  expect(decision("901")).toMatchObject({ recommendation: "pursue", priorVoteApplies: false, authorityGranted: false,
    missing: ["funding-reservation", "fresh-vote", "destination-acceptance"] });
  // The financing cut alone is constant across a withdrawal of a binding term.
  const current = { ...link, revision: 3, mandateDigest: "a".repeat(64), mandate: { ...mandate,
    economics: { ref: "owner-basis", netAfterCosts: "901", downsideWithinMandate: true } } };
  const reopen = (withdrawn: boolean) => reviewFinancingChange(current, reads, { ...owners,
    term: (kind, cut) => ({ ...term(kind, cut), enforceable: !withdrawn || kind !== "seller",
      disposition: withdrawn && kind === "seller" ? "withdrawn" : "binding", revision: withdrawn ? 2 : 1,
      digest: (withdrawn ? "f" : "b").repeat(64) }) })!;
  const open = reopen(false), stop = reopen(true);
  expect(open.discovery).toMatchObject({ authorityGranted: false, coverage: { eligible: 1, origins: 1 },
    rows: [{ status: "eligible", range: { upperMinor: "100" } }] });
  expect(open.discovery).toEqual(reopen(false).discovery);
  expect(stop.cut).toBe(open.cut);
  expect(stop.discovery).toMatchObject({ candidates: [], rows: [{ status: "pending", reason: "seller-withdrawn",
    overlap: open.discovery!.rows[0]!.overlap, owner: "seller" }] });
  expect(stop.discovery!.cutDigest).not.toBe(open.discovery!.cutDigest);
  expect(stop.discovery!.rows[0]!.revision).not.toBe(open.discovery!.rows[0]!.revision);
  // Each altered fact, question and pin agrees with its own source. Only the
  // cross-metric policy can detect a mismatch here.
  for (const [metric, change] of [
    ["nettedCash", { periodStart: "2019-06-30T00:00:00Z", periodEnd: "2019-06-30T00:00:00Z" }],
    ["nettedCash", { consolidation: "CONSOLIDATED" }], ["nettedCash", { calendar: "OWNER_RECORDED" }],
    ["supportedAdditions", { periodStart: "2026-06-01T00:00:00Z" }],
    ["baseEbitda", { frequency: "instant", periodStart: periodEnd }],
    ["eligibleCharges", { frequency: "monthly" }],
  ] as const) {
    const original = pins[metric];
    pins[metric] = { ...original, basis: { ...original.basis, ...change } };
    expect(reviewFinancingChange(link, { ...reads, [metric]: register(metric) },
      { ...owners, term: () => { throw Error("Incompatible data reached a term owner"); } })).toBeNull();
    pins[metric] = original;
  }
  const row = reads.grossDebt;
  for (const change of [{ excluded: ["other basis"] }, { currentDigest: "old" }, { reviewBindingDigest: "replay" },
    { scope: { ...row.scope, workId: "wrong" } }, { scope: { ...row.scope, tenantId: "foreign" } },
    { expires: at("14:21") }, { reviewState: "superseded" }, { singleOccurrence: "refuted" },
    { facts: [{ ...row.facts[0], basis: pins.eligibleCharges.basis }] }]) {
    expect(reviewFinancingChange(link, { ...reads, grossDebt: { ...row, ...change } }, owners)).toBeNull();
  }
  let checks = 0;
  expect(reviewFinancingChange(link, reads, { ...owners, current: () => ++checks === 1 })).toBeNull();
});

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

it("screens the original book against an equally informed one-slot rival without hiding the misses", () => {
  const { terms, at, scope } = commercialFixture();
  const book = [
    { companyId: "A", economicUnit: "old", price: 35, displaced: 0, disposition: "offered" },
    { companyId: "B", economicUnit: "new", price: 30, displaced: 0, disposition: "offered" },
    { companyId: "C", economicUnit: "new", price: 30, displaced: 0, disposition: "offered" },
    { companyId: "D", economicUnit: "trap", price: 1, displaced: 62, disposition: "offered" },
    { companyId: "E", economicUnit: "unsolicited", price: 1, displaced: 0, disposition: "denied" },
    { companyId: "F", economicUnit: "closed", price: 2, displaced: 0, disposition: "expired" },
    { companyId: "G", economicUnit: "silent", price: 3, displaced: 0, disposition: "unfinished" },
    { companyId: "H", economicUnit: "withdrawn", price: 4, displaced: 0, disposition: "refused" },
  ] as const;
  const scanned = book.flatMap(o => {
    if (o.disposition !== "offered") return [];
    const result = propose({ ...terms, unit: o.economicUnit, methods: [], commitBy: at(1800),
      early: at(2400), fixedDue: at(3000), late: at(3600), offers: [{ ...terms.offers[0],
        price: String(o.price), displaced: String(o.displaced), expiresAt: at(2100) }] },
    { ...scope, budget: { ...scope.budget, deadline: at(1800) } });
    const choice = result.comparison.winningFact;
    return choice ? [{ id: o.companyId, net: Number(choice.surplus) }] : [];
  });
  expect(scanned.map(x => x.id)).toEqual(["A", "B", "C"]);
  const candidate = scanned.sort((a,b) => b.net - a.net)[0]!.id;
  // The independent register prices only the permitted whole-delivery rows.
  // It reads cash, held funds, floor, loss and receipt separately from the proposal.
  const allowed = book.filter(o => o.disposition === "offered" && 180 - 36 - o.price >= 100
    && o.price + o.displaced <= 45 && 62 - o.price - o.displaced >= 1);
  const rival = allowed.sort((a,b) => a.price + a.displaced - b.price - b.displaced)[0]!;
  const replay = (id: string) => {
    const roster = book.map(o => ({ ...o, eligible: o.disposition !== "denied",
      effort: { sourcingMs: 30000, diligenceMs: 15000, recoveryMs: 0, reviewMs: o.companyId === id ? 900000 : 0,
        toolUnits: 1, remoteCalls: 0, modelTokens: 0 } }));
    return reconcileOrigination(roster, { programmeId: "one", workId: "source", workRevision: "cut",
      status: "COMPLETE", originalDeadline: at(1800), frozenCut: { eligibleCompanyIds: allowed.map(o => o.companyId) },
      candidates: [{ company_id: id, disposition: "QUALIFIED", artifact_id: id }],
      artifacts: [{ artifactId: id, terms: { companyId: id }, contentDigest: "offer-" + id,
        workRef: "source", workRevision: "cut", originationClass: "CREATED_BILATERAL", knowledgeTime: at(1),
        validityAndExpiry: { validFrom: at(1), expiresAt: at(1800) } }] },
    (unit, artifact, work, revision, digest) => allowed.some(o => o.companyId === artifact && unit === o.economicUnit)
      && work === "source" && revision === "cut" && digest === "offer-" + artifact
      ? { receipt: "fixture-acceptance", acceptedAt: at(1261) } : null);
  };
  const result = replay(candidate);
  expect(result).toMatchObject({ offered: 8, duplicates: 1, eligibleUnits: 6, accepted: 1, missed: 5,
    denied: 1, refused: 1, expired: 1, unfinished: 1, reviewHours: 0.25, sourcingAndDiligenceHours: 0.1,
    effort: { modelTokens: 0, remoteCalls: 0, toolUnits: 8 } });
  expect(result.decisions.find(row => row.receipt)?.unit).toEqual("new");
  expect(result).toEqual(replay(rival.companyId));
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
  expect(resume(1.5)).toMatchObject({ status: "proposal", proposal: expect.any(String),
    comparison: { untilExclusive: Date.parse(at(1.751)) } });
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

it("reopens a passed literal annex without reviving its rights or extending Work", () => {
  const { scope, at } = commercialFixture();
  const read = (due: string) => {
    const book = withTermsWorksheet(sourcingIndicationWorkbook([]), commercialAnnexWorkbook(due, scope.now),
      "Commercial alternatives TEST v1");
    const annex = conditionalAnnex(book, "synthetic-target-a", "USD", "80");
    if (!annex || !("terms" in annex) || !annex.terms) throw Error("Missing literal annex");
    return annex.terms;
  };
  const first = read("0"), next = read("3");
  const current = propose(next, { ...scope, basis: "new", budget: { ...scope.budget, deadline: at(8), maxActions: 0 } });
  expect(current.comparison).toMatchObject({ recommendation: "restructure", permittedAction: "internal-review-only",
    untilExclusive: Date.parse(at(8)), winningFact: { conditional: true, termRef: null, worst: { balance: "102" } } });
  expect(current.fallback.delay.untilExclusive).toBe(at(8));
  expect(compareCommercialRevision(first, "prior", current, scope.now)).toMatchObject({
    before: { balance: "100" }, after: { balance: "97" }, rejectedBy: ["liquidity"], previousVoteApplies: false,
  });
  expect(compareCommercialRevision(read("6"), "passed", current, scope.now)).toMatchObject({
    reopened: true, incumbent: null, historicalOnly: true,
  });
  expect(compareCommercialRevision(next, "repeated", current, scope.now)?.reopened).toBe(false);
});

describe("ordinary quote and cash schedules", () => {
  const { scope, terms } = commercialFixture();
  const source = (bytes: Buffer, versionId: string) => ({ bytes, versionId, documentId: "quotes",
    byteSha256: createHash("sha256").update(bytes).digest("hex") });
  const previous = source(quoteWorkbook(terms.commitBy, "0"), "first");
  function compare(payable: string, edit: Parameters<typeof quoteWorkbook>[2] = {}) {
    const current = source(quoteWorkbook(terms.commitBy, payable, edit), "next");
    return inspectSourcingRevision(previous, current, new Date(scope.now).toISOString());
  }
  function select(payable: string, edit: Parameters<typeof quoteWorkbook>[2] = {}) {
    const { decision, quotes } = compare(payable, edit);
    expect(decision).toMatchObject({ inputClass: "internal_review_only", recommendation: "hold", screen: null });
    expect(JSON.stringify(decision)).not.toContain("pine");
    const result = propose(quotedAlternatives(quotes!.current).terms, scope);
    expect(result.authorityGranted).toBe(false);
    return result.alternatives.find(row => row.key === result.proposal);
  }
  it("finds the whole-unit threshold without supplied reductions and remains invariant to row order", () => {
    expect(select("0")).toMatchObject({ offer: "lake", dueNow: "44", deferred: "0" });
    for (let due = 1; due <= 14; due++) {
      const expected = { offer: "pine", dueNow: String(44 - due), deferred: String(due + 4),
        trigger: "on-collection", worst: { balance: "100" } };
      expect(select(String(due))).toMatchObject(expected);
      expect(select(String(due), { reversed: true })).toMatchObject(expected);
    }
    expect(select("15")).toBeUndefined();
  });
  it("withholds withdrawn terms, revocable receipts, reserved cash and expired offers", () => {
    expect(select("3", { offer: { Status: "withdrawn" } })).toBeUndefined();
    expect(select("3", { cash: { "Irrevocable receipt": "no" } })).toBeUndefined();
    expect(select("3", { offer: { "Reserve deferred": "yes" } })).toBeUndefined();
    expect(select("3", { offer: { "Valid until": new Date(scope.now - 1).toISOString() } })).toBeUndefined();
  });
  it("binds both source versions and rejects merged scopes, duplicate labels, unknown columns and cached formulas", () => {
    const edits: Parameters<typeof quoteWorkbook>[2][] = [{ duplicate: true }, { hidden: true }, { formula: true }, { extra: true },
      { cash: { Opportunity: "elsewhere" } }, { offer: { Currency: "EUR" } }, { cash: { "cash floor minor": "0" } },
      { offer: { "Price minor": "1e2" } }];
    for (const edit of edits) expect(compare("3", edit).quotes).toBeNull();
    const current = source(quoteWorkbook(terms.commitBy, "3"), "next");
    for (const patch of [{ documentId: "other" }, { byteSha256: previous.byteSha256 }, { versionId: "first" }]) {
      expect(inspectSourcingRevision(previous, { ...current, ...patch }, new Date(scope.now).toISOString()).quotes).toBeNull();
    }
    expect(inspectSourcingRevision(previous, current, terms.commitBy).quotes).toBeNull();
  });
});

it("accounts for every variant on overflow and never ranks a truncated book", () => {
  const { terms, scope, at, quote } = commercialFixture();
  const methods = Array.from({ length: 7 }, (_, i) =>
    ({ ...quote, kind: "option", id: "option" + i, exerciseBy: at(15), feeMinor: "1" }));
  const select = (id: string, n: number) => ({
    id, kind: "license", delivery: "select", price: "100", displaced: "0", expiresAt: at(25),
    flexibility: { reductions: Array.from({ length: n }, (_, i) => String(i + 1)),
      premium: "1", allowReceiptCondition: true, reserveRegardless: false },
  });
  const offers = [select("east", 8), select("west", 7)];
  const tail = { id: "tail", kind: "smaller", delivery: "all", price: "1", displaced: "0", expiresAt: at(25) };
  const book = { ...terms, start: "500", held: "0", reliefAvailable: 1, reliefUnitCost: "0", spendingLimit: "500", lossLimit: "500",
    collection: { ...terms.collection, amount: "300" }, methods, offers };
  // Independently show feasibility of every row, including the cheaper last one.
  const prefix = propose(book, scope), extra = propose({ ...book, offers: [tail] }, scope);
  expect(prefix.alternatives.filter(a => !a.reasons.length)).toHaveLength(256);
  expect(extra.alternatives.filter(a => !a.reasons.length)).toHaveLength(1);
  expect([prefix.comparison.winningFact?.surplus, extra.comparison.winningFact?.surplus]).toEqual(["200", "299"]);
  for (const order of [[...offers, tail], [tail, ...offers.reverse()]]) {
    const result = proposeCommercialChoices({ ...book, offers: order }, scope);
    expect(result).toEqual({ status: "hold", reason: "alternative-limit", authorityGranted: false,
      coverage: { total: 257, examined: 0, unresolved: 257, limit: 256, resume: "recheck-complete-book" } });
  }
  expect(prefix).toMatchObject({ coverage: { total: 256, examined: 256, unresolved: 0, limit: 256 } });
});
