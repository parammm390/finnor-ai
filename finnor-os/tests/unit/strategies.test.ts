/** Independent acceptance witnesses. Money is USD cents. A monopolizes both
 * shifts, B and C can share them only by occupying disjoint shifts. */
import { profitRef } from "../../scripts/s4/operating-profit-fixtures";
import { epistemicHash } from "../../packages/epistemic-runtime/src/source-precedence";
import { describe, expect, it } from "vitest";
import { compareStrategies, proposeStrategies } from "@finnor/orchestration/strategies";
import { strategyFixture, route, need, exclusiveMarket, sealCut } from "../helpers/strategies";

describe("strategy portfolio", () => {
  it("searches both legal orders, respects the unchanged objective, and reverses after repricing", () => {
    const { book, ctx } = strategyFixture();
    const decision = compareStrategies(book, ctx);
    expect(decision.incumbent?.netMinor).toBe("15900000");
    expect(decision.best?.netMinor).toBe("24700000");
    expect(decision.best?.schedule.map(s => [s.method, s.start])).toEqual([["B", 0], ["C", 1]]);
    expect(decision.strongestRejected?.netMinor).toBe("15900000");
    expect(decision.reverseIf?.additionalNetMinor).toBe("8800001");
    expect(decision.best?.minimumCashMinor).toBe("7200000");
    expect(decision.recognizedProfitMinor).toBeNull();
    expect(decision.authorityGranted).toBe(false);
    expect(decision.goal.wording).toBe(book.goal.wording);
    book.methods[1]!.earliest = 1;
    const other = compareStrategies(book, ctx);
    expect(other.best?.schedule.map(s => [s.method, s.start])).toEqual([["C", 0], ["B", 1]]);
    book.methods[1]!.opportunityCostMinor = "9000000";
    expect(compareStrategies(book, ctx).best?.netMinor).toBe("15900000");
  });

  it("does not spend tomorrow's receipts, double-count one recovery or ignore a retained commitment", () => {
    const { book, ctx } = strategyFixture();
    book.needs = [need("one", "10000000"), need("two", "10000000")];
    book.needs[1]!.economicUnit = book.needs[0]!.economicUnit;
    book.methods = [route("one"), route("two")];
    const duplicate = compareStrategies(book, ctx);
    expect(duplicate.best?.netMinor).toBe("10000000");
    expect(duplicate.blockers).toContain("overlap:one");
    book.needs[1]!.economicUnit = "other";
    book.methods.forEach(m => { m.setupMinor = "3000000" });
    book.goal.commitments.push({ id: "payroll", at: book.goal.horizon.startAt, amountMinor: "1500000" });
    expect(compareStrategies(book, ctx).best?.netMinor).toBe("0");
    book.goal.commitments[0]!.amountMinor = "1000000";
    expect(compareStrategies(book, ctx).best?.netMinor).toBe("7000000");
    book.goal.commitments[0]!.amountMinor = "10000001";
    const impossible = compareStrategies(book, ctx);
    expect(impossible.best).toBeNull();
    expect(impossible.status).toBe("infeasible");
    expect(impossible.goal.targetMinor).toBe(book.goal.targetMinor);
  });

  it("does not certify a prefix, even if it includes a feasible incumbent", () => {
    const { book, ctx } = strategyFixture();
    for (let i = 0; i < 48; i++) {
      const id = "z" + i;
      book.needs.push(need(id, "50000000"));
      book.methods.push(route(id));
    }
    const bounded = compareStrategies(book, { ...ctx, maxNodes: 4 });
    expect(bounded.status).toBe("inconclusive");
    expect(bounded.best).not.toBeNull();
    expect(bounded.search.complete).toBe(false);
    expect(bounded.outsideBoundMinor).toBeNull();
    expect(bounded.reverseIf).toBeNull();
    expect(compareStrategies(book, { ...ctx, signal: AbortSignal.abort() }).status).toBe("inconclusive");
  });

  it("joins an authorized byproduct to an unmet input only while both rights and evidence hold", () => {
    const { book, ctx, at } = strategyFixture();
    book.methods = [{ ...route("A"), kind: "byproduct", business: "mill", workflow: "Divert offcuts into the packing line" }];
    book.needs[0]!.business = "packaging";
    expect(proposeStrategies(book, { ...ctx, canCombine: () => false }).options).toHaveLength(0);
    expect(proposeStrategies(book, ctx).options[0]?.beneficiary).toBe("packaging");
    book.methods[0]!.validUntil = at(0);
    expect(compareStrategies(book, ctx).best?.schedule).toEqual([]);
  });
});

// Independent slot-grid oracle. Every free/start choice is enumerated before
// computing the sum. It has no access to solver candidate values or checks.
function grid(costs: number[], durations: number[], capacity: number) {
  const choices = [-1, 0, 1], scores: number[] = [];
  for (const a of choices) for (const b of choices) for (const c of choices) {
    const starts = [a, b, c], busy = [0,0];
    let score = 0, legal = true;
    for (let i = 0; i < durations.length; i++) {
      if (starts[i] === -1) continue;
      for (let t = starts[i]!; t < starts[i]! + durations[i]!; t++) {
        if (t >= 2 || ++busy[t]! > capacity) legal = false;
      }
      score += costs[i]!;
    }
    if (legal) scores.push(score);
  }
  return Math.max(...scores);
}

it("checks each feasible joint schedule against an independent small grid", () => {
  const { book, ctx } = strategyFixture();
  book.goal.approvalLimitMinor = book.goal.lossLimitMinor = book.goal.openingMinor = "90000000";
  for (const cost of [0, 700000, 8800000, 8999999, 11000000]) {
    book.methods.find(m => m.id === "B")!.opportunityCostMinor = String(cost);
    for (const d of [1, 2]) {
      book.methods.find(m => m.id === "B")!.duration = d;
      const expected = grid([15900000,12500000 - cost,12200000], [2,d,1], 1);
      for (const reversed of [false, true]) {
        if (reversed) { book.methods.reverse(); book.needs.reverse() }
        expect(compareStrategies(book, ctx).best?.netMinor).toBe(String(expected));
      }
    }
  }
});

it.each([["2000000000000","800000000000"], ["100000000000000","98800000000000"]])(
  "distinguishes a bounded universe from the global goal of %s cents", (target, gap) => {
    const { book, ctx, at } = exclusiveMarket(target);
    // Exhaust the four possible subsets with the original capacity, using integer dollars.
    const feasible = [0,1,2,3].filter(mask => (mask & 1) + (mask >> 1) <= 1);
    const optimum = Math.max(...feasible.map(mask => ((mask & 1) + (mask >> 1)) * 12_000_000_000));
    for (const methods of [book.methods, [...book.methods].reverse()]) {
      for (const needs of [book.needs, [...book.needs].reverse()]) {
        const d = compareStrategies({ ...book, methods, needs }, ctx);
        expect(d.ceiling).toMatchObject({ uncoupledUpperMinor: "2400000000000", upperMinor: String(optimum * 100), accepted: true });
        expect(d.best?.netMinor).toBe(String(optimum * 100));
        expect(d.best?.schedule[0]?.method).toBe("east");
        expect(d.outsideBoundMinor).toBe(gap);
        expect(d.investigation).toMatchObject({ kind: "expand-universe", bottleneck: "line" });
        expect(d.revenueAssessment).toMatchObject({ status: "TARGET_UNATTAINABLE_IN_ENUMERATED_MODEL",
          requiredIncrementalProfit: { numerator: "20000" }, shortfall: { numerator: "8000" } });
        expect(d.objectiveSatisfied).toBe(false);
      }
    }
    const stopped = compareStrategies(book, { ...ctx, maxNodes: 2 });
    expect(stopped.best?.netMinor).toBe("1200000000000");
    expect(stopped.revenueAssessment?.status).toBe("INCUMBENT_BELOW_TARGET_SEARCH_UNRESOLVED");
    expect(stopped.revenueAssessment?.modelUpperBound).toBeNull();
    expect(stopped.outsideBoundMinor).toBeNull();
    expect(compareStrategies(book, { ...ctx, now: Date.parse(at(1)) }).outsideBoundMinor).toBeNull();
    expect(compareStrategies(book, { ...ctx, rightsRevision: "replaced" }).outsideBoundMinor).toBeNull();
    ctx.ceiling!.model.opportunities.pop();
    expect(compareStrategies(book, ctx).outsideBoundMinor).toBeNull();
  });

it("carries an unresolved S5 occupation into every future prefix and refuses an incomplete cut", () => {
  const { book, ctx } = strategyFixture();
  const { resources, outstanding } = ctx.allocation, line = resources[0]!;
  line.kind = "CUMULATIVE_EXPENDITURE";
  for (const a of line.availability) a.amount = "2";
  outstanding.push({ status: "UNKNOWN_OUTCOME", reservationRef: profitRef("prior", "S5"),
    certificateRef: profitRef("certificate", "S5"), policyRefs: [], effectRefs: [],
    envelopes: [{ resourceId: line.resourceId, unit: line.unit, kind: line.kind, horizon: line.horizon,
      quantities: ["1","0","0"], minimumQuantities: ["0","0","0"] }] });
  ctx.allocation.snapshotDigest = epistemicHash({ resources, outstanding });
  expect(compareStrategies(book, ctx).status).toBe("inconclusive"); // Digest alone cannot repair a stale S5 revision.
  const refresh = () => sealCut(ctx);
  refresh();
  const reduced = compareStrategies(book, ctx);
  expect(reduced.best?.netMinor).toBe("12500000");
  expect(reduced.blockers).toContain("RESOURCE_LIMIT:line:strategy:1");
  outstanding[0]!.envelopes[0]!.quantities.pop();
  refresh();
  expect(compareStrategies(book, ctx).status).toBe("inconclusive");
  outstanding.length = 0;
  expect(compareStrategies(book, ctx).best).toBeNull();
  refresh();
  expect(compareStrategies(book, ctx).best?.netMinor).toBe("24700000");
});

it("preserves the existing plan when an oversized join leaves an unpriced tail", () => {
  const { book, ctx } = strategyFixture();
  book.methods = [{ ...book.methods[0]!, id: "z-existing" },
    ...Array.from({ length: 25 }, (_, i) => ({ ...route("x" + i), output: "offcut" }))];
  book.needs = [book.needs[0]!, ...Array.from({ length: 25 }, (_, i) => ({
    ...need("order" + i, "1"), missingInput: "offcut" }))];
  const r = compareStrategies(book, { ...ctx, maxNodes: 10 });
  expect(r.search.truncated).toBe(true);
  expect(r.best?.netMinor).toBe("15900000");
  expect(r.strongestRejected).toBeNull();
  expect(r.investigation?.kind).toBe("resume-search");
  expect(r.outsideBoundMinor).toBeNull();
  expect(compareStrategies(book, { ...ctx, deadlineMs: Date.now() - 1 }).search.complete).toBe(false);
});

it("requires a current prerequisite at completion and declines a reserved decision without an inquiry", () => {
  const { ctx, book, at } = strategyFixture();
  book.methods[1]!.requires = ["calibration"];
  ctx.evidence = () => ({ id: "observed", source: "calibration", observedAt: at(-1), validUntil: at(30), passed: true });
  expect(compareStrategies(book, ctx).best?.netMinor).toBe("15900000");
  book.goal.reservedDecisions = ["processing"];
  ctx.evidence = () => null;
  expect(compareStrategies(book, ctx).investigation?.questions.some(q => q.test === "calibration")).toBe(false);
});

it("constructs contingent terms that survive noncollection, then withdraws them on a consent change", async () => {
  const { ctx, book } = strategyFixture();
  const { commercialFixture } = await import("../helpers/commercial-choices");
  const { scope, terms, at } = commercialFixture(ctx.now);
  Object.assign(scope.scope, { tenantId: ctx.tenantId, principalId: ctx.principalId, workId: ctx.workId });
  scope.rightsRevision = ctx.rightsRevision;
  Object.assign(book.goal, { openingMinor: terms.start, heldMinor: terms.held, liquidityFloorMinor: terms.floor,
    approvalLimitMinor: terms.spendingLimit, lossLimitMinor: terms.spendingLimit });
  const full = { ...terms, fullDelivery: true, methods: [], histories: [], offers: [
    { kind: "acquisition", id: "acquire", delivery: "all", price: "60", displaced: "2", expiresAt: at(25) },
    { kind: "partnership", id: "partner", delivery: "all", price: "50", displaced: "1", expiresAt: at(25),
      flexibility: { reductions: ["7"], premium: "1", allowReceiptCondition: true, reserveRegardless: false } },
  ] };
  book.needs = [{ ...need("file", "62"), economicUnit: terms.unit }];
  book.methods = [{ ...route("keep"), output: "file", kind: "existing", unitCostMinor: "57" }];
  ctx.negotiation = { scope, terms: full, implementation: { ...route("license"), output: "file" } };
  const d = compareStrategies(book, ctx);
  expect(d.commercial?.comparison.recommendation).toBe("restructure");
  expect(d.options.map(o => o.kind)).toEqual(["existing", "acquisition", "partnership", "contract", "contract"]);
  const winner = d.options.find(o => o.id === d.best?.schedule[0]?.id);
  expect(winner?.payment).toMatchObject({ trigger: "on-collection", dueNow: "43", deferred: "8", absentOutstanding: "8" });
  expect(d.best).toMatchObject({ exposureMinor: "51", minimumCashMinor: "101", netMinor: "10" });
  expect(winner?.payment?.missingRights).toContain("binding-supplier-term");
  expect(d.reservationCreated).toBe(false);
  Object.assign(full.offers[1]!, { restrictions: ["buyer-consent-denied"] });
  expect(compareStrategies(book, ctx).best?.netMinor).toBe("0");
  ctx.negotiation.scope.rightsRevision = "old";
  expect(compareStrategies(book, ctx).search.complete).toBe(false);
});
