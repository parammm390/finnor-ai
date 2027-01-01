import type { PoolClient } from "pg";
import { createHash } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import { z } from "zod";
import { canonical } from "../../governed-execution/src/protocol";
import type { TenantContext } from "../../shared-types/src/index";
import type { FieldTestReconciliationResult } from "../../shared-types/src/field-test-attribution";
import { MoneyRange, type AcceptedMandate, type MissionRecords } from "../../shared-types/src/mandate-v1";
import { MissionSource, type FinanceAssessment, type FinanceRead } from "../../shared-types/src/mission-ports";
import { fixed } from "./mandate-intake";

export const sameInstant = (a: string, b: string) => Date.parse(a) === Date.parse(b);

const custodyId = z.string().min(1).max(200).regex(/^[^\s\u0000-\u001f]+$/);
const currencyCode = z.string().regex(/^[A-Z]{3}$/);
const instant = z.union([z.iso.datetime({ precision: 0 }), z.iso.datetime({ precision: 3 })]);
const minorUnits = z.string().regex(/^(?:0|-?[1-9][0-9]{0,37})$/);
const nonnegativeMinor = minorUnits.refine(value => !value.startsWith("-"));
const positiveMinor = nonnegativeMinor.refine(value => value !== "0");
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const proofPurpose = z.enum(["DESTINATION", "JOURNAL", "COMPARATOR", "CLOSE", "BANK"]);
export const economicCustodyScope = z.strictObject({
  reportingEntityId: custodyId, currency: currencyCode, actingAgentId: custodyId,
  periodStartAt: instant, periodEndAt: instant, tailEndExclusiveAt: instant,
});
export type EconomicCustodyScope = z.infer<typeof economicCustodyScope>;

const journalLine = z.strictObject({
  account: custodyId, classification: z.enum(["EARNINGS", "BALANCE_SHEET"]),
  side: z.enum(["DEBIT", "CREDIT"]), amountMinor: positiveMinor,
});
const journalDraft = z.strictObject({
  entryId: custodyId, reportingEntityId: custodyId, currency: currencyCode, actingAgentId: custodyId,
  postingType: z.literal("EARNINGS"), strategyId: custodyId, interventionId: custodyId, accrualAt: instant,
  lines: z.array(journalLine).min(2).max(128),
});
export type FinanceJournal = Omit<z.infer<typeof journalDraft>, "postingType"> & {
  postingType: "EARNINGS" | "REFUND" | "CHARGEBACK" | "REVERSAL";
  endorserPrincipalId: string;
  originalJournalId?: string;
  closeId?: string;
};

const reserveBasis = z.strictObject({
  developmentAgeDays: z.number().int().positive().max(3660),
  reportedMinor: nonnegativeMinor,
  matureCohorts: z.array(z.strictObject({
    cohortId: custodyId, reportedAtSameAgeMinor: nonnegativeMinor, ultimateMinor: nonnegativeMinor,
  })).min(1).max(128),
});
const event = z.strictObject({ eventId: custodyId, at: instant });
export const economicCustodyOpening = event.extend({
  kind: z.literal("OPEN"), scope: economicCustodyScope,
  issuers: z.strictObject({ DESTINATION: z.uuid(), JOURNAL: z.uuid(), COMPARATOR: z.uuid(), CLOSE: z.uuid(), BANK: z.uuid() }),
});
const endorsed = event.extend({ endorsementId: custodyId });
export const economicCustodyCommand = z.discriminatedUnion("kind", [
  event.extend({ kind: z.literal("ENDORSE"), purpose: proofPurpose, subjectId: custodyId,
    subjectDigest: digest, endorserPrincipalId: custodyId }),
  event.extend({ kind: z.literal("WITHDRAW"), endorsementId: custodyId,
    endorserPrincipalId: custodyId, reason: z.string().trim().min(1).max(512) }),
  event.extend({ kind: z.literal("POST"), journal: journalDraft,
    endorsements: z.strictObject({ destination: custodyId, journal: custodyId, comparator: custodyId }) }),
  endorsed.extend({ kind: z.literal("CLOSE"), reserveBasis, earningsDigest: digest }),
  endorsed.extend({ kind: z.literal("REVERSE"), closeId: custodyId, originalJournalId: custodyId,
    externalReversalId: custodyId, postingType: z.enum(["REFUND", "CHARGEBACK", "REVERSAL"]), amountMinor: positiveMinor }),
  endorsed.extend({ kind: z.literal("BANK_BASELINE"), bankEntryId: custodyId, amountMinor: minorUnits }),
  endorsed.extend({ kind: z.literal("REFUND_SETTLED"), bankEntryId: custodyId, reversalJournalId: custodyId, amountMinor: positiveMinor }),
]);
export type EconomicCustodyCommand = z.infer<typeof economicCustodyCommand>;
type Endorsement = Extract<EconomicCustodyCommand, { kind: "ENDORSE" }>;
type ClaimCommand = Exclude<EconomicCustodyCommand, { kind: "ENDORSE" | "WITHDRAW" }>;
const custodyDigest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
function freezeCustody<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeCustody(child);
    Object.freeze(value);
  }
  return value;
}

export function financeCustodySubjectDigest(scope: EconomicCustodyScope, command: ClaimCommand): string {
  if (command.kind === "POST") {
    const { endorsements: _, ...claim } = command;
    return custodyDigest({ scope, claim });
  }
  const { endorsementId: _, ...claim } = command;
  return custodyDigest({ scope, claim });
}

export class EconomicCustodyFault extends Error {
  constructor(readonly code: string) { super(code); }
}
function custodyRefuse(code: string): never { throw new EconomicCustodyFault(code); }
const time = Date.parse;
const min = (a: bigint, b: bigint) => a < b ? a : b;

function journalProfit(journal: Pick<FinanceJournal, "lines">): bigint {
  let debit = 0n, credit = 0n, profit = 0n;
  const accounts = new Map<string, string>();
  for (const line of journal.lines) {
    const prior = accounts.get(line.account);
    if (prior && prior !== line.classification) custodyRefuse("FINANCE_ACCOUNT_CLASSIFICATION_CONFLICT");
    accounts.set(line.account, line.classification);
    const amount = BigInt(line.amountMinor);
    if (line.side === "DEBIT") debit += amount;
    else credit += amount;
    if (line.classification === "EARNINGS") profit += line.side === "CREDIT" ? amount : -amount;
  }
  if (debit !== credit) custodyRefuse("FINANCE_JOURNAL_UNBALANCED");
  return profit;
}

export function estimateIbnrReserve(input: z.infer<typeof reserveBasis>) {
  const basis = reserveBasis.parse(input);
  let reported = 0n, ultimate = 0n;
  const cohorts = new Set<string>();
  for (const cohort of basis.matureCohorts) {
    const early = BigInt(cohort.reportedAtSameAgeMinor), final = BigInt(cohort.ultimateMinor);
    if (cohorts.has(cohort.cohortId) || final < early) custodyRefuse("FINANCE_IBNR_COHORT_INVALID");
    cohorts.add(cohort.cohortId);
    reported += early;
    ultimate += final;
  }
  if (reported === 0n) custodyRefuse("FINANCE_IBNR_DEVELOPMENT_UNIDENTIFIED");
  const unreported = BigInt(basis.reportedMinor) * (ultimate - reported);
  return freezeCustody({
    method: "VOLUME_WEIGHTED_LOSS_DEVELOPMENT" as const,
    basis,
    developmentFactor: { numerator: String(ultimate), denominator: String(reported) },
    reserveMinor: String((unreported + reported - 1n) / reported),
  });
}

export interface AllocationReweightSignal {
  readonly strategyId: string;
  readonly interventionId: string;
  readonly reversalAmount: string;
  readonly cumulativeReversalRate: { readonly numerator: string; readonly denominator: string };
  readonly recommendedWeightMultiplier: number;
  readonly reason: "LATE_REFUND" | "LATE_CHARGEBACK" | "LATE_REVERSAL";
  readonly compensatingJournalId: string;
  readonly emittedAt: string;
  readonly executionAuthorityGranted: false;
}

export type ReconciledEconomicCash =
  | { readonly state: "UNKNOWN" | "CONFLICTING"; readonly amountMinor: null }
  | { readonly state: "KNOWN" | "STALE"; readonly amountMinor: string };

interface ClosedCustodyPeriod {
  closeId: string;
  closedAt: string;
  recognizedProfitMinor: string;
  journalIds: string[];
  ibnr: ReturnType<typeof estimateIbnrReserve>;
}

function reverseEarnings(amount: string): FinanceJournal["lines"] {
  // A compensating journal recognizes the loss and the separate refund payable;
  // evidence of the eventual transfer is never inferred from this payable.
  return [
    { account: "earnings-reversal", classification: "EARNINGS", side: "DEBIT", amountMinor: amount },
    { account: "refund-payable", classification: "BALANCE_SHEET", side: "CREDIT", amountMinor: amount },
  ];
}

type CustodyClaim = { journalId: string; current: boolean; attributableProfitMinor: string | null };
export function financeCustodyCloseDigest(claims: readonly CustodyClaim[]) {
  return custodyDigest(claims.filter(row => row.current)
    .map(({ journalId, attributableProfitMinor }) => ({ journalId, attributableProfitMinor })));
}

export function replayEconomicCustody(input: EconomicCustodyScope, history: readonly EconomicCustodyCommand[]) {
  const scope = economicCustodyScope.parse(input);
  const start = time(scope.periodStartAt), end = time(scope.periodEndAt), tail = time(scope.tailEndExclusiveAt);
  if (!(start < end && end < tail)) custodyRefuse("FINANCE_CUSTODY_CALENDAR_INVALID");
  const ids = new Map<string, EconomicCustodyCommand>();
  const endorsements = new Map<string, Endorsement>();
  const withdrawals = new Set<string>();
  const earnings = new Map<string, { journal: FinanceJournal; profit: bigint; dependencies: string[] }>();
  const reversals = new Map<string, { journal: FinanceJournal; amount: bigint; at: string; signal: AllocationReweightSignal }>();
  const strategyGross = new Map<string, bigint>(), strategyReversed = new Map<string, bigint>();
  const reversed = new Map<string, bigint>();
  const refundIds = new Set<string>(), bankIds = new Set<string>();
  const settlements = new Map<string, Extract<EconomicCustodyCommand, { kind: "REFUND_SETTLED" }>>();
  let close: ClosedCustodyPeriod | null = null;
  let cashBaseline: Extract<EconomicCustodyCommand, { kind: "BANK_BASELINE" }> | null = null;
  let totalReversed = 0n;

  function proof(id: string, purpose: Endorsement["purpose"], subject: ClaimCommand) {
    const found = endorsements.get(id);
    if (!found || withdrawals.has(id) || found.purpose !== purpose || found.subjectId !== subject.eventId ||
        found.subjectDigest !== financeCustodySubjectDigest(scope, subject) || time(found.at) < time(subject.at))
      custodyRefuse("FINANCE_ENDORSEMENT_UNAVAILABLE");
    return found;
  }
  const active = (dependencies: readonly string[]) => dependencies.every(id => !withdrawals.has(id));
  const claimsAt = (closeValid = true): CustodyClaim[] => [...earnings].map(([id, row]) => {
    const current = closeValid && active(row.dependencies);
    return { journalId: id, current, attributableProfitMinor: current ? String(row.profit - (reversed.get(id) ?? 0n)) : null };
  });
  const totalProfit = (claims: readonly CustodyClaim[]) => claims.reduce((total, value) =>
    total + BigInt(value.attributableProfitMinor ?? "0"), 0n);

  for (const value of history) {
    const entry = economicCustodyCommand.parse(value);
    const at = time(entry.at);
    if (ids.has(entry.eventId)) custodyRefuse("FINANCE_CUSTODY_EVENT_DUPLICATE");
    ids.set(entry.eventId, entry);
    switch (entry.kind) {
      case "ENDORSE":
        if (entry.endorserPrincipalId === scope.actingAgentId) custodyRefuse("FINANCE_SELF_ENDORSEMENT");
        endorsements.set(entry.eventId, entry);
        break;
      case "WITHDRAW": {
        const prior = endorsements.get(entry.endorsementId);
        if (!prior || prior.endorserPrincipalId !== entry.endorserPrincipalId || time(prior.at) > at ||
            withdrawals.has(entry.endorsementId))
          custodyRefuse("FINANCE_ENDORSEMENT_WITHDRAWAL_INVALID");
        withdrawals.add(entry.endorsementId);
        break;
      }
      case "POST": {
        if (close) custodyRefuse("FINANCE_PERIOD_FROZEN");
        const { journal, endorsements: refs } = entry;
        const accrual = time(journal.accrualAt);
        if (journal.entryId !== entry.eventId || journal.reportingEntityId !== scope.reportingEntityId ||
            journal.currency !== scope.currency || journal.actingAgentId !== scope.actingAgentId ||
            !(start <= accrual && accrual < end && accrual <= at))
          custodyRefuse("FINANCE_JOURNAL_SCOPE_INVALID");
        const profit = journalProfit(journal);
        proof(refs.destination, "DESTINATION", entry);
        const signer = proof(refs.journal, "JOURNAL", entry);
        proof(refs.comparator, "COMPARATOR", entry);
        earnings.set(entry.eventId, { journal: { ...journal, endorserPrincipalId: signer.endorserPrincipalId },
          profit, dependencies: [refs.destination, refs.journal, refs.comparator] });
        break;
      }
      case "CLOSE": {
        if (close) custodyRefuse("FINANCE_PERIOD_FROZEN");
        if (!(end <= at && at < tail)) custodyRefuse("FINANCE_CLOSE_OUTSIDE_WINDOW");
        proof(entry.endorsementId, "CLOSE", entry);
        const claims = claimsAt();
        if (entry.earningsDigest !== financeCustodyCloseDigest(claims))
          custodyRefuse("FINANCE_CLOSE_EARNINGS_CUT_MISMATCH");
        close = {
          closeId: entry.eventId, closedAt: entry.at, recognizedProfitMinor: String(totalProfit(claims)),
          journalIds: claims.filter(value => value.current).map(value => value.journalId),
          ibnr: estimateIbnrReserve(entry.reserveBasis),
        };
        for (const id of close.journalIds) {
          const { journal, profit } = earnings.get(id)!;
          if (profit > 0n) strategyGross.set(journal.strategyId, (strategyGross.get(journal.strategyId) ?? 0n) + profit);
        }
        break;
      }
      case "REVERSE": {
        if (!close || entry.closeId !== close.closeId || !(time(close.closedAt) <= at && at < tail))
          custodyRefuse("FINANCE_REVERSAL_OUTSIDE_TAIL");
        const original = earnings.get(entry.originalJournalId);
        if (!original || !close.journalIds.includes(entry.originalJournalId) || refundIds.has(entry.externalReversalId))
          custodyRefuse("FINANCE_REVERSAL_ORIGINAL_UNAVAILABLE");
        const signer = proof(entry.endorsementId, "JOURNAL", entry);
        const amount = BigInt(entry.amountMinor), accumulated = (reversed.get(entry.originalJournalId) ?? 0n) + amount;
        if (accumulated > original.profit) custodyRefuse("FINANCE_REVERSAL_EXCEEDS_ORIGINAL");
        reversed.set(entry.originalJournalId, accumulated);
        refundIds.add(entry.externalReversalId);
        original.dependencies.push(entry.endorsementId);
        totalReversed += amount;
        const { strategyId, interventionId } = original.journal;
        const gross = strategyGross.get(strategyId)!;
        const refunded = (strategyReversed.get(strategyId) ?? 0n) + amount;
        strategyReversed.set(strategyId, refunded);
        const lines = reverseEarnings(entry.amountMinor);
        const journal = {
          ...original.journal, entryId: entry.eventId, postingType: entry.postingType, accrualAt: entry.at,
          lines, endorserPrincipalId: signer.endorserPrincipalId, originalJournalId: original.journal.entryId, closeId: close.closeId,
        };
        const signal: AllocationReweightSignal = {
          strategyId, interventionId, reversalAmount: entry.amountMinor,
          cumulativeReversalRate: { numerator: String(refunded), denominator: String(gross) },
          recommendedWeightMultiplier: Number(10_000n - (refunded * 10_000n + gross - 1n) / gross) / 10_000,
          reason: entry.postingType === "REFUND" ? "LATE_REFUND" :
            entry.postingType === "CHARGEBACK" ? "LATE_CHARGEBACK" : "LATE_REVERSAL",
          compensatingJournalId: journal.entryId, emittedAt: entry.at, executionAuthorityGranted: false,
        };
        reversals.set(entry.eventId, { journal, amount, at: entry.at, signal });
        break;
      }
      case "BANK_BASELINE":
        if (cashBaseline || bankIds.has(entry.bankEntryId) || at < start) custodyRefuse("FINANCE_BANK_BASELINE_CONFLICT");
        proof(entry.endorsementId, "BANK", entry);
        bankIds.add(entry.bankEntryId);
        cashBaseline = entry;
        break;
      case "REFUND_SETTLED": {
        const refund = reversals.get(entry.reversalJournalId);
        if (!refund || !cashBaseline || !(time(cashBaseline.at) < at && time(refund.at) <= at) ||
            BigInt(entry.amountMinor) !== refund.amount || bankIds.has(entry.bankEntryId) || settlements.has(entry.reversalJournalId))
          custodyRefuse("FINANCE_REFUND_BANK_MATCH_INVALID");
        proof(entry.endorsementId, "BANK", entry);
        settlements.set(entry.reversalJournalId, entry);
        bankIds.add(entry.bankEntryId);
        break;
      }
    }
  }

  let realizedCash: ReconciledEconomicCash = { state: "UNKNOWN", amountMinor: null };
  if (cashBaseline && !withdrawals.has(cashBaseline.endorsementId)) {
    const confirmed = [...settlements.values()].filter(row => !withdrawals.has(row.endorsementId));
    const balance = confirmed.reduce((sum, row) => sum - BigInt(row.amountMinor), BigInt(cashBaseline.amountMinor));
    realizedCash = confirmed.length === settlements.size
      ? { state: confirmed.length === reversals.size ? "KNOWN" : "STALE", amountMinor: String(balance) }
      : { state: "CONFLICTING", amountMinor: null };
  }
  const consumed = close ? min(BigInt(close.ibnr.reserveMinor), totalReversed) : 0n;
  const closeProof = close && ids.get(close.closeId);
  const closeValid = closeProof?.kind !== "CLOSE" || !withdrawals.has(closeProof.endorsementId);
  const claims = claimsAt(closeValid);
  return freezeCustody({
    scope, close, recognizedProfit: String(totalProfit(claims)), realizedCash, claims,
    journals: [...earnings.values()].map(row => row.journal).concat([...reversals.values()].map(row => row.journal)),
    withdrawnEndorsementIds: [...withdrawals],
    allocationReweightSignals: [...reversals.values()].map(row => row.signal),
    currentAllocationReweightSignals: [...reversals.values()]
      .filter(row => closeValid && active(earnings.get(row.journal.originalJournalId!)!.dependencies))
      .map(row => row.signal),
    ibnr: close ? {
      consumedMinor: String(consumed), remainingMinor: String(BigInt(close.ibnr.reserveMinor) - consumed),
      excessReversalMinor: String(totalReversed - consumed),
    } : null,
  });
}

export function evaluateOwnerEconomicPosition(input: {
  target: string; forecast: string; custody: ReturnType<typeof replayEconomicCustody>;
}) {
  const target = positiveMinor.parse(input.target), forecast = minorUnits.parse(input.forecast);
  const { recognizedProfit, realizedCash } = input.custody;
  return freezeCustody({
    target, forecast, forecastGap: String(BigInt(target) - BigInt(forecast)),
    recognizedProfit, evidenceGap: String(BigInt(target) - BigInt(recognizedProfit)), realizedCash,
  });
}

export interface ScorecardBounds { readonly lower: number; readonly upper: number }
interface SequentialLook {
  readonly blockCount: number;
  readonly mean: number;
  readonly lower: number;
  readonly upper: number;
  readonly eValue: number;
  readonly logEValue: number;
}

const scorecardNumber = (value: number) => {
  if (!Number.isFinite(value) || Math.abs(value) > 1e100) throw new RangeError("SCORECARD_INVALID_NUMBER");
  return value;
};
function scorecardWidth(bounds: ScorecardBounds) {
  const width = scorecardNumber(bounds.upper) - scorecardNumber(bounds.lower);
  if (width <= 0) throw new RangeError("SCORECARD_INVALID_BOUNDS");
  return width;
}
function requireInBounds(value: number, bounds: ScorecardBounds) {
  if (scorecardNumber(value) < bounds.lower || value > bounds.upper)
    throw new RangeError("SCORECARD_OBSERVATION_OUT_OF_BOUNDS");
}
const bettingScales = Array.from({ length: 28 }, (_, i) => 2 ** (2 - i));
const logMixtureWeight = Math.log(2 * bettingScales.length);

// Mix fixed positive and negative Hoeffding bets. Each exponential is a
// supermartingale at the true conditional mean; Ville bounds all looks at once.
function sequentialMean(
  observations: readonly { value: number; predictableWidth: number }[],
  bounds: ScorecardBounds, alpha: number, nullMean: number,
) {
  const width = scorecardWidth(bounds);
  if (!(0 < alpha && alpha < 1)) throw new RangeError("SCORECARD_INVALID_ALPHA");
  scorecardNumber(nullMean);
  const normalizedNull = (nullMean - bounds.lower) / width;
  if (!(Math.abs(normalizedNull) <= 1e280)) throw new RangeError("SCORECARD_NULL_SCALE_INVALID");
  const barrier = -Math.log(alpha);
  let sum = 0, varianceClock = 0;
  const peekingHistory: SequentialLook[] = [];
  for (const [index, observation] of observations.entries()) {
    const n = index + 1;
    sum += (observation.value - bounds.lower) / width;
    varianceClock += (observation.predictableWidth / width) ** 2 / 8;
    const penalties = bettingScales.map(bet => bet * bet * varianceClock);
    const logE = (distance: number) => {
      let max = -Infinity;
      for (let i = 0; i < bettingScales.length; i++)
        max = Math.max(max, bettingScales[i]! * distance - penalties[i]!);
      let total = 0;
      for (let i = 0; i < bettingScales.length; i++) {
        const shift = bettingScales[i]! * distance, base = -penalties[i]! - max;
        total += Math.exp(base + shift) + Math.exp(base - shift);
      }
      return max + Math.log(total) - logMixtureWeight;
    };
    const mean = bounds.lower + width * (sum / n);
    let lo = 0, hi = Math.max(Math.abs(sum), Math.abs(n - sum));
    if (logE(hi) >= barrier) {
      for (let step = 0; step < 48; step++) {
        const mid = (lo + hi) / 2;
        if (logE(mid) < barrier) lo = mid;
        else hi = mid;
      }
    }
    const constrain = (value: number) => Math.min(bounds.upper, Math.max(bounds.lower, value));
    const lower = constrain(bounds.lower + width * ((sum - hi) / n));
    const upper = constrain(bounds.lower + width * ((sum + hi) / n));
    const logEValue = logE(Math.abs(sum - n * normalizedNull));
    peekingHistory.push({
      blockCount: n, mean, lower, upper, logEValue,
      eValue: logEValue >= Math.log(Number.MAX_VALUE) ? Number.MAX_VALUE : Math.exp(logEValue),
    });
  }
  return { peekingSafe: true as const, alpha, nullMean, peekingHistory, latest: peekingHistory.at(-1) ?? null };
}

/** Bounds must be fixed before outcomes; inference assumes a common
 * conditional mean and the stated bounded support at every look. */
export function computeAnytimeEValueConfidenceSequence(input: {
  observations: readonly number[]; bounds: ScorecardBounds; alpha?: number; nullMean?: number;
}) {
  const width = scorecardWidth(input.bounds);
  return sequentialMean(input.observations.map(value => {
    requireInBounds(value, input.bounds);
    return { value, predictableWidth: width };
  }), input.bounds, input.alpha ?? .05, input.nullMean ?? input.bounds.lower + width / 2);
}

class CupedMoments {
  count = 0;
  meanX = 0;
  meanY = 0;
  squareX = 0;
  coMoment = 0;
  get theta() { return this.squareX > 0 ? this.coMoment / this.squareX : 0; }
  add(x: number, y: number) {
    this.count++;
    const dx = x - this.meanX, dy = y - this.meanY;
    this.meanX += dx / this.count;
    this.meanY += dy / this.count;
    this.squareX += dx * (x - this.meanX);
    this.coMoment += dx * (y - this.meanY);
  }
}
function sampleVariance(values: readonly number[]) {
  let mean = 0, squares = 0;
  values.forEach((value, i) => {
    const difference = value - mean;
    mean += difference / (i + 1);
    squares += difference * (value - mean);
  });
  return values.length > 1 ? squares / (values.length - 1) : 0;
}
function cupedVariances(raw: readonly number[], adjusted: readonly number[]) {
  const rawVariance = sampleVariance(raw), adjustedVariance = sampleVariance(adjusted);
  return { rawVariance, adjustedVariance, varianceReductionRatio: rawVariance ? 1 - adjustedVariance / rawVariance : 0 };
}
/** Descriptive fit only: do not reuse this same-sample adjustment for a
 * sequential test. The live scorecard instead fits on strictly prior blocks. */
export function computeCupedAdjustedBlocks(blocks: readonly { outcome: number; covariate: number }[]) {
  const fit = new CupedMoments();
  for (const { outcome, covariate } of blocks) fit.add(scorecardNumber(covariate), scorecardNumber(outcome));
  const theta = scorecardNumber(fit.theta);
  const adjustedBlocks = blocks.map(row => scorecardNumber(row.outcome - theta * (row.covariate - fit.meanX)));
  return { theta, covariateMean: fit.meanX, adjustedBlocks, ...cupedVariances(blocks.map(row => row.outcome), adjustedBlocks) };
}

export interface ScorecardEconomics {
  readonly grossBenefit: number;
  readonly programmeCost: number;
  readonly humanRescueCost: number;
  readonly reversals: number;
}
interface ScorecardControllerPlan {
  readonly id: string;
  readonly netProfitBounds: ScorecardBounds;
  readonly cuped?: { readonly bounds: ScorecardBounds; readonly knownMean: number };
}
export interface HundredXScorecardInput {
  // Fix the eligible cohort, bounds, alpha, and any known covariate means
  // before observing outcomes. Submit every matched block in append order.
  readonly centropy: ScorecardControllerPlan;
  readonly eligibleRivals: readonly ScorecardControllerPlan[];
  readonly blocks: readonly {
    readonly blockId: string;
    readonly centropy: ScorecardEconomics & { readonly prePeriodCovariate?: number };
    readonly rivals: Readonly<Record<string, (ScorecardEconomics & { readonly prePeriodCovariate?: number }) | undefined>>;
  }[];
  readonly operatingDays: number;
  readonly materialDenominatorFloor: number;
  readonly alpha?: number;
}

function scorecardSeries(plan: ScorecardControllerPlan,
  rows: readonly (ScorecardEconomics & { readonly prePeriodCovariate?: number })[], alpha: number) {
  const width = scorecardWidth(plan.netProfitBounds);
  const fit = new CupedMoments(), raw: number[] = [], coefficients: number[] = [];
  const totals = { grossBenefit: 0, programmeCosts: 0, humanRescueCosts: 0, reversals: 0, netProfit: 0 };
  const observations = rows.map(row => {
    const gross = scorecardNumber(row.grossBenefit);
    const costs = [row.programmeCost, row.humanRescueCost, row.reversals].map(scorecardNumber);
    if (costs.some(cost => cost < 0)) throw new RangeError("SCORECARD_NEGATIVE_COST");
    const net = gross - row.programmeCost - row.humanRescueCost - row.reversals;
    requireInBounds(net, plan.netProfitBounds);
    raw.push(net);
    totals.grossBenefit += gross;
    totals.programmeCosts += row.programmeCost;
    totals.humanRescueCosts += row.humanRescueCost;
    totals.reversals += row.reversals;
    totals.netProfit += net;
    if (!plan.cuped) {
      if (row.prePeriodCovariate !== undefined) throw new RangeError("SCORECARD_CUPED_PLAN_REQUIRED");
      return { value: net, predictableWidth: width };
    }
    const x = row.prePeriodCovariate;
    if (x === undefined) throw new RangeError("SCORECARD_COVARIATE_REQUIRED");
    requireInBounds(x, plan.cuped.bounds);
    const span = scorecardWidth(plan.cuped.bounds);
    // Cap on the normalized scale; the interval width is predictable even
    // though coefficients change. A fixed known mean preserves the estimand.
    const coefficient = Math.max(-1, Math.min(1, fit.theta));
    fit.add((x - plan.cuped.bounds.lower) / span, (net - plan.netProfitBounds.lower) / width);
    coefficients.push(coefficient * (width / span));
    return {
      value: net - coefficient * ((x - plan.cuped.knownMean) / span) * width,
      predictableWidth: width * (1 + Math.abs(coefficient)),
    };
  });
  if (plan.cuped) {
    scorecardWidth(plan.cuped.bounds);
    requireInBounds(plan.cuped.knownMean, plan.cuped.bounds);
  }
  const adjusted = observations.map(row => row.value);
  return {
    ...totals, meanNetProfit: raw.length ? totals.netProfit / raw.length : null,
    netProfitByBlock: raw,
    cuped: plan.cuped ? { coefficients, adjustedBlocks: adjusted, ...cupedVariances(raw, adjusted) } : null,
    ...sequentialMean(observations, plan.netProfitBounds, alpha, 0),
  };
}

export function evaluateHundredXScorecard(input: HundredXScorecardInput) {
  const { centropy, eligibleRivals, blocks, operatingDays, materialDenominatorFloor, alpha = .05 } = input;
  if (!(0 < alpha && alpha < 1)) throw new RangeError("SCORECARD_INVALID_ALPHA");
  if (!(scorecardNumber(materialDenominatorFloor) > 0)) throw new RangeError("SCORECARD_INVALID_MATERIAL_FLOOR");
  if (!Number.isSafeInteger(operatingDays) || operatingDays < 0) throw new RangeError("SCORECARD_INVALID_OPERATING_DAYS");
  const ids = new Set([centropy.id, ...eligibleRivals.map(rival => rival.id)]);
  if (ids.size !== eligibleRivals.length + 1 || [...ids].some(id => !id.trim()))
    throw new RangeError("SCORECARD_CONTROLLER_IDS_INVALID");
  const seen = new Set<string>();
  for (const block of blocks) {
    if (!block.blockId.trim() || seen.has(block.blockId)) throw new RangeError("SCORECARD_BLOCK_IDS_INVALID");
    seen.add(block.blockId);
    if (Object.keys(block.rivals).length !== eligibleRivals.length ||
        eligibleRivals.some(rival => !Object.hasOwn(block.rivals, rival.id) || !block.rivals[rival.id]))
      throw new RangeError("SCORECARD_INCOMPLETE_MATCHED_BLOCK");
  }
  const perControllerAlpha = alpha / ids.size;
  const primary = scorecardSeries(centropy, blocks.map(block => block.centropy), perControllerAlpha);
  const rivals = eligibleRivals.map(plan => ({
    id: plan.id, ...scorecardSeries(plan, blocks.map(block => block.rivals[plan.id]!), perControllerAlpha),
  }));
  const strongest = rivals.reduce<typeof rivals[number] | null>((best, rival) => {
    if (!rival.latest) return best;
    if (!best || rival.latest.upper > best.latest!.upper ||
        (rival.latest.upper === best.latest!.upper && rival.id < best.id)) return rival;
    return best;
  }, null);
  const L_centropy = primary.latest?.lower ?? null, U_rival = strongest?.latest?.upper ?? null;
  const blockingReasons: string[] = [];
  if (blocks.length < 30) blockingReasons.push("MINIMUM_INDEPENDENT_BLOCKS_NOT_MET");
  if (operatingDays < 90) blockingReasons.push("MINIMUM_OPERATING_DAYS_NOT_MET");
  if (!eligibleRivals.length) blockingReasons.push("NO_ELIGIBLE_RIVAL");
  if (U_rival === null || U_rival <= 0) blockingReasons.push("NON_POSITIVE_OR_UNAVAILABLE_DENOMINATOR");
  else if (U_rival < materialDenominatorFloor) blockingReasons.push("IMMATERIAL_DENOMINATOR");
  if (L_centropy === null || U_rival === null || U_rival <= 0 || L_centropy < 100 * U_rival)
    blockingReasons.push("HUNDRED_X_THRESHOLD_NOT_MET");
  return freezeCustody({
    status: blockingReasons.length ? "BLOCKED" as const : "PASS" as const,
    ...primary, blockingReasons, blockCount: blocks.length, operatingDays, alpha, perControllerAlpha,
    rivals, L_centropy, U_rival, strongestRivalId: strongest?.id ?? null,
    achievedMultiple: L_centropy !== null && U_rival !== null && U_rival > 0 ? L_centropy / U_rival : null,
    eValue: primary.latest?.eValue ?? 1, executionAuthorityGranted: false as const,
  });
}

const average = (values: readonly number[]) => values.reduce((sum, value) => sum + value / values.length, 0);
function projectSimplex(point: readonly number[]) {
  const ordered = [...point].sort((a, b) => b - a);
  let sum = 0, threshold = 0;
  ordered.forEach((value, i) => {
    sum += value;
    const candidate = (sum - 1) / (i + 1);
    if (value > candidate) threshold = candidate;
  });
  const positive = point.map(value => Math.max(0, value - threshold));
  const mass = positive.reduce((a, b) => a + b, 0);
  return positive.map(value => value / mass);
}

// An unpenalized intercept drops out by centering each trajectory. The
// simplex dual gap certifies the objective error of the projected solution.
function fitSyntheticWeights(columns: readonly (readonly number[])[], target: readonly number[], ridge: number) {
  const center = (values: readonly number[]) => {
    const mean = average(values);
    return values.map(value => value - mean);
  };
  const predictors = columns.map(center), response = center(target);
  const scale = Math.sqrt(ridge) || 0;
  const max = [...predictors, response].reduce((top, col) =>
    col.reduce((value, entry) => Math.max(value, Math.abs(entry)), top), scale) || 1;
  const matrix = predictors.map(col => col.map(value => value / max));
  const y = response.map(value => value / max);
  const penalty = (scale / max) ** 2;
  const dot = (a: readonly number[], b: readonly number[]) => a.reduce((sum, value, i) => sum + value * b[i]!, 0);
  const lipschitz = matrix.reduce((sum, col) => sum + dot(col, col), penalty);
  let weights = columns.map(() => 1 / columns.length);
  if (lipschitz === 0) return weights;
  let extrapolated = weights, momentum = 1;
  const gradient = (at: readonly number[]) => {
    const residual = y.map((value, i) => matrix.reduce((sum, col, j) => sum + col[i]! * at[j]!, -value));
    return matrix.map((col, j) => dot(col, residual) + penalty * at[j]!);
  };
  const gapTolerance = 1e-10;
  for (let iteration = 0; iteration < 20_000; iteration++) {
    const g = gradient(weights);
    if (dot(g, weights) - g.reduce((min, value) => Math.min(min, value), Infinity) <= gapTolerance) return weights;
    const step = gradient(extrapolated);
    const next = projectSimplex(extrapolated.map((value, i) => value - step[i]! / lipschitz));
    const nextMomentum = (1 + Math.sqrt(1 + 4 * momentum ** 2)) / 2;
    extrapolated = next.map((value, i) => value + ((momentum - 1) / nextMomentum) * (value - weights[i]!));
    weights = next;
    momentum = nextMomentum;
  }
  throw new RangeError("SDID_SIMPLEX_DID_NOT_CONVERGE");
}

export interface SdidPanel {
  readonly prePeriodCount: number;
  readonly treated: readonly (readonly number[])[];
  readonly controls: readonly (readonly number[])[];
  readonly unitRidge?: number;
}

/** SDID point estimate for a balanced panel with a common adoption date.
 * Nonnegative weights adjust the pre/post contrast; this supplies no CS. */
export function computeSdidEstimate(input: SdidPanel) {
  const { prePeriodCount: pre, treated, controls, unitRidge = 0 } = input;
  const periods = treated[0]?.length ?? 0;
  if (!Number.isSafeInteger(pre) || pre < 2 || pre >= periods || !controls.length ||
      [...treated, ...controls].some(row => row.length !== periods) || scorecardNumber(unitRidge) < 0)
    throw new RangeError("SDID_INVALID_PANEL");
  for (const row of [...treated, ...controls]) for (const value of row) scorecardNumber(value);
  const treatedMean = Array.from({ length: periods }, (_, i) => average(treated.map(row => row[i]!)));
  const omega = fitSyntheticWeights(controls.map(row => row.slice(0, pre)), treatedMean.slice(0, pre), unitRidge);
  const lambda = fitSyntheticWeights(Array.from({ length: pre }, (_, i) => controls.map(row => row[i]!)),
    controls.map(row => average(row.slice(pre))), 0);
  const gaps = treatedMean.map((value, i) => controls.reduce((gap, row, j) => gap - omega[j]! * row[i]!, value));
  const preGap = lambda.reduce((sum, weight, i) => sum + weight * gaps[i]!, 0);
  const postGap = average(gaps.slice(pre));
  return freezeCustody({ treatmentEffect: postGap - preGap, omega, lambda, preGap, postGap });
}

/** Read a single aggregate, never sum overlapping intervention, cash or
 * accounting views. A superseded assessment cannot become current on replay. */
export async function resolveMissionFinance(client: PoolClient, ctx: TenantContext, m: AcceptedMandate, reader?: FinanceRead, profile?: MissionRecords | null): Promise<FinanceAssessment | null> {
  const basis = m.basis, registration = basis?.ledger, baseline = basis?.baseline;
  if (!basis || !registration || !baseline || !m.period || !m.intent.target ||
      m.intent.metric !== "incremental_net_profit" || baseline.matchedMetric !== m.intent.metric ||
      m.reportingCurrency !== basis.currency || ctx.tenantId !== m.tenantId || ctx.employeeId !== ctx.userId ||
      !sameInstant(baseline.period.startAt, m.period.startAt) || !sameInstant(baseline.period.endAt, m.period.endAt)) return null;
  // S7, protected owner transport and programme readers are only needed
  // for a registered finance read. Keep them off normal worker startup.
  const { economicHash } = await import("../../epistemic-runtime/src/economic-attribution");
  const { parseFieldTestMandate } = await import("../../epistemic-runtime/src/field-test-attribution");
  const { readEnterpriseFieldTestLedgerHistory, readEnterpriseFieldTestValue } = await import("../../private-equity/src/enterprise-field-test-ledger");
  const { listStoredEconomicHistory, isStoredFinanceCustodyRecord } = await import("../../private-equity/src/economic-store");
  const { programmeMeasures, readMissionStatement } = await import("./mandate-measures");
  const native = { auth: ctx };
  const history = await readEnterpriseFieldTestLedgerHistory(native, { mandateRecordId: registration.id });
  if (!history.complete || history.records.some(isStoredFinanceCustodyRecord)) return null;
  const original = history.records.find(r => r.kind === "PREREGISTRATION" && same(r.ref, registration));
  if (!original || original.payload.mode !== "PROSPECTIVE" || original.principalId !== ctx.userId ||
      original.tenantId !== m.tenantId || Date.parse(original.knowledgeAt) >= Date.parse(m.period.startAt)) return null;
  const contract = parseFieldTestMandate(original.payload.mandate);
  if (!original.event.rightsRef || Date.parse(contract.registeredAt) > Date.parse(original.knowledgeAt) ||
      history.records.some(r => r.event.rightsRef !== original.event.rightsRef)) return null;
  if (!same(contract.reportingEntityRef, basis.reportingEntityRef) || !same(contract.eligiblePopulationRef, basis.eligiblePopulationRef) ||
      contract.reportingEntityId !== basis.reportingEntityId || contract.accountingBasis !== basis.accountingBasis ||
      contract.currency !== basis.currency || !sameInstant(contract.periodStartAt, m.period.startAt) ||
      !sameInstant(contract.periodEndAt, m.period.endAt) || fixed(contract.targetAdditionalNetProfit) !== fixed(m.intent.target) ||
      fixed(contract.annualRevenueBaseline) !== fixed(baseline.annualRevenue) ||
      !same(contract.comparatorProtocolRef, baseline.comparatorProtocolRef) ||
      contract.counterfactualMethod === "OBSERVATIONAL_UNIDENTIFIED" ||
      (contract.independentCausalReviewerRef.id === contract.independentFinanceReviewerRef.id &&
       contract.independentCausalReviewerRef.owner === contract.independentFinanceReviewerRef.owner)) return null;

  // A native episode belongs to its original input. For older standalone
  // registrations the first durable credit binds the entire assessment chain,
  // including corrections. The controller already holds the tenant cut lock.
  if (/^[a-f0-9-]{36}$/i.test(contract.episodeId) && contract.episodeId !== m.workInputId) return null;
  const other = await client.query(`SELECT 1 FROM finnor_os.work_mandate_revisions
    WHERE tenant_id=$1 AND work_id<>$2 AND body#>>'{source,registration,id}'=$3 LIMIT 1`,
    [ctx.tenantId, m.workId, registration.id]);
  if (other.rowCount) return null;

  const assessments = history.records.filter(r => r.kind === "ASSESSMENT");
  if (assessments.some((record, i) => record.revisionOf !== (assessments[i-1]?.ref.id ?? null) ||
      (i > 0 && Date.parse(assessments[i-1]!.knowledgeAt) >= Date.parse(record.knowledgeAt)))) return null;
  const latest = assessments.at(-1), prior = assessments.at(-2);
  if (!latest || latest.estimandId !== registration.id || latest.principalId !== ctx.userId ||
      latest.tenantId !== m.tenantId || latest.revisionOf !== (prior?.ref.id ?? null) ||
      (prior && Date.parse(prior.knowledgeAt) >= Date.parse(latest.knowledgeAt))) return null;
  const source = MissionSource.parse({ tenantId: m.tenantId, principalId: ctx.userId, workId: m.workId,
    workInputId: m.workInputId, loopId: m.loopId, registration, assessment: latest.ref });
  if (reader) {
    const selected = MissionSource.safeParse(await reader({ ...ctx }, structuredClone(m)));
    if (!selected.success || !same(source, selected.data)) return null;
  }

  const cut = latest.payload.historyKnowledgeAt;
  if (typeof cut !== "string" || latest.payload.historyComplete !== true || !(Date.parse(cut) <= Date.parse(latest.knowledgeAt))) return null;
  const refreshed = await listStoredEconomicHistory(native, registration.id, undefined, cut);
  if (!refreshed.complete || refreshed.hasFieldTestEntriesCommittedAfterCut ||
      !same(history.records.map(r => r.ref), refreshed.records.map(r => r.ref)) ||
      history.records.some(r => r.kind === "INVALIDATION" ||
        (r.kind !== "ASSESSMENT" && r.kind !== "PREREGISTRATION" && Date.parse(r.knowledgeAt) >= Date.parse(cut)))) return null;

  const result = latest.payload.reconciliation as FieldTestReconciliationResult | undefined;
  if (result?.schema !== "finnor.field-test-reconciliation.v1" || result.version !== contract.version ||
      result.semanticOwner !== "S7" || result.tenantId !== m.tenantId || result.principalId !== ctx.userId ||
      !same(result.mandateRef, registration) || !same(result.priorReconciliationRef, prior?.ref ?? null) ||
      result.reportingEntityId !== basis.reportingEntityId || result.currency !== basis.currency ||
      !sameInstant(result.asOf, latest.validAt) || Date.parse(result.asOf) > Date.now() ||
      Date.parse(result.asOf) < Date.parse(m.period.startAt) || Date.parse(result.asOf) > Date.parse(m.period.endAt) ||
      fixed(result.programmeOpportunityLedger.targetAdditionalNetProfit) !== fixed(m.intent.target) ||
      result.executionAuthorityGranted !== false || result.capabilityAdmissionGranted !== false) return null;
  const { ref, ...preimage } = result;
  const digest = economicHash(preimage);
  if (!same(ref, { owner: "S7", version: contract.version, id: "field-test-reconciliation:" + digest, contentDigest: digest }) ||
      Date.parse(result.asOf) > Date.parse(latest.knowledgeAt) ||
      !(Date.parse(result.reconciledAt) >= Date.parse(result.asOf) && Date.parse(result.reconciledAt) <= Date.parse(latest.knowledgeAt)) ||
      !same(result.programmeOpportunityLedger.independentlyAttributable, result.fieldAttributionLedger.attributableNetProfitAfterCosts) ||
      latest.payload.fieldGateStatus !== result.fieldGate.status ||
      (result.fieldGate.status === "CLOSED" && (result.evidenceClass !== "EMPIRICALLY_VERIFIED" || result.fieldGate.blockingReasons.length))) return null;
  if (contract.priceLeakagePilot) {
    const { frozenFieldRoster } = await import("../../private-equity/src/enterprise-field-programme");
    const enrolled = await frozenFieldRoster(native, registration, contract, original.event.rightsRef);
    const audit = result.fieldAttributionLedger.interventions;
    if (!enrolled || audit.length !== enrolled.size || new Set(audit.map(a => a.interventionId)).size !== enrolled.size ||
        audit.some(a => enrolled.get(a.interventionId) !== a.unitId)) return null;
    const projection = await readEnterpriseFieldTestValue(native, latest.ref.id);
    if (projection.status !== "AS_RECONCILED" || !same(projection.assessmentRef, latest.ref) ||
        !result.priceLeakage?.financeRecognized || !result.priceLeakage.completeEligibleCohort) return null;
  }
  const ledger = result.fieldAttributionLedger;
  const interval = MoneyRange.safeParse(ledger.attributableNetProfitAfterCosts);
  if (!ledger.interventions.some(a => a.intendedActionRegisteredBeforeChange && a.actionChanged && a.authorizationValid &&
      a.executionVerified && a.causalIdentification === "DESIGN_BASED_CONDITIONAL") ||
      !interval.success || fixed(interval.data.lower) > fixed(interval.data.upper) ||
      ![ledger.incrementalCosts, ledger.recognizedGrossBenefit, result.programmeOpportunityLedger.pending].every(value =>
        MoneyRange.safeParse(value).success && fixed(value.lower) <= fixed(value.upper)) ||
      ledger.claimCurrent !== true || ledger.completeCosts !== true || ledger.activeRestatementNoticeIds.length ||
      ledger.overlappingExposureUnitIds.length || ledger.causalIdentification !== "DESIGN_BASED_CONDITIONAL" ||
      result.fieldGate.independentFieldEvidenceEstablished !== true || result.predicates.eligibleOptionChanged !== true ||
      result.predicates.changedOptionExecuted !== true || result.predicates.effectReachedReportingPeriodAndEntity !== true ||
      result.predicates.observedIncrementDependsOnPolicy !== true || result.predicates.claimRemainsCurrent !== true) return null;
  const supplementary: NonNullable<FinanceAssessment["supplementary"]> = {};
  if (profile?.workInputId === m.workInputId && same(profile.root, m.root) && same(profile.basis, basis)) {
    const { programme, operatingStatement, distributionStatement, obligationStatement } = profile;
    if (programme && contract.priceLeakagePilot && basis.currency === "USD" && same(programme.assessment, source.assessment) &&
        history.records.some(r => r.kind === "BENCHMARK_REGISTRATION" && r.estimandId === registration.id &&
          r.tenantId === m.tenantId && r.principalId === ctx.userId && same(r.ref, programme.registration))) {
      const { fieldProgrammeRead, readFieldProgramme } = await import("../../private-equity/src/enterprise-field-programme");
      const query = fieldProgrammeRead.parse({ registrationId: programme.registration.id,
        assessmentId: source.assessment.id, sources: programme.sources });
      const gate = await readFieldProgramme(native, query);
      const values = programmeMeasures(gate, programme, registration, m.period);
      if (values) Object.assign(supplementary, values);
    }
    const rights = original.event.rightsRef;
    if (operatingStatement && typeof rights === "string") {
      const verifiedOperatingProfit = await readMissionStatement(ctx, m, source, "operating_profit_before_financing_and_tax",
        operatingStatement, contract, rights, latest.knowledgeAt);
      if (verifiedOperatingProfit) Object.assign(supplementary, { verifiedOperatingProfit, operatingStatement });
    }
    if (obligationStatement && typeof rights === "string" && await readMissionStatement(ctx, m, source,
        "unresolved_obligations", obligationStatement, contract, rights, latest.knowledgeAt)) {
      supplementary.obligationStatement = obligationStatement;
    }
    if (distributionStatement && typeof rights === "string") {
      const ownerDistributions = await readMissionStatement(ctx, m, source, "owner_distributions_net_of_reversals",
        distributionStatement, contract, rights, latest.knowledgeAt);
      if (ownerDistributions) Object.assign(supplementary, { ownerDistributions, distributionStatement });
    }
  }
  // Owner statements can outlive the initial snapshot. A reversal committed
  // while resolving them must withdraw the whole stale decision.
  const final = await listStoredEconomicHistory(native, registration.id, undefined, cut);
  if (!final.complete || final.hasFieldTestEntriesCommittedAfterCut !== false ||
      !same(final.records.map(r => r.ref), history.records.map(r => r.ref))) return null;
  return { source, registration, reconciliation: result, supplementary };
}
