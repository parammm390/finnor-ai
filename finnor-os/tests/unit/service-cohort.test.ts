import { randomUUID } from "node:crypto";
import { correctionRegister, discoverRepair } from "../../packages/orchestration/src/venture-repair";
import { replayRepair, replayRecipe, type Recipe } from "../../packages/shared-types/src/repair-rule";
import { expect, it } from "vitest";
import { marketFixture } from "../../scripts/w4/market-fixture";
import { compileOperatingProgram } from "../../packages/private-equity/src/demand-to-business/compiler";
import { checkOperatingProgram } from "../../packages/private-equity/src/demand-to-business/checker";
import { archivedJobs } from "../../scripts/w4/inspection-fixture";
import { assessTransfers } from "../../packages/private-equity/src/demand-to-business/transfer";
import { growthOperationGap } from "../../packages/private-equity/src/demand-to-business/consumer";
import { hash, growthInputSchema, offerTermsDigest, COST_CATEGORIES, type CommercialEvent, type EffectObservation,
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
  function sell(a: typeof program.assignedExposure[number], collect = true,
    product?: { recipe: Recipe; inspection: { input: string; output: string } }) {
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
      effectRef: effect("DELIVER"), ...(product && { recipe: product.recipe }) }, operator, "OPERATOR");
    const accepted = record({ ...base, kind: "DELIVERY_ACCEPTANCE", quantity: 1, at: iso(11),
      deliveredSourceIds: [shipment], accepted: true, ...(product && { inspection: product.inspection }) }, buyerId, "BUYER");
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

function portable(previous?: ReturnType<typeof open>, recycled = false) {
  const start = previous ? now + 48 * hour : now;
  const f = marketFixture(start);
  const { input, scope, buyers, money } = f;
  if (previous) {
    Object.assign(scope, previous.f.scope, { businessAssignmentId: "replacement" });
    input.population.forEach((b, i) => {
      const person = previous.f.input.population[i]!;
      buyers[i] = previous.f.buyers[i]!;
      b.buyerId = person.buyerId;
      b.customerRef = person.customerRef;
    });
  }
  const cap = input.capabilities[0]!;
  cap.outcomeIds = [];
  cap.archive = archivedJobs(buyers[0]!);
  cap.archive.permittedBuyers = buyers;
  if (previous) {
    // Another operator learned independently. No original records follow.
    const rotate = (s: string) => s.replace(/[a-zA-Z]/g, c => String.fromCharCode(c.charCodeAt(0) + (/[zZ]/.test(c) ? -25 : 1)));
    cap.archive.jobs = cap.archive.jobs.map(j => ({ ...j, desk: "new-" + j.desk, before: rotate(j.before), after: rotate(j.after) }));
    input.terms.revision = "replacement";
    input.terms.minimumContributionMinor = "450";
  }
  cap.unitCost = money("500");
  cap.unitSupportCost = money("100");
  input.permittedCapabilityIds = [cap.id];
  input.capabilities = [cap];
  const inspections = new Map<string, { input: string; output: string }>();
  input.demands = input.population.map((b, i) => {
    b.customerRef.owner = "external_organization";
    const id = scope.businessAssignmentId + i, n = 31 + i + (previous && !recycled ? 10 : 0);
    const ticket = { input: "rt/00" + n, output: n + ".RT" };
    inspections.set(b.buyerId, ticket);
    return { ...input.demands[0]!, id, buyerIds: [b.buyerId], outcomeIds: [], source: f.source(),
      exercise: { inputs: ["vv/0076", "nb/0003"], resultDigest: hash(["76.VV", "3.NB"]),
        inspectionDigest: hash({ scope, buyerId: b.buyerId, demandId: id, ...ticket }) } };
  });
  const s = open(f, start), learned = assessTransfers(input);
  expect(s.program.assignedExposure).toHaveLength(2);
  for (const a of s.program.assignedExposure) {
    const offer = s.program.offers.find(o => o.id === a.offerId)!;
    const recipe = learned.get(cap.id, offer.demandId)!;
    expect(recipe).toHaveLength(3);
    const inspection = inspections.get(a.buyerId)!;
    expect(replayRecipe(recipe, inspection.input)).toBe(inspection.output);
    expect(JSON.stringify(recipe)).not.toContain(cap.archive.jobs[0]!.before);
    s.sell(a, true, { recipe, inspection });
  }
  for (const category of COST_CATEGORIES) s.cost(category,
    category === "FULFILLMENT" ? "1000" : category === "SUPPORT" ? "200"
    : category === "ACQUISITION" ? "100" : category === "HUMAN_TIME" ? previous ? "290" : "150" : "0");
  s.close();
  return s;
}

it("requires an unused inspection for a repeat under new terms after a replacement operator takes over", () => {
  const first = portable(), repeat = portable(first), replay = portable(first, true);
  expect(first.f.operator).not.toBe(repeat.f.operator);
  expect(first.project().counts.delivered).toBe(2);
  expect(reviewServiceHistory([first.read(), repeat.read()])).toMatchObject({
    decision: "review-expansion", groupScenarioMinor: "1060", returningAccounts: 2,
    repeatOrdersWithNewOperators: 2, informedRenewalVerified: false, recognizedPortfolioProfitMinor: null });
  expect(reviewServiceHistory([first.read(), replay.read()])).toMatchObject({
    decision: "test-independence", returningAccounts: 0, repeatOrdersWithNewOperators: 0 });
  repeat.cost("SUPPORT", "1100", "late-replacement");
  expect(reviewServiceHistory([first.read(), repeat.read()])).toMatchObject({ decision: "stop", groupScenarioMinor: "-40" });
});

it("blocks collection before inspection and retains failures on the actual payment record", () => {
  const s = portable();
  const { input, ref, source, scope, money } = s.f;
  const a = s.program.assignedExposure[0]!;
  const beforePayment = () => s.events.filter(e => Date.parse(e.body.at) < now + 12 * hour);
  const attempt = () => growthOperationGap(input, s.program, beforePayment(),
    s.effects.filter(e => e.kind !== "COLLECT"), { schema: "finnor.growth-native-execution.v1", ...a, scope,
      operation: "COLLECT", applicationAccountId: randomUUID(), amount: money("1000"), quantity: null,
      basis: [source()], obligationRef: ref("S6"), parentAllocation: input.parentAllocation,
      execution: { request: { ref: ref("S6"), ir: {}, admissions: [{}] }, authorization: { body: {}, signature: "unused" } } },
    now + 12 * hour, true);
  expect(attempt()).toBeNull();
  const ack = s.events.find(e => e.body.kind === "DELIVERY_ACCEPTANCE" && e.body.buyerId === a.buyerId)!.body;
  if (ack.kind !== "DELIVERY_ACCEPTANCE" || !ack.inspection) throw Error("missing inspection");
  const original = ack.inspection;
  ack.inspection = { input: "vv/0076", output: "76.VV" };
  expect(attempt()).toBe("W4_BUYER_INSPECTION_REQUIRED_BEFORE_COLLECTION");
  ack.inspection = { ...original, output: "1.RT" };
  expect(attempt()).toBe("W4_BUYER_INSPECTION_REQUIRED_BEFORE_COLLECTION");
  expect(s.project().accounting).toMatchObject({ collectedMinor: "2000", recognizedMinor: "1000" });
  expect(s.project().counts.delivered).toBe(1);
  expect(reviewServiceHistory([s.read()])?.decision).toBe("reconcile");
  ack.inspection = original;
  const sent = s.events.find(e => e.body.kind === "DELIVERY" && e.body.buyerId === a.buyerId)!.body;
  if (sent.kind !== "DELIVERY") throw Error("missing delivery");
  sent.recipe!.reverse();
  expect(attempt()).toBe("W4_BUYER_INSPECTION_REQUIRED_BEFORE_COLLECTION");
});

it("checks performance and rights from originals despite a rehashed proposal", () => {
  const { program, f: { input, identity } } = portable();
  const o = program.offers[0]!;
  const { termsDigest: prior, ...offer } = o;
  offer.inspection!.recipeDigest = hash([]);
  o.termsDigest = offerTermsDigest(offer);
  program.assignedExposure.find(x => x.termsDigest === prior)!.termsDigest = o.termsDigest;
  expect(checkOperatingProgram(input, program, identity, now).disposition).not.toBe("CHECKED_DEVELOPMENT");
  const cap = input.capabilities[0]!;
  const d = input.demands[0]!;
  const found = () => assessTransfers(input).get(cap.id, d.id);
  expect(found()).toHaveLength(3);
  cap.archive!.permittedBuyers = input.demands[1]!.buyerIds;
  expect(found()).toBeUndefined();
  cap.archive!.permittedBuyers = d.buyerIds;
  d.outcomeIds = ["manual-match"];
  expect(growthInputSchema.safeParse(input).success).toBe(false);
  d.outcomeIds = [];
  cap.archive!.jobs = cap.archive!.jobs.filter(j => j.desk !== "audit");
  expect(found()).toBeUndefined();
});

it("removes only retained affiliate cash while charging every service cost", () => {
  const f = marketFixture(now);
  const { accountant, input, iso, ref } = f;
  for (const p of input.population) p.customerRef.owner = "external_organization";
  input.population[0]!.affiliation = "RELATED_PARTY";
  const s = open(f);
  for (const a of s.program.assignedExposure) {
    const { base, effect, amount } = s.sell(a);
    if (a.buyerId !== f.buyers[0]) continue;
    const item = { ...base, kind: "REFUND" as const, amount };
    const requestSourceId = s.record({ ...item, status: "REQUESTED", at: iso(15), requestSourceId: null,
      effectRef: null, accountingRef: null }, a.buyerId, "BUYER");
    s.record({ ...item, status: "SETTLED", at: iso(16), requestSourceId,
      effectRef: effect("REFUND"), accountingRef: ref("S7") }, accountant, "ACCOUNTANT");
  }
  for (const category of COST_CATEGORIES) s.cost(category, category === "FULFILLMENT" ? "1200" : "0");
  s.close();
  expect(s.project().accounting).toMatchObject({ refundedMinor: "1000", incrementalNetAfterTaxMinor: "-200" });
  expect(reviewServiceHistory([s.read()])).toMatchObject({
    decision: "stop", excludedSalesMinor: "0", groupScenarioMinor: "-200", cashScenarioMinor: "-200" });
});
