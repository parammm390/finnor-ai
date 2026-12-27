import { isDeepStrictEqual as same } from "node:util";
import type { TenantContext } from "../../shared-types/src/index";
import type { EconomicRef } from "../../shared-types/src/economic-attribution";
import type { FieldTestMandate } from "../../shared-types/src/field-test-attribution";
import { MoneyRange, type AcceptedMandate, type MissionRecords } from "../../shared-types/src/mandate-v1";
import { MissionSource, type FinanceSource } from "../../shared-types/src/mission-ports";
import type { readFieldProgramme } from "../../private-equity/src/enterprise-field-programme";
import { economicHash } from "../../epistemic-runtime/src/economic-attribution";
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
      !same(measured.financeRef, programme.sources.finance) || !same(measured.cashBaselineRef, programme.sources.cashBaseline) ||
      !same(measured.cashAttributionRef, programme.sources.cashAttribution)) return null;
  const inside = (at: string) => Date.parse(period.startAt) <= Date.parse(at) && Date.parse(at) < Date.parse(period.endAt);
  const units = new Set<string>(), lines = new Set<string>(), objects = new Set<string>(), payments = new Set<string>();
  const fresh = (seen: Set<string>, id: string) => !seen.has(id) && Boolean(seen.add(id));
  let posted = 0n, collected = 0n;
  for (const row of trace.history) {
    if (row.arm !== "CANDIDATE") continue;
    const book = row.delivery?.posting;
    if (!book) continue;
    if (!row.workId || !fresh(units, row.unitId) || !inside(book.earnedAt) ||
        !fresh(lines, book.lineId) || !fresh(objects, book.canonicalId)) return null;
    const amount = BigInt(book.amountMinor), reversal = book.reversal;
    if (amount <= 0n || BigInt(row.recognizedMinor) !== (reversal ? 0n : amount)) return null;
    if (!reversal) posted += amount;
    else if (!inside(reversal.correctedAt) || !fresh(lines, reversal.lineId) || !fresh(objects, reversal.canonicalId)) return null;
    if (book.collectionId) {
      if (!row.collectedAt || !inside(row.collectedAt) || !fresh(payments, book.collectionId)) return null;
      collected += amount;
      if (reversal) {
        if (!reversal.refundId || !row.refundedAt || !inside(row.refundedAt) || !fresh(payments, reversal.refundId)) return null;
        collected -= amount;
      }
    } else if (row.collectedAt || row.refundedAt || reversal?.refundId) return null;
  }
  if (!lines.size) return null;
  const dollars = (minor: bigint) => {
    const value = decimal(minor * 10n ** 10n);
    return MoneyRange.parse({ lower: value, upper: value });
  };
  return { programme, postings: dollars(posted), collectedCash: payments.size ? dollars(collected) : null };
}

type Metric = "operating_profit_before_financing_and_tax" | "owner_distributions_net_of_reversals";
type Pair = NonNullable<MissionRecords["operatingStatement"]>;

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
  const pair = [refs.finance, refs.witness];
  if (new Set([ctx.userId, ...pair.map(r => issuers.get(r.owner))]).size !== 3 ||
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
    const parsed = MoneyRange.safeParse(claim && typeof claim === "object" && "amount" in claim ? claim.amount : null);
    if (!parsed.success || fixed(parsed.data.lower) > fixed(parsed.data.upper) || (amount && !same(amount, parsed.data))) return null;
    amount = parsed.data;
    if (!same(claim, { schema: "finnor.mission-measure.v1", source, metric, amount, complete: true,
        companyId: basis.companyId, reportingEntityId: basis.reportingEntityId, reportingEntityRef: basis.reportingEntityRef,
        accountingBasis: basis.accountingBasis, perimeter: basis.perimeter, eligiblePopulationRef: basis.eligiblePopulationRef,
        comparatorProtocolRef: basis.baseline.comparatorProtocolRef, period: mandate.period, currency: basis.currency,
        beneficiaryId: metric === "owner_distributions_net_of_reversals" ? mandate.acceptedBy : null })) return null;
  }
  return amount;
}
