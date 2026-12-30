import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { sha256 } from "@finnor/planning";
import { commercialFixture } from "../helpers/commercial-choices";
import { proposeCommercialChoices, resumeCommercialChoices, type CommercialOwners } from "../../packages/orchestration/src/commercial-choices";
import { discoverOpportunities, observeDiscoveryWake, type DiscoveryOwners, type DiscoveryInput, type DiscoveryFact,
  type DiscoveryMember } from "../../packages/orchestration/src/mandate-discovery";

// Generated owner inputs at the existing commercial boundary. No HTTP impersonation.
const hour = 3_600_000, start = Date.UTC(2026, 8, 1);
const h = (n: number) => start + n * hour;
const now = h(3);
const { terms: initial, scope } = commercialFixture(now);
const terms = { ...initial, start: "500", reliefAvailable: 1 };
const id = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const actor = id(2);
const ctx = { tenantId: id(1), userId: actor, employeeId: actor, role: "owner", authorityRevision: 7 } as const;
const binding = { tenantId: ctx.tenantId, principalId: actor, workId: id(3), decisionId: "decision" };
const review = { ...scope, scope: binding, rightsRevision: "7", purpose: "sourcing", basis: "source-v2",
  budget: { ...scope.budget, deadline: new Date(h(7)).toISOString() } };
const subject = { ...binding, workInputId: id(4), entityId: id(5), grant: "planning-only",
  rightsRevision: 7, mandateRevision: 1, purpose: review.purpose, source: review.basis,
  commercialUnit: terms.unit, requiredOrigin: "service-order",
  currency: "USD", scale: 2, periodStart: start, periodEnd: h(24), deadline: h(7) };
const service: DiscoveryMember = { entityId: subject.entityId, id: id(6), origin: "service-order", family: "service",
  owner: "planner", disposition: "offered" };
function fact(data: DiscoveryFact["data"], member = service.id, version = "1"): DiscoveryFact {
  const ref = { owner: data.kind === "crew" || data.kind === "prior-crew" ? "capacity" : "terms", id: member + "-" + data.kind,
    version, contentDigest: sha256(data).slice(7) };
  return { member, ref, knownAt: h(2), effectiveAt: h(1), expiresAt: h(6), data };
}
const order = fact({ kind: "order", signed: true, clause: "O1 §2", due: h(2), durationHours: 2,
  valueMinor: "8800000", creditMinor: "100000" });
const amendment = fact({ kind: "amendment", parent: order.ref, clause: "W2 §1", due: h(5),
  companyAccepted: true, customerAccepted: true }, service.id, "2");
const reversal = fact({ kind: "reversal", parent: amendment.ref, clause: "V3 §1",
  companyAccepted: true, customerAccepted: true }, service.id, "3");
const ready = [fact({ kind: "power", ready: true }), fact({ kind: "equipment", ready: true }),
  fact({ kind: "acceptance", conditionsMet: true, performedAt: null })];
// One-hour slots start at the given instant. Existing reservations are immutable.
const crew = fact({ kind: "crew", granted: true, starts: [0, 1, 2, 3, 4].map(h),
  occupied: ["5900000", "5800000", "4200000"].map((valueMinor, i) => ({ at: h(i), valueMinor })) });
const restored = [order, amendment, ...ready, crew];

function input(expected: DiscoveryFact[], roster = [service], observed = expected, subjectScope = subject): DiscoveryInput {
  const coverage = roster.map(row => ({ member: row.id, complete: true, register: "register",
    expected: expected.filter(f => f.member === row.id).map(f => ({
      kind: f.data.kind, ref: f.ref, digest: sha256({ scope: subjectScope, fact: f }),
    })) }));
  return { ctx, signal: new AbortController().signal,
    mandate: { scope: subjectScope, roster, maxReviews: 32, sweepAt: h(4), observations: [],
      now: () => now, current: () => true },
    cut: { scope: subjectScope, knowledgeAt: now, expiresAt: h(6), coverage, facts: observed,
      cutDigest: sha256({ expected, observed, subjectScope }) } };
}
function present(observation: DiscoveryInput) {
  const owners: CommercialOwners = { current: () => true, inquire: () => null, boundTerm: () => null, observation };
  return proposeCommercialChoices(terms, review, owners);
}

it("abstains on an omitted amendment, restores one slot pair, then withdraws only the pending proposal", () => {
  const gap = present(input(restored, [service], restored.filter(f => f !== amendment)));
  expect(gap).toMatchObject({ status: "hold", reason: "discovery-unresolved", authorityGranted: false,
    discovery: { candidates: [], rows: [{ status: "pending", explanations: [{
      missing: { field: "amendment", owner: "terms" }, service: { due: null, obligation: "open" },
    }] }] } });
  if (!("discovery" in gap) || !gap.discovery) throw Error("Missing abstention");
  const before = gap.discovery.rows[0]!.explanations[0]!.service!;
  expect(before).toMatchObject({ clause: "O1 §2", creditExposureMinor: "100000" });
  expect(before.options.find(o => o.step === "stage")?.status).toBe("blocked");
  const corrected = input(restored);
  corrected.mandate.previous = gap.discovery;
  const revised = present(corrected);
  expect(revised).toMatchObject({ authorityGranted: false, discovery: { coverage: { eligible: 1 },
    rows: [{ range: { upperMinor: "8800000" }, explanations: [{ service: {
      due: h(5), slots: [h(3), h(4)], clause: "W2 §1", displacedMinor: "0" } }] }] } });
  if (!("discovery" in revised) || !revised.discovery) throw Error("Missing revision");
  const previous = revised.discovery;
  expect(previous.rows[0]!.explanations[0]!.service!.options.find(o => o.step === "stage")?.status).toBe("review-only");
  expect(previous.candidates).toEqual([previous.rows[0]!.revision]);
  expect(previous.rows[0]!.supersedes).toBe(gap.discovery.rows[0]!.revision);
  const undone = input([...restored, reversal]);
  undone.mandate.previous = previous;
  expect(present(undone)).toMatchObject({ status: "hold", discovery: {
    candidates: [], withdrawn: [{ revision: previous.candidates[0], pending: "cancel-dependent-only", attempted: "reconcile" }],
    rows: [{ status: "excluded", explanations: [{ service: {
      due: h(2), clause: "V3 §1", obligation: "open", slots: [] } }] }],
  } });
});

function observed(o: DiscoveryInput) {
  const result = present(o);
  if (!("discovery" in result) || !result.discovery) throw Error("Expected scoped observation");
  return result.discovery;
}

it("rejects the same apparent miss under an accepted exception without cancelling the duty", () => {
  const exception = fact({ kind: "exception", clause: "E2 §4", parent: order.ref,
    companyAccepted: true, customerAccepted: true, excludesMiss: true, from: h(1), until: h(4) });
  const original = [order, ...ready, crew];
  expect(observed(input(original)).rows[0]?.reason).toBe("original-performance-review");
  const excused = observed(input([...original, exception]));
  expect(excused).toMatchObject({ candidates: [], nextWake: h(4), rows: [{ status: "excluded",
    reason: "accepted-exception", explanations: [{ service: { due: h(2), clause: "E2 §4", obligation: "open" } }] }] });
  if (exception.data.kind !== "exception") throw Error();
  for (const data of [{ ...exception.data, until: now }, { ...exception.data, parent: amendment.ref },
    { ...exception.data, customerAccepted: false }])
    expect(observed(input([...original, fact(data)])).rows[0]?.status).toBe("pending");
});

it("holds unsigned terms, uncovered performance, unknown power, equipment and occupied or split slots", () => {
  if (crew.data.kind !== "crew" || amendment.data.kind !== "amendment") throw Error();
  const noHours = fact({ ...crew.data, starts: [h(0), h(1), h(2)] }, service.id, "2");
  const busy = fact({ ...crew.data, occupied: [...crew.data.occupied, { at: h(4), valueMinor: "4200000" }] });
  const zero = fact({ ...crew.data, occupied: [{ at: h(3), valueMinor: "0" }] });
  const options: [DiscoveryFact[], string][] = [
    [[order, fact({ ...amendment.data, customerAccepted: false }), ...ready, crew], "accepted-amendment"],
    [[order, amendment, ...ready, noHours], "consecutive-crew"],
    [[order, amendment, ...ready, busy], "uncommitted-crew"],
    [[order, amendment, ...ready, zero], "uncommitted-crew"],
    [[order, amendment, ...ready, fact({ ...crew.data, starts: [h(3), h(5)] })], "consecutive-crew"],
    [[order, amendment, ...ready, { ...crew, ref: { ...crew.ref, owner: amendment.ref.owner } }], "crew"],
    [[order, amendment, ...ready.filter(f => f.data.kind !== "acceptance"), crew], "acceptance"],
    [[order, amendment, ...ready.filter(f => f.data.kind !== "power"), crew], "power"],
    [[order, amendment, ...ready.filter(f => f.data.kind !== "equipment"), crew], "equipment"],
  ];
  for (const [facts, field] of options) {
    expect(observed(input(facts))).toMatchObject({ candidates: [],
      rows: [{ status: "pending", explanations: [{ missing: { field } }] }] });
  }
  const conflict = observed(input([order, amendment, ...ready, busy]));
  expect(conflict.rows[0]?.explanations[0]?.service?.displacedMinor).toBe("4200000");
  const performed = fact({ kind: "acceptance", performedAt: h(2), conditionsMet: true });
  expect(observed(input([order, performed])).rows[0]?.reason).toBe("service-already-performed");
});

it("keeps authorization in the owner, rejects stale pins, and never lets untrusted annexes carry observations", () => {
  const absent = observed(input([]));
  expect(absent.rows[0]?.explanations[0]?.service).toMatchObject({ obligation: "unknown", creditExposureMinor: null });
  const o = input(restored);
  const deny = { status: "hold", reason: "source-or-consent-changed", authorityGranted: false };
  for (const ctx of [{ ...o.ctx, role: "participant" as const }, { ...o.ctx, authorityRevision: 8 },
    { ...o.ctx, tenantId: id(99) }, { ...o.ctx, employeeId: id(77) }])
    expect(present({ ...o, ctx })).toEqual(deny);
  for (const scope of [{ ...subject, workInputId: id(99) }, { ...subject, grant: "revoked" },
    { ...subject, entityId: id(98) }, { ...subject, purpose: "other" }, { ...subject, scale: 0 }])
    expect(present({ ...o, cut: { ...o.cut, scope } })).toEqual(deny);
  expect(present({ ...o, cut: { ...o.cut, expiresAt: now } })).toEqual(deny);
  expect(present({ ...o, cut: { ...o.cut, facts: [...restored, fact(crew.data, "unauthorized")] } })).toEqual(deny);
  const modified = structuredClone(restored);
  modified[1]!.ref.version = "invented";
  expect(observed(input(restored, [service], modified)).rows[0]?.status).toBe("pending");
  const missing = input(restored);
  missing.cut.coverage[0]!.complete = false;
  expect(observed(missing).rows[0]?.status).toBe("pending");
  expect(present({ ...o, mandate: { ...o.mandate, current: () => false } })).toEqual(deny);
  let authorized = true;
  const owners: CommercialOwners = { current: () => true, observation: { ...o,
    mandate: { ...o.mandate, current: () => authorized } }, boundTerm: () => { authorized = false; return null; },
    inquire: () => null };
  expect(proposeCommercialChoices(terms, review, owners)).toEqual(deny);
  expect(proposeCommercialChoices({ ...terms, observation: o.cut }, review)).toMatchObject({
    status: "hold", reason: "unsupported-or-contradictory-terms" });
  const abort = new AbortController();
  abort.abort();
  expect(() => present({ ...o, signal: abort.signal })).toThrow();
});

it("prices a decision-changing check including review and delay and rejects late or dominated quotes", () => {
  const gap = input(restored, [service], restored.filter(f => f !== amendment));
  const q = { member: service.id, field: "amendment", method: "retained-copy", waitMs: 500, reviewMs: 500,
    expiresAt: h(4), costMinor: "8000", reviewCostMinor: "1500", delayCostMinor: "500", upsideMinor: "120000" };
  gap.mandate.observations = [q, { ...q, method: "stale", costMinor: "0", expiresAt: now + 1000 },
    { ...q, method: "costly", costMinor: "6000", reviewCostMinor: "5500" }];
  expect(observed(gap).rows[0]?.explanations[0]?.missing).toEqual({
    owner: "terms", field: "amendment", permission: "read", expiresAt: h(4) - 1000,
    check: { method: "retained-copy", waitMs: 500, reviewMs: 500, costMinor: "10000",
      breakEvenStrictlyAbove: { numerator: "1", denominator: "12" } } });
});

const line = { invoiceLineId: "invoice-17", arm: "FINNOR" as const };
const billing: DiscoveryMember = { entityId: subject.entityId, id: id(10), origin: "fulfilment", owner: "billing", family: "revenue", disposition: "offered",
  line: { ...line, invoiceLineId: "service-line" } };
const spend: DiscoveryMember = { entityId: subject.entityId, id: id(11), origin: "supplier-lot", owner: "procurement", family: "spending", disposition: "offered", line };
const contract: DiscoveryMember = { entityId: subject.entityId, id: id(12), origin: spend.origin, owner: "contracts", family: "contract", disposition: "offered" };
const debt: DiscoveryMember = { entityId: subject.entityId, id: id(13), origin: "facility", owner: "treasury", family: "financing", disposition: "offered" };
const target: DiscoveryMember = { entityId: subject.entityId, id: id(14), origin: "target-1", owner: "research", family: "acquisition", disposition: "offered" };
const positivePrice = { kind: "revenue", invoiceLineId: "service-line", signed: true, superseded: false,
  concessionsComplete: true, unitPriceMinor: "12000", eligibleUnits: "10", fulfilled: "10", invoicedMinor: "100000",
  concessionsMinor: "200", returnsMinor: "300", lossesMinor: "400", addedCostMinor: "100" } as const;
const invoice = { kind: "spending", lineId: "invoice-17", paidMinor: "18000000", payableMinor: "7000000",
  creditedMinor: "2000000", reversedMinor: "1000000", paid: true, settled: false, duplicate: false } as const;
const tier = { kind: "contract", signed: true, disputed: false, invoiceCovered: false, periodStart: start, periodEnd: h(24),
  tierMinor: "10000", volume: "1100", exclusions: "50", filedMinor: "300000", costMinor: "200000", fileBy: h(5) } as const;
const facility = { kind: "financing", resetAt: h(6), resetChargesMinor: "0", interestSavedMinor: "1200000", costMinor: "50000",
  quoteUntil: h(4), terms: {
    grossDebt: "40000000", nettedCash: "0", baseEbitda: "10000000", supportedAdditions: "0", eligibleCharges: "5000000",
    addBackCapBps: 0, lender: { leverageBps: 42500, coverageBps: 20000 }, committee: { leverageBps: 40000, coverageBps: 20000 },
    fundCash: "4000000", protectedCash: "3000000", priorOutflow: "500000", otherwiseDue: "500000",
    cashRepayment: "0", freshEquity: "0", concession: "0", debtFundedFees: "0", priceStep: "100",
  } } as const;
const research = { kind: "acquisition", programmeId: id(21), artifactId: id(22), digest: sha256("test").slice(7),
  attested: true, conflict: false, netMinor: "1700000",
  controllerReview: { owner: "controller", version: "1", id: "review", contentDigest: sha256("economics").slice(7) } } as const;
function bilateral(): NonNullable<DiscoveryInput["mandate"]["bilateral"]> {
  const effort = { sourcingMs: 1, diligenceMs: 2, reviewMs: 3, recoveryMs: 0, remoteCalls: 0, toolUnits: 0, modelTokens: 0 };
  const time = (n: number) => new Date(h(n)).toISOString();
  return {
    roster: [{ companyId: target.id, economicUnit: target.origin, eligible: true, disposition: "offered", effort }],
    projection: { programmeId: research.programmeId, workId: subject.workId, workRevision: subject.workInputId,
      originalDeadline: time(6), status: "COMPLETE", frozenCut: { eligibleCompanyIds: [target.id] },
      candidates: [{ company_id: target.id, disposition: "QUALIFIED", artifact_id: research.artifactId }],
      artifacts: [{ artifactId: research.artifactId, workRef: subject.workId, workRevision: subject.workInputId,
        originationClass: "CREATED_BILATERAL", contentDigest: research.digest, knowledgeTime: time(1),
        validityAndExpiry: { validFrom: time(1), expiresAt: time(5) }, terms: { companyId: target.id } }] },
    acceptedByOwner: () => ({ receipt: "owner-receipt", acceptedAt: time(2) }),
  };
}

it("checks each family against the prior roster and rejects the paired counterexample", () => {
  type Data = DiscoveryFact["data"];
  const cases: [DiscoveryMember, Data, string, Data, string][] = [
    [billing, positivePrice, "19000", { ...positivePrice, fulfilled: "9" }, "control-or-ineligible-fulfillment"],
    [spend, invoice, "10000000", { ...invoice, settled: true }, "unpaid-duplicate-or-settled"],
    [contract, tier, "10000000", { ...tier, invoiceCovered: true }, "unsigned-disputed-or-covered"],
    [debt, facility, "1150000", { ...facility, terms: { ...facility.terms, debtFundedFees: "100" } }, "committee"],
    [target, research, "1700000", { ...research, conflict: true }, "conflicted-or-unattested"],
  ];
  for (const [row, pass, value, reject, reason] of cases) {
    const positive = input([fact(pass, row.id)], [row]);
    positive.mandate.bilateral = bilateral();
    expect(observed(positive)).toMatchObject({ authorityGranted: false, permittedAction: "internal-review-only",
      rows: [{ owner: row.owner, status: "eligible", range: { lowerMinor: "0", upperMinor: value } }] });
    const negative = input([fact(reject, row.id, "2")], [row]);
    negative.mandate.bilateral = bilateral();
    expect(observed(negative)).toMatchObject({ candidates: [], rows: [{ owner: row.owner, reason, status: "excluded" }] });
    expect(observed(input([], [row])).rows[0]?.explanations[0]?.missing).toEqual({
      field: row.family + ".current", permission: "read", owner: row.owner, expiresAt: h(4) });
  }
});

it("keeps missing terms, invalid funding, expiring claims and unsupported research out of selection", () => {
  const cases: [DiscoveryMember, DiscoveryFact["data"], string][] = [
    [billing, { ...positivePrice, concessionsComplete: false }, "evidence-required"],
    [billing, { ...positivePrice, superseded: true }, "control-or-ineligible-fulfillment"],
    [spend, { ...invoice, duplicate: true }, "unpaid-duplicate-or-settled"],
    [spend, { ...invoice, paid: false }, "unpaid-duplicate-or-settled"],
    [contract, { ...tier, disputed: true }, "unsigned-disputed-or-covered"],
    [contract, { ...tier, fileBy: now }, "claim-window-elapsed"],
    [debt, { ...facility, quoteUntil: now }, "quote-expired"],
    [debt, { ...facility, resetChargesMinor: "100" }, "lender"],
    [debt, { ...facility, terms: { ...facility.terms, debtFundedFees: "1" } }, "evidence-required"],
    [debt, { ...facility, terms: { ...facility.terms, freshEquity: "100" } }, "restricted-liquidity"],
    [target, { ...research, controllerReview: null }, "evidence-required"],
    [target, research, "evidence-required"],
  ];
  for (const [row, data, reason] of cases)
    expect(observed(input([fact(data, row.id)], [row]))).toMatchObject({ candidates: [], rows: [{ reason }] });
  const malformed = input([fact({ ...research, digest: "not-a-digest" }, target.id)], [target]);
  const spoofedOwner = bilateral();
  spoofedOwner.projection!.artifacts[0]!.contentDigest = "not-a-digest";
  malformed.mandate.bilateral = spoofedOwner;
  expect(present(malformed)).toEqual({ status: "hold", reason: "source-or-consent-changed", authorityGranted: false });
  const researchOnly = input([fact(research, target.id)], [target]);
  researchOnly.mandate.bilateral = { ...bilateral(), acceptedByOwner: () => null };
  expect(observed(researchOnly).rows[0]?.explanations[0]?.missing?.field).toBe("independent-acceptance");
});

it("groups by economic origin before pricing, preserves both explanations, and only withdraws the corrected group", () => {
  const roster = [contract, billing, spend];
  const records = [fact(tier, contract.id), fact(invoice, spend.id), fact(positivePrice, billing.id)];
  const observation = input(records, roster);
  const first = observed(observation);
  expect(first.coverage).toMatchObject({ offered: 3, origins: 2, eligible: 2, duplicates: 1, outstanding: 0 });
  expect(first.rows[1]).toMatchObject({ origin: "supplier-lot", range: { upperMinor: "10000000" },
    explanations: [{ family: "spending" }, { family: "contract" }] });
  expect(Object.isFrozen(first.rows[1]!.explanations[0])).toBe(true);
  expect(observed({ ...observation, mandate: { ...observation.mandate, previous: first } })).toEqual(first);
  const reordered = input(records, [...roster].reverse());
  reordered.cut.facts = [...records].reverse();
  expect(observed(reordered)).toEqual(first);
  const correction = input([records[0]!, records[2]!, fact({ ...invoice, creditedMinor: "2100000" }, spend.id, "2")], roster);
  correction.mandate.previous = first;
  correction.mandate.sweepAt = h(5); // A later sweep must not reprice unchanged lines.
  const changed = observed(correction);
  expect(changed.rows[0]).toEqual(first.rows[0]);
  expect(changed.rows[1]).toMatchObject({ reason: "conflicting-origin-values", range: null, supersedes: first.rows[1]!.revision });
  expect(changed.withdrawn).toEqual([{ revision: first.rows[1]!.revision, pending: "cancel-dependent-only", attempted: "reconcile" }]);
  expect(changed.candidates).toEqual([first.rows[0]!.revision]);
  const separate = input(records, [{ ...contract, origin: "supplier-lot-other" }, billing, spend]);
  expect(observed(separate).coverage).toMatchObject({ eligible: 3, duplicates: 0 });
});

it("keeps refused, denied, missing, excluded and unfinished cases through a bounded resume", () => {
  const others = (["refused", "denied", "excluded", "unfinished"] as const).map((disposition, i) =>
    ({ ...billing, disposition, id: id(50 + i), origin: "x" + i }));
  const partial = input([fact(invoice, spend.id)], [spend, billing, ...others]);
  partial.mandate.maxReviews = 1;
  const first = observed(partial);
  expect(first.coverage).toMatchObject({ offered: 6, origins: 6, investigated: 1, cursor: 1, remainingReviews: 0 });
  expect(first.nextWake).toBe(now);
  partial.mandate.previous = first;
  partial.mandate.maxReviews = 10;
  const final = observed(partial);
  expect(final.coverage).toMatchObject({ offered: 6, investigated: 2, cursor: null, outstanding: 2, excluded: 3, eligible: 1 });
  expect(final.dispositions.map(e => e.disposition)).toEqual(["pending", "eligible", "refused", "denied", "excluded", "unfinished"]);
});

it("makes progress past the first missing read with one review per step", () => {
  const o = input([fact(invoice, spend.id)], [billing, spend]);
  o.mandate.maxReviews = 1;
  o.mandate.previous = observed(o);
  expect(o.mandate.previous.coverage.cursor).toBe(1);
  const second = observed(o);
  expect(second.coverage).toMatchObject({ cursor: null, investigated: 2, outstanding: 1, eligible: 1 });
  expect(second.dispositions.map(v => v.disposition)).toEqual(["pending", "eligible"]);
});

it("rejects a settled duplicate even when the parallel tier still promises the credit", () => {
  const correction = input([fact(tier, contract.id), fact({ ...invoice, settled: true }, spend.id, "2")], [spend, contract]);
  expect(observed(correction)).toMatchObject({ candidates: [], rows: [{ status: "pending", range: null }] });
});

it("cannot shed the discovery binding on interruption or transfer it to another entity", () => {
  const source = input(restored);
  const result = present(source);
  if (result.status !== "proposal" || !result.discovery) throw Error("Expected scoped proposal");
  const previous = () => ({ ...review, ...result.assumptions });
  const owners: CommercialOwners = { current: () => true, inquire: () => null, boundTerm: () => null };
  expect(resumeCommercialChoices(terms, review, owners, previous)).toMatchObject({ status: "hold" });
  const other = { ...subject, entityId: id(55) };
  const different = input(restored, [{ ...service, entityId: other.entityId }], restored, other);
  expect(observed(different).rows[0]!.overlap).not.toBe(result.discovery.rows[0]!.overlap);
  expect(resumeCommercialChoices(terms, review, { ...owners, observation: different }, previous)).toMatchObject({ status: "hold" });
  expect(resumeCommercialChoices(terms, review, { ...owners, observation: source }, previous)).toMatchObject({
    status: "proposal", basis: result.basis, authorityGranted: false });
  const revised = input([...restored, reversal]);
  revised.mandate.previous = result.discovery;
  expect(resumeCommercialChoices(terms, review, { ...owners, observation: revised }, previous)).toMatchObject({
    status: "hold", discovery: { candidates: [] } });
  revised.cut.cutDigest = source.cut.cutDigest;
  expect(present(revised)).toEqual({ status: "hold", reason: "source-or-consent-changed", authorityGranted: false });
});

it("rejects ambiguous invoice identities and a bilateral alias that shares an accepted unit", () => {
  const alias = { ...spend, id: id(31), origin: "other" };
  const duplicate = input([fact(invoice, spend.id), fact(invoice, alias.id)], [alias, spend]);
  expect(present(duplicate)).toEqual({ status: "hold", reason: "source-or-consent-changed", authorityGranted: false });
  const prospective = input([fact(research, target.id)], [target]);
  const owner = bilateral();
  prospective.mandate.bilateral = { ...owner, roster: [...owner.roster, { ...owner.roster[0]!, companyId: id(30) }] };
  expect(observed(prospective)).toMatchObject({ candidates: [], rows: [{ status: "excluded", reason: "bilateral-alias" }] });
});

it("requires a service window in the mandate period and a current crew grant", () => {
  if (amendment.data.kind !== "amendment") throw Error();
  const outside = fact({ ...amendment.data, due: subject.periodEnd + 1 });
  expect(observed(input([order, outside, ...ready, crew]))).toMatchObject({ candidates: [], rows: [{ status: "pending" }] });
  expect(observed(input([order, amendment, ...ready, { ...crew, expiresAt: now }]))).toMatchObject({
    candidates: [], rows: [{ status: "expired", reason: "expired-crew" }] });
});

it("loses research eligibility if the bilateral reader disappears, even on a cached projection", () => {
  const opportunity = input([fact(research, target.id)], [target]);
  opportunity.mandate.bilateral = bilateral();
  const first = observed(opportunity);
  expect(first.candidates).toHaveLength(1);
  opportunity.mandate.previous = first;
  opportunity.mandate.bilateral = { ...bilateral(), acceptedByOwner: () => null };
  expect(observed(opportunity)).toMatchObject({ candidates: [],
    rows: [{ status: "pending", explanations: [{ missing: { field: "independent-acceptance" } }] }] });
  delete opportunity.mandate.bilateral;
  expect(observed(opportunity)).toMatchObject({ candidates: [],
    withdrawn: [{ revision: first.candidates[0] }],
    rows: [{ status: "pending", explanations: [{ missing: { field: "bilateral-roster" } }] }] });
});

it("retains the amended duty on a capacity correction before review", () => {
  if (crew.data.kind !== "crew") throw Error();
  const readySet = observed(input(restored));
  const lost = input([order, amendment, ...ready, fact({ ...crew.data, granted: false }, service.id, "2")]);
  lost.mandate.previous = readySet;
  expect(observed(lost)).toMatchObject({ candidates: [], withdrawn: [{ revision: readySet.candidates[0] }],
    rows: [{ status: "pending", explanations: [{ missing: { owner: "capacity", field: "crew" },
      service: { obligation: "open", due: h(5), clause: "W2 §1" } }] }] });
});

it("finds the joint window and capacity gain and distinguishes overlapping off-grid commitments", () => {
  if (crew.data.kind !== "crew" || order.data.kind !== "order" || amendment.data.kind !== "amendment") throw Error();
  const prior = fact({ kind: "prior-crew", starts: [h(0), h(1), h(2)] });
  const joint = observed(input([...restored, prior]));
  expect(joint.rows[0]!.explanations[0]!.service?.interaction).toEqual({
    ordinaryMinor: "0", capacityOnlyMinor: "0", termsOnlyMinor: "0", togetherMinor: "8800000", jointOnly: true });
  const later = fact({ ...amendment.data, due: h(6) });
  // Independently varied quotation with half-hour slot boundaries, one incumbent straddling two slots.
  const different = fact({ ...order.data, clause: "North §9", valueMinor: "7135901" });
  if (later.data.kind !== "amendment") throw Error();
  const signed = fact({ ...later.data, parent: different.ref, clause: "Add. VII" });
  const newCrew = { ...crew.data, starts: [h(3.5), h(4.5)], occupied: [] };
  const blocked = { ...newCrew, occupied: [{ at: h(4), valueMinor: "1130000" }] };
  const cases = [
    { data: newCrew, eligible: true }, { data: blocked, eligible: false },
    { data: { ...newCrew, starts: [h(3), h(5)] }, eligible: false },
    { data: { ...newCrew, occupied: [{ at: h(2.5), valueMinor: "1130000" }] }, eligible: true },
  ];
  let simpleErrors = 0, checkedErrors = 0;
  for (const { data, eligible } of cases) {
    const pop = input([different, signed, ...ready, fact(data)]);
    const naive = data.granted && data.starts.filter(t => t >= now && t + hour <= h(6)).length >= 2;
    const checked = observed(pop);
    simpleErrors += Number(naive !== eligible);
    checkedErrors += Number((checked.candidates.length === 1) !== eligible);
    if (data === blocked) expect(checked.rows[0]?.explanations[0]?.service?.displacedMinor).toBe("1130000");
    if (eligible) expect(checked.rows[0]?.range?.upperMinor).toBe("7135901");
  }
  expect({ simpleErrors, checkedErrors }).toEqual({ simpleErrors: 2, checkedErrors: 0 });
});

it("prevents a covered invoice from re-entering through a contract and preserves unrelated work", () => {
  const control = { ...contract, line: { ...line, arm: "CONTROL" as const } };
  const o = input([fact(tier, contract.id), fact(positivePrice, billing.id)], [control, billing]);
  expect(observed(o)).toMatchObject({ coverage: { eligible: 1, excluded: 1, outstanding: 0 },
    rows: [{ status: "eligible" }, { status: "excluded", reason: "control-line" }] });
});

it("orders permissible checks by the decision, last start and net cost while preserving missing sources", () => {
  const q = { member: spend.id, field: "spending.current", method: "archive", expiresAt: h(3.75),
    waitMs: 1000, reviewMs: 1000, costMinor: "1500", reviewCostMinor: "500", delayCostMinor: "0", upsideMinor: "55000" };
  const o = input([], [spend, billing, debt, service]);
  o.mandate.observations = [q, { ...q, method: "premium", costMinor: "10000" },
    { ...q, member: billing.id, field: "revenue.current", expiresAt: h(3.25), costMinor: "500" },
    { ...q, member: debt.id, field: "financing.current", expiresAt: now + 1999 },
    { ...q, member: service.id, field: "signed-order", upsideMinor: null, expiresAt: h(3.125) }];
  const ordered = observed(o);
  expect(ordered.evidenceRequests.map(r => [r.origin, r.check.method])).toEqual([
    [billing.origin, "archive"], [spend.origin, "archive"], [service.origin, "archive"]]);
  expect(ordered.coverage).toMatchObject({ outstanding: 4, investigated: 4, origins: 4 });
  expect(ordered.evidenceRequests[0]!.check.costMinor).toBe("1000");
  expect(ordered.candidates).toEqual([]);
  o.mandate.observations.reverse();
  expect(observed(o)).toEqual(ordered);
});

it("reconstructs a reversal in a new process, retains its duty, and suppresses the ordinary exception", () => {
  const original = observed(input(restored));
  const v3 = input([...restored, reversal]);
  // The subprocess has no database, ambient credentials, module state or worker cache.
  const child = spawnSync(process.execPath, ["--import", "tsx", "-e", `
    const { discoverOpportunities } = require("./packages/orchestration/src/mandate-discovery.ts");
    const { ctx, mandate, cut, now, previous } = JSON.parse(require("node:fs").readFileSync(0,"utf8"));
    const set = discoverOpportunities(ctx, { ...mandate, previous, now: () => now,
      current: p => p.cutDigest === cut.cutDigest && p.previous === previous.setDigest }, cut, new AbortController().signal);
    process.stdout.write(JSON.stringify(set));
  `], { input: JSON.stringify({ ctx, mandate: v3.mandate, cut: v3.cut, now, previous: original }),
    encoding: "utf8", timeout: 10_000, env: { NODE_ENV: "test", TZ: "UTC" } });
  expect(child.status, child.stderr).toBe(0);
  v3.mandate.previous = original;
  const v = observed(v3);
  expect(JSON.parse(child.stdout)).toEqual(v);
  expect(v.withdrawn.map(a => a.revision)).toEqual(original.candidates);
  v3.mandate.previous = JSON.parse(child.stdout);
  expect(observed(v3)).toEqual(v);
  const ex = fact({ kind: "exception", clause: "Reinstatement §12", parent: order.ref, companyAccepted: true,
    customerAccepted: true, excludesMiss: true, from: h(1), until: h(3.5) }, service.id, "4");
  const v4 = input([reversal, ...restored, ex]);
  v4.mandate.previous = v;
  expect(observed(v4)).toMatchObject({ candidates: [], withdrawn: [], rows: [{ reason: "accepted-exception",
    explanations: [{ service: { obligation: "open", clause: "Reinstatement §12" } }] }] });
});

it("publishes a reviewed origin once, then removes it from selection, operator and comparison after a lost reply", async () => {
  // Only the missing operating-cut, progress and review owners are supplied.
  const invoiced = fact(positivePrice, billing.id);
  const roster = [service, billing];
  const facts = [...restored, invoiced];
  let source = input(facts, roster, facts.filter(f => f !== amendment));
  let revision = 1;
  let head: NonNullable<Awaited<ReturnType<DiscoveryOwners["readMandateProgress"]>>> =
    { revision: 0, predecessor: null, latest: null };
  let loseReply = false, approved = false, stale = false;
  const ports: DiscoveryOwners = {
    readOperatingCut: async () => ({ cut: source.cut, revision }),
    readMandateProgress: async () => structuredClone(head),
    readReviews: async (_ctx, set) => approved ? set.rows.filter(r => r.status === "eligible").map(r => ({
      scopeDigest: set.scopeDigest, cutDigest: set.cutDigest, revision: stale ? sha256("older") : r.revision,
      reviewedAt: now, expiresAt: h(4), receipt: { ...order.ref, owner: id(77), id: "review-" + r.origin,
        contentDigest: sha256(r.revision).slice(7) },
    })) : [],
    appendMandateProgressTx: async (_scope, expected, event) => {
      if (head.revision !== expected || event.predecessor !== head.predecessor) return "conflict";
      head = { revision: expected + 1, predecessor: event.eventKey, latest: structuredClone(event) };
      if (loseReply) throw Error("lost after append");
      return "applied";
    },
  };
  const wake = (p = ports) => observeDiscoveryWake(ctx, source.mandate, p, source.signal);
  const first = await wake();
  expect(first?.set.coverage).toMatchObject({ outstanding: 1, eligible: 1 });
  expect(first?.handoff.selection).toEqual([]);
  approved = true;
  stale = true;
  expect((await wake())?.handoff.selection).toEqual([]);
  stale = false;
  const independent = await wake();
  expect(independent?.handoff.selection.map(r => r.origin)).toEqual([billing.origin]);
  source = input(facts, roster);
  revision++;
  const opened = await wake();
  expect(opened?.handoff.selection.map(r => r.origin)).toEqual([billing.origin, service.origin]);
  const before = opened!.handoff.selection[1]!;
  expect(before).toMatchObject({ range: { upperMinor: "8800000" }, crewSlots: [h(3),h(4)] });
  expect(opened!.handoff.authorityGranted).toBe(false);
  const oldHead = structuredClone(head);
  source = input([...facts, reversal], roster);
  revision++;
  loseReply = true;
  await expect(wake()).rejects.toThrow("lost after append");
  loseReply = false;
  const savedRevision = head.revision;
  const after = await wake();
  expect(after).toEqual(head.latest);
  expect(head.revision).toBe(savedRevision);
  expect(after?.handoff.selection.map(r => r.origin)).toEqual([billing.origin]);
  expect(after?.handoff.operator.find(r => r.origin === service.origin)).toMatchObject({
    reason: "extension-withdrawn", obligation: "open", status: "excluded" });
  expect(after?.handoff.comparison.find(r => r.origin === service.origin)).toMatchObject({
    estimate: null, supersedes: before.revision, recognition: "unverified" });
  expect(after?.handoff.withdrawn).toEqual([{ revision: before.revision, pending: "cancel-dependent-only", attempted: "reconcile" }]);
  expect(after?.handoff.selection[0]?.revision).toBe(independent?.handoff.selection[0]?.revision);
  expect(await wake({ ...ports, readMandateProgress: async () => oldHead })).toBeNull();
  expect(await wake({ ...ports, readOperatingCut: async () => null })).toBeNull();
  const restoredSource = input(facts, roster);
  expect(await wake({ ...ports, readOperatingCut: async () => ({ revision: revision-1, cut: restoredSource.cut }) })).toBeNull();
  expect(await wake({ ...ports, readOperatingCut: async () => ({ revision, cut: restoredSource.cut }) })).toBeNull();
  expect(head.revision).toBe(savedRevision);
  approved = false;
  const cancelled = await wake();
  expect(cancelled!.handoff.selection).toEqual([]);
  expect(cancelled!.handoff.withdrawn.some(w => w.revision === independent!.handoff.selection[0]!.revision)).toBe(true);
  const revokedAt = head.revision;
  expect(await wake()).toEqual(cancelled);
  expect(head.revision).toBe(revokedAt);
  // Disable observation while the service is still owed. Never rewrite history.
  const held = JSON.stringify(head);
  expect(await observeDiscoveryWake(ctx, { ...source.mandate, current: () => false }, ports, source.signal)).toBeNull();
  expect(JSON.stringify(head)).toBe(held);
});

it("resumes a shuffled 257-origin sweep without inventing a winner or dropping the final invoice", () => {
  const rows = Array.from({ length: 257 }, (_, i) => ({ ...billing, id: id(i + 201), origin: "lot" + (i + 1000),
    line: { ...line, invoiceLineId: "L" + i } }));
  const facts = rows.map(r => fact({ ...positivePrice, invoiceLineId: r.line.invoiceLineId }, r.id));
  const o = input(facts, rows);
  o.mandate.maxReviews = 256;
  const first = observed(o);
  expect(first.coverage).toMatchObject({ offered: 257, investigated: 256, eligible: 256,
    outstanding: 1, cursor: 256, remainingReviews: 0, holes: ["lot1256"] });
  const shuffled = input(facts, [...rows].reverse(), [...facts].reverse());
  shuffled.cut.cutDigest = o.cut.cutDigest;
  shuffled.mandate.maxReviews = 256;
  expect(observed(shuffled)).toEqual(first);
  shuffled.mandate.previous = first;
  shuffled.mandate.maxReviews = 1;
  const done = observed(shuffled);
  expect(done.coverage).toMatchObject({ offered: 257, investigated: 257, eligible: 257, cursor: null,
    outstanding: 0, excluded: 0, duplicates: 0, remainingReviews: 0 });
  expect(new Set(done.candidates).size).toBe(257);
  expect(done.candidates.slice(0, 256)).toEqual(first.candidates);
  expect(done.dispositions.map(d => d.member).sort()).toEqual(rows.map(r => r.id).sort());
});

it("does not let unchanged coverage holes starve a new source cut", () => {
  const first = input([fact(invoice, spend.id)], [billing, spend]);
  first.mandate.maxReviews = 1;
  const changed = input([fact({ ...invoice, creditedMinor: "2005000" }, spend.id, "2")], [billing, spend]);
  changed.mandate.previous = observed(first);
  changed.mandate.maxReviews = 1;
  expect(observed(changed)).toMatchObject({ coverage: { cursor: null, investigated: 2, outstanding: 1, eligible: 1 },
    rows: [{ status: "pending" }, { range: { upperMinor: "9995000" } }] });
});

it("retains the open duty if performance conflicts with customer acceptance or access changes during review", async () => {
  const o = input([order, fact({ kind: "acceptance", conditionsMet: false, performedAt: h(1) })]);
  expect(observed(o)).toMatchObject({ candidates: [], rows: [{ status: "pending", explanations: [{
    missing: { field: "customer-conditions" }, service: { obligation: "open" } }] }] });
  let allowed = true;
  const ports: DiscoveryOwners = {
    readMandateProgress: async () => ({ revision: 0, predecessor: null, latest: null }),
    readOperatingCut: async () => ({ cut: o.cut, revision: 1 }),
    readReviews: async () => { allowed = false; return []; },
    appendMandateProgressTx: async () => { throw Error("must not append after revocation"); },
  };
  expect(await observeDiscoveryWake(ctx, { ...o.mandate, current: () => allowed }, ports, o.signal)).toBeNull();
  expect(allowed).toBe(false);
});

it("reopens research on fresh independent acceptance and isolates a broken bilateral roster", () => {
  const o = input([fact(research, target.id), fact(positivePrice, billing.id)], [target, billing]);
  o.mandate.bilateral = { ...bilateral(), acceptedByOwner: () => null };
  const waiting = observed(o);
  expect(waiting.coverage).toMatchObject({ eligible: 1, outstanding: 1 });
  o.mandate.previous = waiting;
  o.mandate.bilateral = bilateral();
  const cleared = observed(o);
  expect(cleared.coverage).toMatchObject({ eligible: 2, outstanding: 0 });
  expect(cleared.rows[0]).toEqual(waiting.rows[0]);
  o.mandate.previous = cleared;
  o.mandate.bilateral.projection!.frozenCut!.eligibleCompanyIds.push(id(75));
  const blocked = observed(o);
  expect(blocked.rows[0]).toEqual(waiting.rows[0]);
  expect(blocked.rows[1]).toMatchObject({ status: "pending", explanations: [{
    missing: { field: "bilateral-roster" } }] });
  expect(blocked.withdrawn.map(x => x.revision)).toEqual([cleared.rows[1]!.revision]);
});

it("schedules the first known effective instant and rejects borrowed grants on resume", () => {
  const future = { ...fact(positivePrice, billing.id), effectiveAt: h(3.25) };
  const o = input([future], [billing]);
  const early = observed(o);
  expect(early).toMatchObject({ nextWake: future.effectiveAt, candidates: [] });
  o.mandate.previous = early;
  o.mandate.now = () => future.effectiveAt;
  expect(discoverOpportunities(o.ctx, o.mandate, o.cut, o.signal)?.coverage.eligible).toBe(1);
  // The independent commercial offer expired after ten seconds.
  expect(present(o)).toMatchObject({ status: "hold", reason: "source-or-consent-changed" });
  const result = present(input(restored));
  if (result.status !== "proposal" || !result.discovery) throw Error("Expected scoped proposal");
  for (const change of [{ grant: "other-basis" }, { mandateRevision: 2 }]) {
    const observation = input(restored, [service], restored, { ...subject, ...change });
    const resumed = resumeCommercialChoices(terms, review, {
      observation, current: () => true, inquire: () => null, boundTerm: () => null,
    }, () => ({ ...review, ...result.assumptions }));
    expect(resumed).toMatchObject({ status: "hold", authorityGranted: false });
  }
});

it("withdraws every use of a contradictory shared equipment record, including an unchanged cached member", () => {
  const second = { ...service, id:id(70), origin:"second-order" };
  const equipment = ready.find(f => f.data.kind === "equipment")!;
  const copy = restored.map(f => ({ ...f, member:second.id }));
  const bill = fact(positivePrice,billing.id);
  const roster = [service,second,billing];
  const first = observed(input([...restored,...copy,bill],roster));
  expect(first.candidates).toHaveLength(3);
  const before = structuredClone(first);
  const withdrawn = { ...fact({ kind:"equipment",ready:false },service.id,"2"), knownAt:now };
  const revised = input([...restored.map(f => f===equipment ? withdrawn : f),...copy,bill],roster);
  revised.mandate.previous = first;
  const result = observed(revised);
  const retained = first.rows.find(r => r.origin===billing.origin)!;
  expect(result.candidates).toEqual([retained.revision]);
  expect(result.rows.find(r => r.origin===billing.origin)).toEqual(retained);
  expect(result.withdrawn.map(w => w.revision).sort()).toEqual(first.candidates.filter(c => c!==retained.revision).sort());
  expect(result.withdrawn.every(w => w.pending==="cancel-dependent-only" && w.attempted==="reconcile")).toBe(true);
  expect(first).toEqual(before);
});

it("reopens every registered use on a missing or expired certificate and restores it after reconciliation", () => {
  const second = {...service,id:id(91),origin:"shared-production"};
  const roster = [service,second,billing];
  const bill = fact(positivePrice,billing.id);
  const shared = restored.map(f=>({...f,member:second.id}));
  const complete = [...restored,...shared,bill];
  const first = observed(input(complete,roster));
  const retained = first.rows.find(r=>r.origin===billing.origin)!;
  const equipment = ready.find(f=>f.data.kind==="equipment")!;
  const expired = complete.map(f=>f===equipment?{...f,expiresAt:now}:f);
  for (const broken of [input(complete,roster,complete.filter(f=>f!==equipment)),input(expired,roster)]) {
    broken.mandate.previous=first;
    const withdrawn = observed(broken);
    expect(withdrawn.candidates).toEqual([retained.revision]);
    expect(withdrawn.withdrawn.map(w=>w.revision).sort()).toEqual(first.candidates.filter(c=>c!==retained.revision).sort());
    const restoredCut = input(complete,roster);
    restoredCut.mandate.previous=withdrawn;
    const recovered = observed(restoredCut);
    expect(recovered.candidates).toHaveLength(3);
    expect(recovered.rows.find(r=>r.origin===billing.origin)).toEqual(retained);
  }
});

it("resumes beyond a full review page, then withdraws the last slot on a corrected availability register", () => {
  const rows = Array.from({length:256},(_,i) => ({ ...billing,id:id(1000+i),origin:"lot-"+i,line:{...line,invoiceLineId:"invoice-"+i} }));
  const facts = rows.map(m => fact({...positivePrice,invoiceLineId:m.line.invoiceLineId},m.id));
  const page = input([...facts,...restored],[...rows,service]);
  page.mandate.maxReviews = 256;
  const partial = observed(page);
  expect(partial.coverage).toMatchObject({ cursor:256,holes:[service.origin] });
  page.mandate.previous = partial;
  page.mandate.maxReviews = 1;
  const complete = observed(page);
  expect(complete.rows.at(-1)?.status).toBe("eligible");
  const replacement = fact({kind:"crew",granted:true,starts:[h(3),h(4)],occupied:[{at:h(4),valueMinor:"0"}]},service.id,"2");
  const correction = input([...facts,...restored.filter(f => f!==crew),replacement].reverse(),[service,...rows]);
  correction.mandate.previous = complete;
  correction.mandate.maxReviews = 1;
  const after = observed(correction);
  expect(after.withdrawn.map(w => w.revision)).toEqual([complete.rows.at(-1)?.revision]);
  expect(after.rows.slice(0,-1)).toEqual(complete.rows.slice(0,-1));
  expect(after.rows.at(-1)?.explanations[0]?.missing?.field).toBe("uncommitted-crew");
});
