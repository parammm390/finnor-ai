import { isDeepStrictEqual as same } from "node:util";
import type { TenantContext } from "../../shared-types/src/index";
import type { EconomicRef } from "../../shared-types/src/economic-attribution";
import type { FieldTestMandate } from "../../shared-types/src/field-test-attribution";
import { MoneyRange, type AcceptedMandate, type MissionRecords } from "../../shared-types/src/mandate-v1";
import { MissionSource, type FinanceSource } from "../../shared-types/src/mission-ports";
import type { readFieldProgramme } from "../../private-equity/src/enterprise-field-programme";
import { economicHash } from "../../epistemic-runtime/src/economic-attribution";
import { reconcileDeliveries } from "./delivery-settlement";
import { decimal, fixed } from "./mandate-intake";

type Gate = Awaited<ReturnType<typeof readFieldProgramme>>;
type Programme = NonNullable<MissionRecords["programme"]>;
type Period = NonNullable<AcceptedMandate["period"]>;

// Only the native registered USD programme currently emits this bank/book
// crosswalk. Control rows, working capital and financing never enter the sum.
export function programmeMeasures(gate: Gate, programme: Programme, registration: EconomicRef, period: Period) {
  const measured = gate.fieldMeasurement, trace = gate.realizedEconomics.measurement;
  if (!measured || !trace || gate.sourceClass !== "FIELD_ENDORSEMENTS" || gate.currency !== "USD" ||
      !same(gate.mandateRef, registration) || !same(gate.registrationRef, programme.registration) ||
      !same(measured.assessmentRef, programme.assessment) || !same(measured.bankRef, programme.sources.bank) ||
      !measured.cashBaselineRef || !measured.cashAttributionRef ||
      !same(measured.financeRef, programme.sources.finance) || !same(measured.cashBaselineRef, programme.sources.cashBaseline) ||
      !same(measured.cashAttributionRef, programme.sources.cashAttribution)) return null;
  const inside = (at: string) => Date.parse(period.startAt) <= Date.parse(at) && Date.parse(at) < Date.parse(period.endAt);
  const units = new Set<string>(), lines = new Set<string>(), objects = new Set<string>(), payments = new Set<string>();
  const fresh = (seen: Set<string>, id: string) => !seen.has(id) && Boolean(seen.add(id));
  const cash = measured.lifecycleCash;
  const start = Date.parse(period.startAt), end = Date.parse(period.endAt);
  const covered = cash.from && cash.untilExclusive && Date.parse(cash.from) <= start &&
    Date.parse(cash.untilExclusive) >= end && cash.dated?.length === cash.eventCount;
  if (!covered) return null;
  const through = Date.parse(cash.untilExclusive!);
  const bank = new Map<string, NonNullable<typeof cash.dated>[number]>();
  let balance = 0n, previous = Date.parse(cash.from!);
  for (const event of cash.dated!) {
    const at = Date.parse(event.at);
    balance += BigInt(event.incrementalMinor);
    if (bank.has(event.eventId) || !(previous <= at && at < through) ||
        balance !== BigInt(event.cumulativeIncrementalMinor)) return null;
    previous = at;
    bank.set(event.eventId, event);
  }
  if (balance !== BigInt(cash.incrementalMinor)) return null;
  function settled(id: string, when: string, amount: bigint) {
    const event = bank.get(id);
    return event?.kind === "OPERATING" && event.at === when && BigInt(event.actualMinor) === amount &&
      fresh(payments, id);
  }
  let posted = 0n, collected = 0n, laterRefunds = 0n;
  for (const row of trace.history) {
    if (row.arm !== "CANDIDATE") continue;
    if (!fresh(units, row.unitId)) return null;
    const book = row.delivery?.posting;
    if (!book) {
      if (row.collectedAt || row.refundedAt || BigInt(row.recognizedMinor) !== 0n) return null;
      continue;
    }
    if (!row.workId || !inside(book.earnedAt) ||
        !fresh(lines, book.lineId) || !fresh(objects, book.canonicalId)) return null;
    const amount = BigInt(book.amountMinor), reversal = book.reversal;
    if (amount <= 0n || BigInt(row.recognizedMinor) !== (reversal ? 0n : amount)) return null;
    if (!reversal) posted += amount;
    else if (!(Date.parse(book.earnedAt) <= Date.parse(reversal.correctedAt) && Date.parse(reversal.correctedAt) < through)
        || !fresh(lines, reversal.lineId) || !fresh(objects, reversal.canonicalId)) return null;
    if (book.collectionId) {
      if (!row.collectedAt || !(Date.parse(book.earnedAt) <= Date.parse(row.collectedAt) && Date.parse(row.collectedAt) < through)
          || !settled(book.collectionId, row.collectedAt, amount)) return null;
      if (inside(row.collectedAt)) collected += amount;
      if (reversal) {
        if (!reversal.refundId || !row.refundedAt || !settled(reversal.refundId, row.refundedAt, -amount) ||
            !(Date.parse(row.collectedAt) <= Date.parse(reversal.correctedAt) &&
              Date.parse(reversal.correctedAt) <= Date.parse(row.refundedAt) && Date.parse(row.refundedAt) < through)) return null;
        if (inside(row.refundedAt)) collected -= amount;
        else if (inside(row.collectedAt)) laterRefunds += amount;
      } else if (row.refundedAt) return null;
    } else if (row.collectedAt || row.refundedAt || reversal?.refundId || !reversal) return null;
  }
  // No complete candidate population is unknown. A complete, matched
  // population with every posting reversed before collection is measured zero.
  if (!lines.size) return null;
  const dollars = (minor: bigint) => {
    const value = decimal(minor * 10n ** 10n);
    return MoneyRange.parse({ lower: value, upper: value });
  };
  // Accrual reversals restate the original book. Cash changes only on the
  // actual bank date. Keep later refunds and the full downside window visible.
  const incremental = cash.dated!.reduce((sum, event) =>
    inside(event.at) ? sum + BigInt(event.incrementalMinor) : sum, 0n);
  const exceptions = cash.reasons.filter(reason => reason !== "INCREMENTAL_LIFECYCLE_CASH_NOT_POSITIVE");
  const netLower = [BigInt(trace.candidateLowerMinor), BigInt(measured.attributableProfitLowerMinor)]
    .reduce((a, b) => a < b ? a : b);
  return { programme, postings: dollars(posted), collectedCash: dollars(collected),
    incrementalCash: dollars(incremental), minimumUnrestrictedCash: dollars(BigInt(cash.minUnrestrictedMinor)).lower,
    programmeProfitLower: dollars(netLower).lower, lifecycleCashLower: dollars(BigInt(trace.candidateCashLowerMinor)).lower,
    ...(laterRefunds > 0n && { laterRefunds: dollars(laterRefunds).lower }),
    ...(exceptions.length && { financialExceptions: exceptions }) };
}

type Metric = "operating_profit_before_financing_and_tax" | "owner_distributions_net_of_reversals"
  | "unresolved_obligations";
type Pair = NonNullable<MissionRecords["obligationStatement"]>;

// Single immutable slot per role, current assessment and metric. A correction
// needs a fresh assessment. Prior statement refs cannot follow a restatement.
export function statementSlot(source: FinanceSource, metric: Metric, owner: string) {
  return "mission-measure:" + economicHash([source, metric, owner]);
}

export async function readMissionStatement(ctx: TenantContext, mandate: AcceptedMandate, source: FinanceSource,
  metric: Metric, refs: Pair, contract: FieldTestMandate, rightsRef: string, assessedAt: string) {
  const witness = metric === "owner_distributions_net_of_reversals" ? "TREASURY_SOURCE" : "INDEPENDENT_VALUER";
  const basis = mandate.basis;
  if (!MissionSource.safeParse(source).success || source.tenantId !== mandate.tenantId ||
      source.workId !== mandate.workId || source.workInputId !== mandate.workInputId || source.loopId !== mandate.loopId ||
      !same(source.registration, basis?.ledger) || same(source.registration, source.assessment) ||
      !basis?.baseline || !basis.reportingEntityRef || !basis.eligiblePopulationRef || !mandate.period ||
      !contract.priceLeakagePilot || !rightsRef || source.tenantId !== ctx.tenantId || source.principalId !== ctx.userId ||
      refs.finance.owner !== "FINANCIAL_SOURCE" || refs.witness.owner !== witness) return null;
  const issuers = new Map(contract.priceLeakagePilot.sourceIssuers.map(item => [item.owner, item.principalId]));
  const detailed = metric === "unresolved_obligations" && basis.commitments?.some(c => c.supply);
  if (detailed ? refs.treasury?.owner !== "TREASURY_SOURCE" : !!refs.treasury) return null;
  const pair = [refs.finance, refs.witness, ...(refs.treasury ? [refs.treasury] : [])];
  const observations = new Map<string, unknown>();
  if (new Set([ctx.userId, ...pair.map(r => issuers.get(r.owner))]).size !== 1 + pair.length ||
      pair.some(r => !issuers.has(r.owner) || r.id !== statementSlot(source, metric, r.owner))) return null;
  const { economicSourceContent, resolveEconomicSourceCut } = await import("../../private-equity/src/enterprise-economic-attribution");
  const cut = await resolveEconomicSourceCut({ auth: ctx }, pair, undefined, { issuers, rightsRef });
  let amount: ReturnType<typeof MoneyRange.parse> | null = null;
  for (const ref of pair) {
    const proof = cut.evidence.find(e => same(e.ref, ref));
    const read = cut.readbacks.get(ref.id);
    if (!proof || !read || proof.tenantId !== ctx.tenantId || proof.status !== "RESOLVED_AUTHENTICATED" ||
        !proof.signatureVerified || !proof.protectedReceiptRef || !proof.independent || proof.sourceOrigin !== "FIELD" ||
        proof.protectionDomain !== "REVIEWED_PROTECTED_DOMAIN" || read.receipt.principalId !== issuers.get(ref.owner) ||
        !(Date.parse(assessedAt) <= Date.parse(proof.knowledgeAt) && Date.parse(proof.knowledgeAt) <= Date.now())) return null;
    const claim: unknown = economicSourceContent(read)?.claim;
    if (detailed) {
      if (!claim || typeof claim !== "object" || !("deliveries" in claim)) return null;
      observations.set(ref.owner, claim.deliveries);
    }
    const parsed = MoneyRange.safeParse(claim && typeof claim === "object" && "amount" in claim ? claim.amount : null);
    if (!parsed.success || fixed(parsed.data.lower) > fixed(parsed.data.upper) || (amount && !same(amount, parsed.data))) return null;
    amount = parsed.data;
    const obligations = metric === "unresolved_obligations";
    if (obligations && (!basis.commitments || fixed(amount.lower) !== 0n || fixed(amount.upper) !== 0n)) return null;
    if (!same(claim, { schema: "finnor.mission-measure.v1", source, metric, amount, complete: true,
        ...(detailed && { deliveries: observations.get(ref.owner) }),
        ...(obligations && { commitments: basis.commitments, instruction: mandate.wording, allConditionsPerformedOnTime: true }),
        companyId: basis.companyId, reportingEntityId: basis.reportingEntityId, reportingEntityRef: basis.reportingEntityRef,
        accountingBasis: basis.accountingBasis, perimeter: basis.perimeter, eligiblePopulationRef: basis.eligiblePopulationRef,
        comparatorProtocolRef: basis.baseline.comparatorProtocolRef, period: mandate.period, currency: basis.currency,
        beneficiaryId: metric === "owner_distributions_net_of_reversals" ? mandate.acceptedBy : null })) return null;
  }
  if (detailed && !reconcileDeliveries(basis, observations, assessedAt).released) return null;
  return amount;
}
