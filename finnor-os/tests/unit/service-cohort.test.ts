import { randomUUID } from "node:crypto";
import { correctionRegister, discoverRepair } from "../../packages/orchestration/src/venture-repair";
import { replayRepair } from "../../packages/shared-types/src/repair-rule";
import { expect, it } from "vitest";
import { marketFixture } from "../../scripts/w4/market-fixture";
import { compileOperatingProgram } from "../../packages/private-equity/src/demand-to-business/compiler";
import { checkOperatingProgram } from "../../packages/private-equity/src/demand-to-business/checker";
import { COST_CATEGORIES, type CommercialEvent, type EffectObservation,
  type EventOriginal } from "../../packages/private-equity/src/demand-to-business/contracts";
import { projectOperatingProgram, serviceEvidence, reviewServiceHistory } from "../../packages/private-equity/src/demand-to-business/projection";

const hour = 3_600_000, now = Date.UTC(2027, 0, 1);
function open(f = marketFixture(now), start = now) {
  const { input, identity, ref, scope, source, iso, money, accountant, operator } = f;
  const program = compileOperatingProgram(input, identity, start);
  expect(checkOperatingProgram(input, program, identity, start).disposition).toBe("CHECKED_DEVELOPMENT");
  const events: EventOriginal[] = [], effects: EffectObservation[] = [];
  function record(body: CommercialEvent, authorId: string, role: EventOriginal["role"]) {
    const row: EventOriginal = { body, authorId, role, receivedAt: body.at, consentCurrent: true,
      ref: source(), evidenceClass: "CONTROLLED" };
    events.push(row);
    return row.ref.sourceId;
  }
  function cost(category: typeof COST_CATEGORIES[number], expense: string, itemId: string = category, hour = 15) {
    record({ scope, kind: "COST", at: iso(hour), category, expense: money(expense), cash: money(expense),
      additionalTerminalLiability: money("0"), accountingRef: ref("S7"), itemId,
      treatment: "NO_DUPLICATE_EXPENSE_OR_TERMINAL_LIABILITY" }, accountant, "ACCOUNTANT");
  }
  function sell(a: typeof program.assignedExposure[number], collect = true) {
    const { buyerId } = a, base = { ...a, scope };
    const amount = program.offers.find(o => o.id === a.offerId)!.unitPrice;
    const effect = (kind: EffectObservation["kind"]) => {
      const id = ref("S6");
      const funds = kind === "COLLECT" || kind === "REFUND";
      effects.push({ ...a, kind, ref: id, state: "VERIFIED", originalIdentityReadback: true,
        quantity: funds ? null : 1, amount: funds ? amount : null });
      return id;
    };
    effect("OFFER");
    record({ ...base, kind: "RESPONSE", response: "ACCEPTED", quantity: 1, at: iso(1) }, buyerId, "BUYER");
    const shipment = record({ ...base, kind: "DELIVERY", quantity: 1, at: iso(10),
      effectRef: effect("DELIVER") }, operator, "OPERATOR");
    const accepted = record({ ...base, kind: "DELIVERY_ACCEPTANCE", quantity: 1, at: iso(11),
      deliveredSourceIds: [shipment], accepted: true }, buyerId, "BUYER");
    if (collect) record({ ...base, kind: "COLLECTION", amount, at: iso(12), invoiceRef: ref("S1"),
      effectRef: effect("COLLECT"), accountingRef: ref("S7") }, accountant, "ACCOUNTANT");
    record({ ...base, kind: "RECOGNITION", amount, at: iso(13), acceptedSourceIds: [accepted],
      accountingRef: ref("S7"), accountingPolicySource: input.terms.accountingPolicySource }, accountant, "ACCOUNTANT");
    return { base, effect, amount };
  }
  function project(h = 40) {
    return projectOperatingProgram(input, program, events, effects, start + h * hour, true);
  }
  function close() {
    record({ kind: "TEST_CLOSED", scope, at: iso(37), originalPopulationSource: input.test.populationSource },
      input.test.independentObservationOwnerId, "INDEPENDENT_OBSERVER");
  }
  const read = (h = 40) => ({ input, program, originals: events, effects, projection: project(h), gaps: [] });
  return { program, events, effects, cost, sell, record, project, close, read, f };
}

it("does not advance from two delivered invoices to independent attribution before collection or warranty close", () => {
  const s = open();
  for (const a of s.program.assignedExposure) s.sell(a, false);
  for (const category of COST_CATEGORIES) s.cost(category, category === "FULFILLMENT" ? "1200" : "0");
  expect(s.project().accounting).toMatchObject({ recognizedMinor: "2000", collectedMinor: "0", receivableMinor: "2000" });
  expect(s.project().decision).toBe("HOLD_UNKNOWN");
  expect(serviceEvidence(s.program, s.project()).next).toBe("reconcile-collection");
});

it("retains an adverse cost conflict and blocks further sales even if the first statement looked profitable", () => {
  const s = open();
  for (const a of s.program.assignedExposure) s.sell(a);
  for (const category of COST_CATEGORIES) s.cost(category, category === "FULFILLMENT" ? "1200" : "0");
  expect(s.project().accounting.incrementalNetAfterTaxMinor).toBe("800");
  s.cost("FULFILLMENT", "2400");
  expect(s.project().decision).toBe("HOLD_UNKNOWN");
  expect(s.project().accounting.incrementalNetAfterTaxMinor).toBeNull();
});

function round(previous?: ReturnType<typeof open>, delay = 48) {
  const start = previous ? now + delay * hour : now;
  const f = marketFixture(start);
  if (previous) {
    Object.assign(f.scope, previous.f.scope, { businessAssignmentId: "later" });
    f.input.population.forEach((b, i) => {
      const p = previous.f.input.population[i]!;
      b.buyerId = p.buyerId;
      b.customerRef = p.customerRef;
      f.buyers[i] = previous.f.buyers[i]!;
    });
  }
  for (const p of f.input.population) p.customerRef.owner = "external_organization";
  const s = open(f, start);
  for (const a of s.program.assignedExposure) s.sell(a);
  for (const category of COST_CATEGORIES) {
    const expense = category === "FULFILLMENT" ? "1000" : category === "SUPPORT" ? "200"
      : category === "ACQUISITION" ? "100" : category === "HUMAN_TIME" ? "150" : "0";
    s.cost(category, expense);
  }
  s.close();
  return s;
}

it("requires a separate mature purchase after exit, reprices new labor, and reverses the decision on group displacement", () => {
  const first = round(), later = round(first), overlap = round(first, 12);
  expect(serviceEvidence(first.program, first.project(16)).next).toBe("service-warranty");
  expect(reviewServiceHistory([first.read()])).toMatchObject({
    assigned: 2, returningAccounts: 0, groupScenarioMinor: "550", decision: "test-independence" });
  expect(reviewServiceHistory([first.read(), overlap.read()])?.returningAccounts).toBe(0);
  const history = () => reviewServiceHistory([later.read(), first.read()]);
  expect(history()).toMatchObject({ assigned: 4, accepted: 4, outsideAccounts: 2, returningAccounts: 2,
    repeatOrdersWithNewOperators: 2, decision: "review-expansion", groupScenarioMinor: "1100",
    informedRenewalVerified: false, recognizedPortfolioProfitMinor: null, executionAuthorityGranted: false });
  later.cost("CANNIBALIZATION", "1150", "lost-rental");
  expect(history()).toMatchObject({ decision: "stop", groupScenarioMinor: "-50", netBeforeDisplacementMinor: "1100" });
  expect(reviewServiceHistory([first.read(), first.read()])).toMatchObject({ decision: "reconcile", groupScenarioMinor: null });
  expect(reviewServiceHistory([first.read(), { ...later.read(), gaps: ["stale"] }])).toMatchObject({
    decision: "reconcile", returningAccounts: null });
});

it("withdraws the healthy cohort when late warranty work appears and carries the remedy through shutdown", () => {
  const s = round(), { iso, money, scope } = s.f;
  const a = s.program.assignedExposure[0]!;
  const issue = { ...a, scope, kind: "SUPPORT" as const, issueId: "redo" };
  s.record({ ...issue, at: iso(41), state: "OPEN", residualLiability: money("600") }, a.buyerId, "BUYER");
  expect(s.project(40).accounting.incrementalNetAfterTaxMinor).toBe("550");
  expect(s.project(42)).toMatchObject({ decision: "STOP", accounting: { incrementalNetAfterTaxMinor: "-50" } });
  expect(reviewServiceHistory([s.read(42)])).toMatchObject({ open: 1, decision: "reconcile", groupScenarioMinor: null });
  s.record({ ...issue, at: iso(43), state: "RESOLVED", residualLiability: money("0") }, a.buyerId, "BUYER");
  s.cost("SUPPORT", "600", "new-shipment", 44);
  expect(reviewServiceHistory([s.read(45)])).toMatchObject({ open: 0, decision: "stop", groupScenarioMinor: "-50" });
});

// The test market knows the answer on new jobs and its switching costs.
// The learner never sees them. Existing W4 authorities, terms and capability
// attestations remain explicit test inputs, not products of inference.
it("loses a switch on delivered price despite correct work, and loses both without the learned operation", () => {
  const f = marketFixture(now);
  const supplier = randomUUID(), company = f.scope.companyId;
  const [a, b] = f.input.population;
  for (const p of f.input.population) p.customerRef.owner = "external_organization";
  const rows = correctionRegister([
    "ticket,queue,payer,controller,supplier,before,after,paidMinor,currency",
    ...[["d", company, "003.FR", "fr:3", 100], ["d", company, "820.IT", "it:820", 100],
      ["d", company, "019.US", "us:19", 150], ["a", a!.customerRef.id, "009.AU", "au:9", 1400],
      ["b", b!.customerRef.id, "802.GB", "gb:802", 1500]]
      .map(([desk, id, before, after, paid], i) => [i, desk, id, id, supplier, before, after, paid, "USD"].join(",")),
  ].join("\n"))!;
  const learned = discoverRepair(rows, company, "USD")!;
  expect(learned).toMatchObject({ outsideGroups: 2, ceilingMinor: "2798" });
  const choices = new Map([
    [a!.buyerId, { job: "040.NZ", required: "nz:40", incumbent: 1400, switching: 200 }],
    [b!.buyerId, { job: "011.SE", required: "se:11", incumbent: 1500, switching: 500 }],
  ]);
  function market(useRepair: boolean) {
    const s = open(f);
    for (const exposure of s.program.assignedExposure) {
      const option = s.program.offers.find(o => o.id === exposure.offerId)!;
      const c = choices.get(exposure.buyerId)!;
      const sample = useRepair ? replayRepair(learned.rule, c.job) : rows.find(r => r.before === c.job)?.after;
      if (sample === c.required && Number(option.unitPrice.minor) + c.switching < c.incumbent) {
        s.sell(exposure);
      } else {
        s.record({ ...exposure, scope: f.scope, kind: "RESPONSE", response: "DECLINED",
          quantity: 1, at: f.iso(2) }, exposure.buyerId, "BUYER");
      }
    }
    for (const category of COST_CATEGORIES) {
      s.cost(category, category === "ACQUISITION" ? "200" : category === "FULFILLMENT" && useRepair ? "600" : "0");
    }
    s.close();
    return s.project();
  }
  expect(market(false)).toMatchObject({ counts: { assigned: 2, declined: 2, accepted: 0 },
    accounting: { incrementalNetAfterTaxMinor: "-200" }, decision: "STOP" });
  expect(market(true)).toMatchObject({ counts: { assigned: 2, declined: 1, accepted: 1, delivered: 1 },
    accounting: { collectedMinor: "1000", incrementalNetAfterTaxMinor: "200" }, decision: "STOP",
    fieldValidated: false, executionAuthorityGranted: false });
});

it("does not credit free replacement capacity or let old margins overrule a losing final cohort", () => {
  const first = round(), free = round(first);
  const retained = free.events.filter(e => e.body.kind !== "COST");
  free.events.splice(0, free.events.length, ...retained);
  for (const category of COST_CATEGORIES) free.cost(category, "0");
  expect(free.project().accounting.incrementalNetAfterTaxMinor).toBe("2000");
  expect(reviewServiceHistory([first.read(), free.read()])).toMatchObject({
    decision: "test-independence", deliveryShortfallMinor: "1200", groupScenarioMinor: "1350" });
  const loss = round(first);
  loss.cost("RETURNS", "600", "reship");
  expect(reviewServiceHistory([first.read(), loss.read()])).toMatchObject({
    groupScenarioMinor: "500", decision: "stop" });
});
