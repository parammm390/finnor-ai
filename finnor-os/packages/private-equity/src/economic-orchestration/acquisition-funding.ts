import { z } from "zod";

const dayMs = 86_400_000;
const day = (value: string) => Date.parse(`${value}T00:00:00.000Z`) / dayMs;
const date = (value: number) => new Date(value * dayMs).toISOString().split("T")[0]!;
const DateOnly = z.iso.date();
const Id = z.string().min(1).max(160);
const Uint = z.string().regex(/^(0|[1-9][0-9]{0,29})$/);
const Positive = z.string().regex(/^[1-9][0-9]{0,29}$/);
const Source = z.object({ id: Id, digest: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const Basis = z.object({
  dealId: Id, legalEntityId: Id, shareClass: Id, currency: z.string().regex(/^[A-Z]{3}$/), eligibleShares: Positive,
}).strict();
const Terms = z.object({
  baseMinorPerShare: Uint, dailyIncrementNumerator: Uint, dailyIncrementDenominator: Positive,
  filingReferenceDate: DateOnly, feeStartDate: DateOnly, feeEndDate: DateOnly, outsideDate: DateOnly,
}).strict();
const Inputs = z.object({
  agreement: z.object({ source: Source, basis: Basis, terms: Terms }).strict(),
  amendment: z.object({
    source: Source, corrects: Source,
    replaces: Terms.partial().refine(fields => Object.keys(fields).length > 0),
  }).strict(),
  filing: z.object({ source: Source, dealId: Id, initialFilingDate: DateOnly }).strict().nullable(),
  funding: z.object({ source: Source, basis: Basis, maxAggregateMinor: Uint }).strict(),
  readiness: z.object({ source: Source, dealId: Id, earliestPermittedDate: DateOnly }).strict().nullable(),
  incumbentCloseDate: DateOnly,
  checkedOn: DateOnly,
}).strict();
type Terms = z.infer<typeof Terms>;
type Source = z.infer<typeof Source>;
type EvidenceGap =
  | { kind: "normalized_acquisition_evidence_required" | "operative_predecessor_required" | "comparable_funding_authority_required" }
  | { kind: "initial_filing_date_required" | "independent_readiness_required"; source: Source }
  | { kind: "revised_funding_or_earlier_readiness_required" | "independent_closing_and_disbursement_required" };

const sameSource = (a: Source, b: Source) => a.id === b.id && a.digest === b.digest;
function cost(terms: Terms, filing: string, shares: string, limit: string) {
  if (terms.filingReferenceDate > terms.feeStartDate || terms.feeStartDate > terms.feeEndDate
      || terms.feeStartDate > terms.outsideDate) return null;
  const shift = Math.max(0, day(filing) - day(terms.filingReferenceDate));
  const start = day(terms.feeStartDate) + shift;
  const end = day(terms.feeEndDate) + shift;
  if (end > day("9999-12-31")) return null;
  const outside = day(terms.outsideDate);
  const denominator = BigInt(terms.dailyIncrementDenominator);
  const base = BigInt(terms.baseMinorPerShare) * BigInt(shares) * denominator;
  const increment = BigInt(terms.dailyIncrementNumerator) * BigInt(shares);
  const ceiling = BigInt(limit) * denominator;
  let latest = base > ceiling ? null : outside;
  if (latest !== null && increment > 0n) {
    const affordable = (ceiling - base) / increment;
    if (affordable < BigInt(end - start + 1)) latest = Math.min(latest, start + Number(affordable > 1n ? affordable - 1n : 0n));
  }
  return {
    start, end, latest,
    at(closeDay: number) {
      const countedDays = closeDay > start ? Math.min(closeDay, end) - start + 1 : 0;
      const numerator = base + BigInt(countedDays) * increment;
      return {
        date: date(closeDay), countedDays,
        aggregateMinor: { numerator: numerator.toString(), denominator: denominator.toString() },
        fundingWithinLimit: closeDay <= outside && numerator <= ceiling,
      };
    },
  };
}

/** Pure comparison of owner-admitted normalized evidence; a successful calculation is not authority or closing evidence. */
export function compareAcquisitionFunding(raw: unknown) {
  const method = "acquisition_partial_amendment_funding_v1";
  const hold = (evidenceGap: EvidenceGap) => ({
    method, recommendation: "hold" as const, calculation: null, latestSafeDate: null, affectedConditions: [], evidenceGap,
  });
  const parsed = Inputs.safeParse(raw);
  if (!parsed.success) return hold({ kind: "normalized_acquisition_evidence_required" });
  const { agreement, amendment, funding, filing, readiness, incumbentCloseDate, checkedOn } = parsed.data;
  if (!sameSource(agreement.source, amendment.corrects) || agreement.source.id === amendment.source.id) {
    return hold({ kind: "operative_predecessor_required" });
  }
  if (Object.keys(agreement.basis).some(key => agreement.basis[key as keyof typeof agreement.basis] !== funding.basis[key as keyof typeof funding.basis])) {
    return hold({ kind: "comparable_funding_authority_required" });
  }
  const after = { ...agreement.terms, ...amendment.replaces };
  const terms = Object.keys(agreement.terms) as Array<keyof Terms>;
  const termSources = Object.fromEntries(terms.map(term => [term, Object.hasOwn(amendment.replaces, term) ? amendment.source : agreement.source]));
  if (!filing || filing.dealId !== agreement.basis.dealId || filing.initialFilingDate > checkedOn) {
    return hold({ kind: "initial_filing_date_required", source: termSources.filingReferenceDate! });
  }
  if (!readiness || readiness.dealId !== agreement.basis.dealId) {
    return hold({ kind: "independent_readiness_required", source: amendment.source });
  }
  const previous = cost(agreement.terms, filing.initialFilingDate, agreement.basis.eligibleShares, funding.maxAggregateMinor);
  const current = cost(after, filing.initialFilingDate, agreement.basis.eligibleShares, funding.maxAggregateMinor);
  if (!previous || !current) return hold({ kind: "normalized_acquisition_evidence_required" });
  const incumbentDay = day(incumbentCloseDate);
  const incumbent = previous.at(incumbentDay);
  const revised = current.at(incumbentDay);
  const earliest = Math.max(day(checkedOn), day(readiness.earliestPermittedDate));
  const latest = current.latest;
  const keep = incumbentDay >= earliest && revised.fundingWithinLimit;
  const accelerate = !keep && latest !== null && latest >= earliest && latest < incumbentDay;
  const evidenceGap: EvidenceGap = keep || accelerate ? { kind: "independent_closing_and_disbursement_required" }
    : { kind: "revised_funding_or_earlier_readiness_required" };
  return {
    method,
    recommendation: keep ? "keep_incumbent_schedule" as const : accelerate ? "accelerate_subject_to_conditions" as const : "hold" as const,
    latestSafeDate: latest === null ? null : date(latest),
    affectedConditions: [
      ...terms.filter(term => agreement.terms[term] !== after[term]),
      ...(incumbent.fundingWithinLimit !== revised.fundingWithinLimit ? ["funding_limit"] : []),
    ],
    evidenceGap,
    calculation: {
      basis: agreement.basis, maxAggregateMinor: funding.maxAggregateMinor, incumbent, revised,
      proposed: accelerate ? current.at(latest!) : keep ? revised : null,
      shiftedFeeStartDate: date(current.start), shiftedFeeEndDate: date(current.end),
      termSources, fundingSource: funding.source, filingSource: filing.source, readinessSource: readiness.source,
    },
  };
}
