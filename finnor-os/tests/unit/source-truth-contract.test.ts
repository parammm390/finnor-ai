import { describe, expect, it } from "vitest";
import { freshnessState, observeExternalEffect, sourceTruthHash } from "@finnor/data-platform";
import { asKnown, operatingEvidenceDigest, reconcileOperatingFacts } from "../../packages/private-equity/src/operating-cut";
import { operatingFields, type OperatingFact, type OperatingMetric } from "../../packages/shared-types/src/operating-cut-v1";

describe("Phase 4 source-truth contracts", () => {
  it("hashes canonical object state independent of key order", () => {
    expect(sourceTruthHash({ b: 2, a: { y: 2, x: 1 } })).toBe(sourceTruthHash({ a: { x: 1, y: 2 }, b: 2 }));
    expect(sourceTruthHash({ a: 1 })).not.toBe(sourceTruthHash({ a: 2 }));
  });

  it("computes fresh, stale, expired, and unknown from an explicit policy", () => {
    const now = new Date("2026-08-24T12:00:00.000Z");
    const policy = { scope: "accounting", maxAgeSeconds: 60, criticality: "consequential", staleBehavior: "refresh_then_block" } as const;
    expect(freshnessState(null, policy, now)).toBe("unknown");
    expect(freshnessState("2026-08-24T11:59:30.000Z", policy, now)).toBe("fresh");
    expect(freshnessState("2026-08-24T11:58:30.000Z", policy, now)).toBe("stale");
    expect(freshnessState("2026-08-24T11:55:00.000Z", policy, now)).toBe("expired");
  });

  it("classifies exact expected subsets without treating provider acceptance as proof", () => {
    const base = {
      tenantId: "00000000-0000-4000-8000-000000000001",
      businessEffectId: "00000000-0000-4000-8000-000000000002",
      integrationId: "00000000-0000-4000-8000-000000000003",
      provider: "quickbooks",
      externalObjectType: "invoice",
      externalId: "123",
      observedAt: "2026-08-24T12:00:00.000Z",
      expected: { amountUsd: 500, customer: { id: "42" } },
      evidence: { mechanism: "read_after_write" as const },
    };
    expect(observeExternalEffect({ ...base }).classification).toBe("unknown");
    expect(observeExternalEffect({ ...base, observed: { amountUsd: 500, customer: { id: "42", name: "Ada" }, ignored: true } }).classification).toBe("present");
    expect(observeExternalEffect({ ...base, observed: { amountUsd: 499, customer: { id: "42" } } })).toMatchObject({
      classification: "divergent",
      mismatches: [{ path: "amountUsd", expected: 500, observed: 499 }],
    });
    expect(observeExternalEffect({ ...base, definitelyAbsent: true }).classification).toBe("absent");
  });
});


describe("Operating evidence on the registered order line", () => {
  const effective = "2025-06-30T00:00:00.000Z";
  const basis = { entityId: "00000000-0000-4000-8000-000000000017", entityType: "external_organization",
    periodStart: effective, periodEnd: effective, instrument: "order-17/line-1", calendar: "GREGORIAN",
    frequency: "instant", consolidation: "STANDALONE", unit: "currency", currencyCode: "USD", scale: "1", sign: "AS_RECORDED" } as const;
  const july = (day: number) => `2025-07-0${day}T00:00:00.000000Z`;
  function filing(revision: number, learned: string, price?: string) {
    const id = "version-" + revision, digest = sourceTruthHash({ id, price: price ?? null });
    const fact = (metric: OperatingFact["metric"], cell: string, quantity: string): OperatingFact => ({
      metric, owner: "S1_BOUND_DOCUMENT_VERSION", documentId: "billing", versionId: id, revision,
      supersedes: revision === 1 ? null : "version-" + (revision - 1), sha256: digest,
      occurrence: "xlsx:" + id + ":" + cell.slice(1) + ":value", anchor: { sheet: "Financials", cell },
      recordedAt: learned, learnedAt: learned, quantity,
      basis: metric === "fulfilledUnits" ? { ...basis, unit: "count", currencyCode: null } : basis,
      unit: metric === "fulfilledUnits" ? "service-unit" : "USD-cent/service-unit",
    });
    const facts = [fact("contractUnitPrice", "C2", "1200"), fact("fulfilledUnits", "C3", "100")];
    if (price) facts.push(fact("invoiceUnitPrice", "C4", price));
    return { id, digest, learned, facts, roster: facts.map(f => f.occurrence) };
  }
  function read(v: ReturnType<typeof filing>, facts = v.facts, occurrences = v.roster) {
    const result = reconcileOperatingFacts(facts, occurrences, true, "same-decision", 1000, false);
    const digest = operatingEvidenceDigest("same-decision", { issuer: "custody", owner: "register", occurrences },
      [v], { facts: result.facts, coverage: { ...result.coverage, range: null } }, []);
    return { ...result, digest };
  }
  const order = filing(1, "2025-06-30T10:00:00.000000Z");
  const invoice = filing(2, july(2), "1100");
  const corrected = filing(3, july(5), "1180");

  it("replays June 30 as known on July 1, 3 and 6 with the original July 3 answer intact", () => {
    const at = (day: number) => read(asKnown([corrected, invoice, order], july(day))!);
    expect(at(1)).toMatchObject({ status: "UNKNOWN", amount: null });
    expect(at(3).amount).toEqual({ minor: "10000", scale: 2, currency: "USD" });
    expect(at(6).amount?.minor).toBe("2000");
    expect(at(3).digest).toBe(read(invoice).digest);
    expect(asKnown([{ learned: "2025-07-02T00:00:00.000001Z" }, order], july(2))).toBe(order);
    expect(asKnown([corrected, { learned: null }], july(6))).toBeNull();
  });

  it("preserves identity across permutations and duplicates but invalidates equal or backdated replacements", () => {
    const prior = read(invoice);
    for (const order of [[0,1,2], [0,2,1], [1,0,2], [1,2,0], [2,0,1], [2,1,0]]) {
      const facts = order.map(i => invoice.facts[i]!);
      expect(read(invoice, [...facts, facts[0]!], [...invoice.roster].reverse())).toEqual(prior);
    }
    for (const time of [july(3), july(2), july(1)]) {
      const replacement = filing(3, time, "1180");
      const selected = read(asKnown([replacement, invoice, order], july(3))!);
      expect(selected.amount?.minor).toBe("2000");
      expect(selected.digest).not.toBe(prior.digest);
    }
    const moved = invoice.facts.map(f => f.metric === "invoiceUnitPrice" ?
      { ...f, occurrence: f.occurrence.replace(":4:", ":5:"), anchor: { sheet: "Financials", cell: "C5" } } : f);
    expect(read(invoice, moved, moved.map(f => f.occurrence)).digest).not.toBe(prior.digest);
    expect(read(invoice, moved)).toMatchObject({ status: "PARTIAL", facts: [], amount: null });
  });

  function entry(metric: OperatingMetric, value: string, origin = basis.instrument as string): OperatingFact {
    const unit = operatingFields[metric][1];
    const monetary = unit.startsWith("USD-");
    const occurrence = sourceTruthHash({ metric, origin, value });
    return { ...invoice.facts[0]!, metric, occurrence, quantity: value, unit, origin,
      basis: monetary ? { ...basis, instrument: origin } : { ...basis, instrument: origin, unit: "count", currencyCode: null } };
  }
  const join = (facts: OperatingFact[]) => reconcileOperatingFacts(facts, [...new Set(facts.map(f => f.occurrence))],
    true, "same-decision", 1000, true);

  it("converges on receipt-first and amendment-first arrival, keeping operations and accounting independent", () => {
    const receipt = entry("serviceReceipt","43125");
    const amendment = entry("acceptedWindowEnd","7");
    const history = [entry("offeredWindowEnd","10"), entry("signedAgreement","1"),entry("siteReady","1"),
      entry("powerReady","1"),entry("resourceReserved","1"),entry("equipmentReady","1"),entry("customerReady","1")];
    const early = join([...history,receipt]);
    expect(early.results.find(r => r.decision === "observedService")?.status).toBe("UNKNOWN");
    expect(early.observations.find(o => o.decision === "windowAmendment")).toMatchObject({
      missing:["acceptedWindowEnd"],owner:"customer",
    });
    const service = [entry("serviceTelemetry","1"),entry("activated","1"),entry("customerAccepted","1")];
    const book = [entry("controllerPolicyApproved","1"),entry("bookedService","43125"),entry("postedCredit","125"),
      entry("ordinaryRevenue","13000"),entry("incrementalCost","6700"),entry("comparisonAccepted","1")];
    const left = join([...history,receipt,...book,...service,amendment,receipt]);
    const right = join([amendment,...service,...history,...book,receipt]);
    expect(left).toEqual(right);
    expect(left.results.find(r => r.decision === "illustrativeContribution")?.amount?.minor).toBe("23300");
    expect(left.results.find(r => r.decision === "receiptDifference")?.amount?.minor).toBe("-125");
    const incomplete = join(left.facts.filter(f => f.metric !== "powerReady"));
    expect(incomplete.observations.find(o => o.decision === "illustrativeContribution")).toMatchObject({
      missing:["powerReady"],inputs:[{metric:"powerReady",owner:"operations",unit:"indicator"}],
    });
    expect(incomplete.results.find(r => r.decision === "netPosting")?.amount?.minor).toBe("43000");
  });

  it("quarantines totals mixed with postings and refuses to round an unresolved fractional cent", () => {
    const rate = entry("agreedRebateBps","1");
    const cent = entry("eligiblePurchase","1",basis.instrument+"#01");
    const fractional = join([rate,cent]);
    expect(fractional.observations.find(o => o.decision === "expectedRebate")).toMatchObject({
      reason:"SUBCENT",owner:"controller",
    });
    const mixed = join([rate,cent,entry("eligiblePurchase","1")]);
    expect(mixed.results.find(r => r.decision === "expectedRebate")).toMatchObject({status:"DISPUTED",amount:null});
    const reversal = entry("eligiblePurchase","-1",basis.instrument+"#02");
    const zero = join([rate,cent,cent,reversal]);
    expect(zero.results.find(r => r.decision === "expectedRebate")?.amount?.minor).toBe("0");
  });

  it("retains signed minor amounts above Number precision and holds an incomplete population", () => {
    const large = filing(2, july(2), "9007199254742193");
    expect(read(large).amount?.minor).toBe("-900719925474099300");
    expect(read(invoice, invoice.facts.slice(0, 2))).toMatchObject({ status: "PARTIAL", amount: null, facts: [] });
    expect(reconcileOperatingFacts(invoice.facts, invoice.roster, false, "same-decision", 1000, false).amount).toBeNull();
  });
});
