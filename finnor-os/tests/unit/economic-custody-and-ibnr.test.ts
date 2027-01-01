import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  estimateIbnrReserve, evaluateOwnerEconomicPosition, financeCustodyCloseDigest,
  financeCustodySubjectDigest, replayEconomicCustody,
  type EconomicCustodyCommand, type EconomicCustodyScope,
} from "../../packages/orchestration/src/mandate-finance";

type Command<K extends EconomicCustodyCommand["kind"]> = Extract<EconomicCustodyCommand, { kind: K }>;
type Subject = Parameters<typeof financeCustodySubjectDigest>[1];
const million = 100_000_000n;
const money = (millions: number) => String(BigInt(millions) * million);
const scope: EconomicCustodyScope = {
  reportingEntityId: "portco-alpha", currency: "USD", actingAgentId: "agent",
  periodStartAt: "2026-01-01T00:00:00Z", periodEndAt: "2027-01-01T00:00:00Z",
  tailEndExclusiveAt: "2027-04-01T00:00:00Z",
};
const earnedAt = "2026-12-10T00:00:00Z";
const refundedAt = "2027-01-09T00:00:00Z";
const settledAt = "2027-01-10T00:00:00Z";
const roles = ["DESTINATION", "JOURNAL", "COMPARATOR"] as const;

function endorse(subject: Subject, purpose: Command<"ENDORSE">["purpose"], id: string): Command<"ENDORSE"> {
  return {
    kind: "ENDORSE", eventId: id, at: subject.at, purpose, subjectId: subject.eventId,
    subjectDigest: financeCustodySubjectDigest(scope, subject),
    endorserPrincipalId: purpose.toLowerCase() + "-reviewer",
  };
}

function earnings(id = "earned", amountMinor = money(21)): Command<"POST"> {
  return {
    kind: "POST", eventId: id, at: earnedAt,
    endorsements: { destination: id + "-destination", journal: id + "-journal", comparator: id + "-comparator" },
    journal: {
      entryId: id, reportingEntityId: scope.reportingEntityId, currency: scope.currency,
      actingAgentId: scope.actingAgentId, postingType: "EARNINGS",
      strategyId: "retention", interventionId: "intervention-" + id, accrualAt: earnedAt,
      lines: [
        { account: "receivable", classification: "BALANCE_SHEET", side: "DEBIT", amountMinor },
        { account: "revenue", classification: "EARNINGS", side: "CREDIT", amountMinor },
      ],
    },
  };
}

function posting(post = earnings()) {
  return [
    endorse(post, "DESTINATION", post.endorsements.destination),
    endorse(post, "JOURNAL", post.endorsements.journal),
    endorse(post, "COMPARATOR", post.endorsements.comparator),
    post,
  ] as const;
}

const reserveBasis = {
  developmentAgeDays: 90, reportedMinor: money(12),
  matureCohorts: [
    { cohortId: "older-1", reportedAtSameAgeMinor: money(3), ultimateMinor: money(4) },
    { cohortId: "older-2", reportedAtSameAgeMinor: money(5), ultimateMinor: money(6) },
  ],
};

function closing(history: readonly EconomicCustodyCommand[]) {
  const close: Command<"CLOSE"> = {
    kind: "CLOSE", eventId: "close", at: scope.periodEndAt, endorsementId: "close-proof", reserveBasis,
    earningsDigest: financeCustodyCloseDigest(replayEconomicCustody(scope, history).claims),
  };
  return [endorse(close, "CLOSE", close.endorsementId), close] as const;
}

function refund(overrides: Partial<Command<"REVERSE">> = {}) {
  const reverse: Command<"REVERSE"> = {
    kind: "REVERSE", eventId: "refund", at: refundedAt, closeId: "close", originalJournalId: "earned",
    externalReversalId: "merchant-refund", postingType: "REFUND", amountMinor: money(5),
    endorsementId: "refund-proof", ...overrides,
  };
  return [endorse(reverse, "JOURNAL", reverse.endorsementId), reverse] as const;
}

function bank() {
  const baseline: Command<"BANK_BASELINE"> = {
    kind: "BANK_BASELINE", eventId: "bank-baseline", at: scope.periodEndAt, bankEntryId: "statement-opening",
    endorsementId: "baseline-proof", amountMinor: money(17),
  };
  return [endorse(baseline, "BANK", baseline.endorsementId), baseline] as const;
}

function settlement(amountMinor = money(5)) {
  const settle: Command<"REFUND_SETTLED"> = {
    kind: "REFUND_SETTLED", eventId: "bank-settlement", at: settledAt, bankEntryId: "bank-line-refund",
    endorsementId: "settlement-proof", amountMinor, reversalJournalId: "refund",
  };
  return [endorse(settle, "BANK", settle.endorsementId), settle] as const;
}

function withdraw(proof: Command<"ENDORSE">, endorserPrincipalId = proof.endorserPrincipalId): Command<"WITHDRAW"> {
  return {
    kind: "WITHDRAW", eventId: proof.eventId + "-withdrawn", at: settledAt,
    endorsementId: proof.eventId, endorserPrincipalId, reason: "Source evidence withdrawn",
  };
}

describe("independent finance custody", () => {
  it.each(roles)("rejects the acting agent as %s endorser", purpose => {
    const proof = { ...endorse(earnings(), purpose, "proof"), endorserPrincipalId: scope.actingAgentId };
    expect(() => replayEconomicCustody(scope, [proof])).toThrow("FINANCE_SELF_ENDORSEMENT");
  });

  it.each(roles)("withdraws a %s endorsement and invalidates the dependent claim only", purpose => {
    const first = posting(), second = posting(earnings("independent", money(3)));
    const proof = first.find((v): v is Command<"ENDORSE"> => v.kind === "ENDORSE" && v.purpose === purpose)!;
    const history = [...first, ...second];
    const before = replayEconomicCustody(scope, history);
    expect(before.recognizedProfit).toBe(money(24));
    expect(() => replayEconomicCustody(scope, [...history, withdraw(proof, "other-principal")]))
      .toThrow("FINANCE_ENDORSEMENT_WITHDRAWAL_INVALID");
    const after = replayEconomicCustody(scope, [...history, withdraw(proof)]);
    expect(after.recognizedProfit).toBe(money(3));
    expect(after.claims).toEqual([
      { journalId: "earned", current: false, attributableProfitMinor: null },
      { journalId: "independent", current: true, attributableProfitMinor: money(3) },
    ]);
    expect(after.journals).toEqual(before.journals);
    expect(before.claims[0]?.current).toBe(true);
    expect(after.withdrawnEndorsementIds).toEqual([proof.eventId]);
    expect(() => replayEconomicCustody(scope, [...first.slice(0, 3), withdraw(proof), first[3]]))
      .toThrow("FINANCE_ENDORSEMENT_UNAVAILABLE");
  });

  it("refuses imbalanced, substituted, missing-proof and wrong-entity journals", () => {
    const post = earnings();
    post.journal.lines[1]!.amountMinor = "1";
    expect(() => replayEconomicCustody(scope, posting(post))).toThrow("FINANCE_JOURNAL_UNBALANCED");
    const [destination, journal, comparator, valid] = posting();
    expect(() => replayEconomicCustody(scope, [destination, journal, valid])).toThrow("FINANCE_ENDORSEMENT_UNAVAILABLE");
    expect(() => replayEconomicCustody(scope, [destination, journal, comparator,
      { ...valid, journal: { ...valid.journal, strategyId: "other-strategy" } }]))
      .toThrow("FINANCE_ENDORSEMENT_UNAVAILABLE");
    expect(() => replayEconomicCustody(scope, posting({ ...valid, journal: { ...valid.journal, currency: "EUR" } })))
      .toThrow("FINANCE_JOURNAL_SCOPE_INVALID");
    expect(() => replayEconomicCustody(scope, [...posting(), valid])).toThrow("FINANCE_CUSTODY_EVENT_DUPLICATE");
  });

  it("matches the owner's exact target, forecast, evidence and independently confirmed cash", () => {
    const position = (history: readonly EconomicCustodyCommand[]) => evaluateOwnerEconomicPosition({
      target: money(100), forecast: money(77), custody: replayEconomicCustody(scope, history),
    });
    expect(position([])).toMatchObject({
      recognizedProfit: "0", evidenceGap: money(100), realizedCash: { state: "UNKNOWN", amountMinor: null },
    });
    expect(position(posting())).toEqual({
      target: money(100), forecast: money(77), forecastGap: money(23),
      recognizedProfit: money(21), evidenceGap: money(79), realizedCash: { state: "UNKNOWN", amountMinor: null },
    });
    expect(position([...posting(), ...bank()])).toMatchObject({
      recognizedProfit: money(21), evidenceGap: money(79), realizedCash: { state: "KNOWN", amountMinor: money(17) },
    });
  });

  it("never leaks forecasts into recognized profit or cash, including above safe JS integers", () => {
    const signed = fc.bigInt({ min: -(10n ** 35n), max: 10n ** 35n });
    const positive = fc.bigInt({ min: 1n, max: 10n ** 35n });
    fc.assert(fc.property(positive, positive, signed, signed, fc.boolean(), (target, profit, a, b, hasBank) => {
      const custody = replayEconomicCustody(scope, [...posting(earnings("earned", String(profit))), ...(hasBank ? bank() : [])]);
      for (const forecast of [a, b]) {
        const actual = evaluateOwnerEconomicPosition({ target: String(target), forecast: String(forecast), custody });
        expect([actual.forecastGap, actual.recognizedProfit, actual.evidenceGap]).toEqual(
          [String(target - forecast), String(profit), String(target - profit)],
        );
        expect(actual.realizedCash).toEqual(hasBank
          ? { state: "KNOWN", amountMinor: money(17) } : { state: "UNKNOWN", amountMinor: null });
      }
    }), { seed: 6801, numRuns: 100 });
  });
});

describe("actuarial close and settlement tail", () => {
  it("freezes historical earnings and reserve; appends and separately settles a refund", () => {
    const posted = posting(), closedHistory = [...posted, ...bank(), ...closing(posted)];
    const closed = replayEconomicCustody(scope, closedHistory);
    expect(closed.close).toMatchObject({
      closeId: "close", recognizedProfitMinor: money(21), ibnr: {
        reserveMinor: money(3), developmentFactor: { numerator: money(10), denominator: money(8) }, basis: reserveBasis,
      },
    });
    const history = [...closedHistory, ...refund()];
    const pending = replayEconomicCustody(scope, history);
    expect(pending.close).toStrictEqual(closed.close);
    expect(JSON.stringify(pending.close)).toBe(JSON.stringify(closed.close));
    expect(Object.isFrozen(pending.close?.ibnr.basis.matureCohorts[0])).toBe(true);
    expect(pending.journals[0]).toEqual(closed.journals[0]);
    const compensation = pending.journals[1]!;
    expect(compensation).toMatchObject({
      entryId: "refund", postingType: "REFUND", originalJournalId: "earned", closeId: "close",
      reportingEntityId: scope.reportingEntityId, currency: "USD", endorserPrincipalId: "journal-reviewer",
      lines: [
        { classification: "EARNINGS", side: "DEBIT", amountMinor: money(5) },
        { classification: "BALANCE_SHEET", side: "CREDIT", amountMinor: money(5) },
      ],
    });
    expect(Object.isFrozen(compensation.lines[0])).toBe(true);
    expect(pending.ibnr).toEqual({ consumedMinor: money(3), remainingMinor: "0", excessReversalMinor: money(2) });
    expect(evaluateOwnerEconomicPosition({ target: money(100), forecast: money(77), custody: pending })).toMatchObject({
      recognizedProfit: money(16), evidenceGap: money(84), forecastGap: money(23),
      realizedCash: { state: "STALE", amountMinor: money(17) },
    });
    expect(pending.currentAllocationReweightSignals).toEqual([{
      strategyId: "retention", interventionId: "intervention-earned", reversalAmount: money(5),
      cumulativeReversalRate: { numerator: money(5), denominator: money(21) },
      recommendedWeightMultiplier: 0.7619, reason: "LATE_REFUND", compensatingJournalId: "refund",
      emittedAt: refundedAt, executionAuthorityGranted: false,
    }]);
    const paid = replayEconomicCustody(scope, [...history, ...settlement()]);
    expect(paid.realizedCash).toEqual({ state: "KNOWN", amountMinor: money(12) });
    expect(paid.close).toEqual(closed.close);
    expect(paid.recognizedProfit).toBe(pending.recognizedProfit);
    expect(replayEconomicCustody(scope, [...posted, ...closing(posted), ...refund()]).realizedCash)
      .toEqual({ state: "UNKNOWN", amountMinor: null });
    expect(() => replayEconomicCustody(scope, [...history, ...settlement("1")]))
      .toThrow("FINANCE_REFUND_BANK_MATCH_INVALID");
    expect(replayEconomicCustody(scope, [...history, ...settlement(), withdraw(settlement()[0])]).realizedCash)
      .toEqual({ state: "CONFLICTING", amountMinor: null });
  });

  it("rejects rewritten closes, early and out-of-tail refunds, duplicate refunds, over-refunds and self-endorsement", () => {
    const posted = posting(), [closeProof, close] = closing(posted), closed = [...posted, closeProof, close];
    const replacement = { ...close, eventId: "close-rewrite", endorsementId: "rewrite-proof" };
    expect(() => replayEconomicCustody(scope, [...closed, endorse(replacement, "CLOSE", replacement.endorsementId), replacement]))
      .toThrow("FINANCE_PERIOD_FROZEN");
    expect(() => replayEconomicCustody(scope, [...closed, ...posting(earnings("backfill"))])).toThrow("FINANCE_PERIOD_FROZEN");
    expect(() => replayEconomicCustody(scope, [...posted, ...refund()])).toThrow("FINANCE_REVERSAL_OUTSIDE_TAIL");
    const delayedClose = { ...close, at: settledAt };
    expect(() => replayEconomicCustody(scope, [
      ...posted, endorse(delayedClose, "CLOSE", close.endorsementId), delayedClose, ...refund(),
    ])).toThrow("FINANCE_REVERSAL_OUTSIDE_TAIL");
    expect(() => replayEconomicCustody(scope, [...closed, ...refund({ at: scope.tailEndExclusiveAt })]))
      .toThrow("FINANCE_REVERSAL_OUTSIDE_TAIL");
    expect(() => replayEconomicCustody(scope, [...closed, ...refund({ amountMinor: money(22) })]))
      .toThrow("FINANCE_REVERSAL_EXCEEDS_ORIGINAL");
    expect(() => replayEconomicCustody(scope, [...closed, ...refund(), ...refund({ eventId: "duplicate", endorsementId: "duplicate-proof" })]))
      .toThrow("FINANCE_REVERSAL_ORIGINAL_UNAVAILABLE");
    const [proof, reversal] = refund();
    expect(() => replayEconomicCustody(scope, [...closed, { ...proof, endorserPrincipalId: scope.actingAgentId }, reversal]))
      .toThrow("FINANCE_SELF_ENDORSEMENT");
    const unboundClose = { ...close, earningsDigest: "0".repeat(64) };
    expect(() => replayEconomicCustody(scope, [...posted, endorse(unboundClose, "CLOSE", close.endorsementId), unboundClose]))
      .toThrow("FINANCE_CLOSE_EARNINGS_CUT_MISMATCH");
    const withdrawn = replayEconomicCustody(scope, [...closed, proof, reversal, withdraw(proof)]);
    expect(withdrawn.recognizedProfit).toBe("0");
    expect(withdrawn.currentAllocationReweightSignals).toEqual([]);
    expect(withdrawn.allocationReweightSignals).toHaveLength(1);
  });

  it("requires an identifiable loss-development basis and rounds fractional reserves up", () => {
    expect(estimateIbnrReserve({
      developmentAgeDays: 1, reportedMinor: "1",
      matureCohorts: [{ cohortId: "mature", reportedAtSameAgeMinor: "3", ultimateMinor: "4" }],
    }).reserveMinor).toBe("1");
    expect(() => estimateIbnrReserve({ ...reserveBasis,
      matureCohorts: [{ cohortId: "zero", reportedAtSameAgeMinor: "0", ultimateMinor: "0" }],
    })).toThrow("FINANCE_IBNR_DEVELOPMENT_UNIDENTIFIED");
    expect(() => estimateIbnrReserve({ ...reserveBasis, matureCohorts: [reserveBasis.matureCohorts[0]!, reserveBasis.matureCohorts[0]!] }))
      .toThrow("FINANCE_IBNR_COHORT_INVALID");
  });

  it("conserves every minor unit through two compensations and settlements", () => {
    const ranges = fc.bigInt({ min: 1n, max: 10n ** 22n });
    fc.assert(fc.property(ranges, ranges, ranges, (a, b, retained) => {
      const profit = a + b + retained, posted = posting(earnings("earned", String(profit)));
      const histories = [...posted, ...closing(posted), ...bank(), ...refund({ amountMinor: String(a) }),
        ...refund({ amountMinor: String(b), postingType: "CHARGEBACK", eventId: "second-refund",
          endorsementId: "second-proof", externalReversalId: "merchant-second" })];
      const original = settlement(String(a));
      const second = { ...settlement(String(b))[1], eventId: "second-bank", bankEntryId: "second-bank-line",
        endorsementId: "second-bank-proof", reversalJournalId: "second-refund" };
      const beforeBank = replayEconomicCustody(scope, histories);
      const afterBank = replayEconomicCustody(scope, [...histories, ...original, endorse(second, "BANK", second.endorsementId), second]);
      expect(afterBank.recognizedProfit).toBe(String(retained));
      expect(afterBank.close?.recognizedProfitMinor).toBe(String(profit));
      expect(afterBank.realizedCash).toEqual({ state: "KNOWN", amountMinor: String(17n * million - a - b) });
      expect(beforeBank.realizedCash).toEqual({ state: "STALE", amountMinor: money(17) });
      const [first, last] = afterBank.currentAllocationReweightSignals;
      expect(first?.recommendedWeightMultiplier).toBeLessThan(1);
      expect(last?.recommendedWeightMultiplier).toBeLessThanOrEqual(first!.recommendedWeightMultiplier);
      expect(last?.cumulativeReversalRate).toEqual({ numerator: String(a + b), denominator: String(profit) });
      const reserve = 3n * million, consumed = a + b < reserve ? a + b : reserve;
      expect(afterBank.ibnr).toEqual({
        consumedMinor: String(consumed), remainingMinor: String(reserve - consumed), excessReversalMinor: String(a + b - consumed),
      });
    }), { seed: 7102, numRuns: 100 });
  });
});
