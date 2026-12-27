import type { readBilateral } from "@finnor/private-equity/src/bilateral-opportunities/api";
import { sha256 } from "@finnor/planning";
import { z } from "zod";
import type { FinancialSemantics } from "@finnor/shared-types";

type Read = Awaited<ReturnType<typeof readBilateral>>;
type Projection = Pick<Read, "programmeId" | "workId" | "workRevision" | "originalDeadline" | "status">
  & { artifacts: (Pick<Read["artifacts"][number], "artifactId" | "workRef" | "workRevision" | "originationClass"
        | "contentDigest" | "validityAndExpiry" | "knowledgeTime">
      & { terms: { companyId: string } })[];
    frozenCut: Pick<NonNullable<Read["frozenCut"]>, "eligibleCompanyIds"> | null;
    candidates: Pick<Read["candidates"][number], "company_id" | "disposition" | "artifact_id">[] };
type Effort = {
  sourcingMs: number; diligenceMs: number; reviewMs: number; recoveryMs: number;
  remoteCalls: number; toolUnits: number; modelTokens: number;
};
type Offer = {
  companyId: string; economicUnit: string; eligible: boolean;
  disposition: "offered" | "denied" | "expired" | "refused" | "displaced" | "unfinished";
  effort: Effort;
};

/** The outer roster (including missing reads) and canonical alias map must
 * come from the independent evaluator for ONE authorized mandate and window.
 * Neither a V1 artifact nor a model can supply the acceptance denominator. */
export function reconcileOrigination(
  roster: readonly Offer[], read: Projection | null,
  acceptedByOwner: (unit: string, artifactId: string, workId: string, workRevision: string, digest: string) =>
    { receipt: string; acceptedAt: string } | null,
) {
  if (!roster.length || roster.length > 4096) throw new RangeError("Unsupported roster");
  const effort: Effort = { sourcingMs: 0, diligenceMs: 0, reviewMs: 0, recoveryMs: 0,
    remoteCalls: 0, toolUnits: 0, modelTokens: 0 };
  const units = new Map<string, Offer[]>();
  const identity = new Map<string, string>();
  for (const offer of roster) {
    if (!offer.economicUnit || !offer.companyId || (identity.has(offer.companyId)
        && identity.get(offer.companyId) !== offer.economicUnit)) throw new Error("Unresolved economic identity");
    identity.set(offer.companyId, offer.economicUnit);
    for (const field of Object.keys(effort) as (keyof Effort)[]) {
      const n = offer.effort[field];
      if (!Number.isSafeInteger(n) || n < 0 || !Number.isSafeInteger(effort[field] + n)) throw new Error("Missing or invalid charge");
      effort[field] += n;
    }
    const list = units.get(offer.economicUnit) ?? [];
    list.push(offer);
    units.set(offer.economicUnit, list);
  }
  const cut = new Set(read?.frozenCut?.eligibleCompanyIds);
  const artifacts = new Map(read?.artifacts.map(a => [a.artifactId, a]));
  const candidates = new Map(read?.candidates.map(c => [c.company_id, c]));
  if (cut.size !== (read?.frozenCut?.eligibleCompanyIds.length ?? 0)
      || artifacts.size !== (read?.artifacts.length ?? 0) || [...cut].some(id => !identity.has(id)) || [...candidates.keys()].some(id => !cut.has(id))
      || candidates.size !== (read?.candidates.length ?? 0)) throw new Error("Unreconciled roster");
  const seen = new Set<string>();
  const decisions = [...units].map(([unit, offers]) => {
    let receipt: string | null = null;
    const eligible = offers.some(o => o.eligible);
    const attempts = offers.map(o => {
      const row = candidates.get(o.companyId);
      const artifact = row?.artifact_id && artifacts.get(row.artifact_id);
      if (o.eligible && o.disposition === "offered" && !receipt && read && read.status === "COMPLETE"
          && artifact && artifact.terms.companyId === o.companyId && artifact.workRef === read.workId
          && artifact.workRevision === read.workRevision && artifact.originationClass === "CREATED_BILATERAL"
          && row?.disposition === "QUALIFIED" && row.artifact_id) {
        const value = acceptedByOwner(unit, row.artifact_id, read.workId, read.workRevision, artifact.contentDigest);
        if (value?.receipt.trim() && !seen.has(value.receipt)) {
          const at = Date.parse(value.acceptedAt);
          if (Date.parse(artifact.knowledgeTime) <= at && Date.parse(artifact.validityAndExpiry.validFrom) <= at
              && at < Math.min(Date.parse(read.originalDeadline), Date.parse(artifact.validityAndExpiry.expiresAt))) {
            seen.add(value.receipt);
            receipt = value.receipt;
          }
        }
      }
      return { disposition: o.disposition, ownerState: row?.disposition ?? "unobserved" };
    });
    return { unit, eligible, attempts, receipt, missed: eligible && !receipt };
  });
  const count = (state: Offer["disposition"]) => roster.filter(o => o.disposition === state).length;
  return { offered: roster.length, duplicates: roster.length - units.size, decisions, effort,
    eligibleUnits: decisions.filter(d => d.eligible).length, sourcingAndDiligenceHours: (effort.sourcingMs + effort.diligenceMs) / 3_600_000,
    refused: count("refused"), denied: count("denied"), expired: count("expired"), unfinished: count("unfinished"),
    displaced: count("displaced"),
    accepted: decisions.filter(d => d.receipt).length, missed: decisions.filter(d => d.missed).length,
    reviewHours: effort.reviewMs / 3_600_000,
    totalPersonHours: (effort.sourcingMs + effort.diligenceMs + effort.reviewMs + effort.recoveryMs) / 3_600_000 };
}

// One currency, exact whole monetary units, unrounded ratios in basis points.
// These are private review assumptions, never a credit agreement interpretation.
const amount = z.string().regex(/^(0|[1-9]\d{0,29})$/);
const limits = z.object({ leverageBps: z.int().positive(), coverageBps: z.int().positive() }).strict();
export const financing = z.object({
  grossDebt: amount, nettedCash: amount, baseEbitda: amount, supportedAdditions: amount, eligibleCharges: amount,
  addBackCapBps: z.int().min(0).max(9999), lender: limits, committee: limits,
  fundCash: amount, protectedCash: amount, priorOutflow: amount, otherwiseDue: amount,
  cashRepayment: amount, freshEquity: amount, concession: amount, debtFundedFees: amount,
  priceStep: amount.refine(v => v !== "0"),
}).strict();
type Financing = z.infer<typeof financing>;
const scale = 10_000n;
const ceil = (a: bigint, b: bigint) => (a + b - 1n) / b;
const aboveZero = (n: bigint) => n > 0n ? n : 0n;

export function screenFinancing(input: Financing) {
  const t = financing.parse(input);
  const gross = BigInt(t.grossDebt), cash = BigInt(t.nettedCash), repaid = BigInt(t.cashRepayment);
  const equity = BigInt(t.freshEquity), concession = BigInt(t.concession), fees = BigInt(t.debtFundedFees);
  const available = BigInt(t.fundCash) - BigInt(t.protectedCash) - BigInt(t.priorOutflow) - BigInt(t.otherwiseDue);
  const debt = gross + fees - repaid - equity - concession;
  const net = debt - (cash - repaid);
  const base = BigInt(t.baseEbitda), supported = BigInt(t.supportedAdditions), charges = BigInt(t.eligibleCharges);
  const cap = BigInt(t.addBackCapBps), denominator = scale - cap;
  const additions = supported * denominator < base * cap ? supported * denominator : base * cap;
  const earnings = base * denominator + additions;
  if (repaid > cash || debt < 0n || !earnings || !charges) return null;
  // Floor the net margin, not its two operands. A fractional surplus
  // affords no whole unit, while a fractional deficit needs one more.
  function earningsRoom(requiredNumerator: bigint, requiredDenominator: bigint) {
    const margin = earnings * requiredDenominator - requiredNumerator * denominator;
    const units = denominator * requiredDenominator;
    return margin < 0n ? -ceil(-margin, units) : margin / units;
  }
  function screen(rule: Financing["lender"]) {
    const leverage = BigInt(rule.leverageBps), coverage = BigInt(rule.coverageBps);
    const maximumDebt = earnings * leverage / (scale * denominator);
    const maximumCharges = earnings * scale / (coverage * denominator);
    const reduction = aboveZero(gross - cash + fees - maximumDebt);
    const priceGap = aboveZero(reduction - aboveZero(available));
    const leverageRoom = earningsRoom(aboveZero(net) * scale, leverage);
    const coverageRoom = earningsRoom(charges * coverage, scale);
    const bindingRoom = leverageRoom < coverageRoom ? leverageRoom : coverageRoom;
    const step = BigInt(t.priceStep);
    return {
      leveragePass: net <= maximumDebt, coveragePass: charges <= maximumCharges,
      debtRoom: String(maximumDebt - net), maximumDebtFundedFees: maximumDebt < net - fees ? null : String(maximumDebt - net + fees),
      coverageRoom: String(coverageRoom),
      maximumCharges: String(maximumCharges), minimumReduction: String(reduction),
      concessionAtFullCapacity: String(priceGap), roundedConcession: String(ceil(priceGap, step) * step),
      earningsShortfall: String(aboveZero(-bindingRoom)),
    };
  }
  const lender = screen(t.lender), committee = screen(t.committee);
  const funded = equity <= available;
  return {
    postDebt: String(debt), postCash: String(cash - repaid), netDebt: String(net),
    ebitda: { numerator: String(earnings), denominator: String(denominator) },
    fundCapacity: String(available), remaining: String(available - equity), funded, lender, committee,
    screensClear: funded && lender.leveragePass && lender.coveragePass && committee.leveragePass && committee.coveragePass,
    authorityGranted: false as const,
  };
}

const ref = z.string().trim().min(1).max(256);
const tick = z.int().positive();
const minutes = z.int().min(0).max(1440);
export const mandate = z.object({
  tenantId: ref, principalId: ref, workId: ref, workInputId: ref, decisionId: ref, rightsRevision: z.int().positive(),
  evidenceWorkId: ref, entityId: ref, currency: z.string().regex(/^[A-Z]{3}$/),
  constraintsRef: ref, expires: tick, originalDeadline: tick, optionDeadline: tick,
  packMinutes: minutes, voteMinutes: minutes, handoffMinutes: minutes,
  sellerMinutes: minutes, lenderMinutes: minutes, sharedPartner: z.boolean(),
  terms: financing.omit({ grossDebt: true, nettedCash: true, baseEbitda: true, supportedAdditions: true, eligibleCharges: true }),
  displaced: z.object({ unit: ref, net: amount }).strict(),
  // Unknown returns or unresolved downside are not a positive investment case.
  economics: z.object({ netAfterCosts: amount, downsideWithinMandate: z.boolean(), ref }).strict().nullable(),
}).strict();
type Mandate = z.infer<typeof mandate>;
const fields = ["grossDebt", "nettedCash", "baseEbitda", "supportedAdditions", "eligibleCharges"] as const;
type Field = typeof fields[number];
type BasisGap = { metric: Field; reason: string };

// The screen prices a balance sheet at a single cut against a trailing year
// of flows. Source values are already scaled and signed by the evidence owner.
export function financingBasisGap(bases: Record<Field, FinancialSemantics>, now: number): BasisGap | null {
  const debt = bases.grossDebt;
  const cut = Date.parse(debt.periodEnd);
  if (!(cut <= now)) return { metric: "grossDebt", reason: "A historical balance-sheet date is required." };
  for (const metric of fields) {
    const b = bases[metric];
    if (b.entityId !== debt.entityId || b.entityType !== debt.entityType || b.calendar !== debt.calendar
        || b.consolidation !== debt.consolidation || b.unit !== "currency" || b.currencyCode !== debt.currencyCode) {
      return { metric, reason: "Match the borrower, reporting perimeter, calendar and currency of gross debt." };
    }
    if (Date.parse(b.periodEnd) !== cut) {
      return { metric, reason: "Use the same reporting end date as gross debt." };
    }
    if (metric === "grossDebt" || metric === "nettedCash") {
      if (b.frequency !== "instant" || Date.parse(b.periodStart) !== cut) {
        return { metric, reason: "Debt and cash must be balances at the same instant." };
      }
    } else {
      // The register uses inclusive dates. Move the day after the cut back
      // one calendar year, retaining leap days inside the measured period.
      const start = new Date(cut);
      start.setUTCDate(start.getUTCDate() + 1);
      start.setUTCFullYear(start.getUTCFullYear() - 1);
      if (b.frequency !== "annual" || Date.parse(b.periodStart) !== start.getTime()) {
        return { metric, reason: "Use the same trailing year for EBITDA, additions and charges, ending at the balance-sheet date." };
      }
    }
  }
  return null;
}
type Pin = { metric: string; basis: FinancialSemantics; reviewBindingDigest: string };
type Link = { mandate: Mandate; pins: Record<Field, Pin> };
// A subset of the server's financial review. Older reads without the
// review binding and occurrence basis are intentionally not admissible.
const financialRead = z.object({
  reviewBindingDigest: ref, currentDigest: ref, dependencyDigest: ref,
  executable: z.literal(false), authenticated: z.literal(true), reviewState: z.literal("as_reviewed"),
  status: z.literal("reported"), singleOccurrence: z.literal("supported"), expires: tick,
  boundary: z.object({ complete: z.literal(true), revision: ref, ranges: z.array(z.unknown()).min(1) }),
  excluded: z.array(z.unknown()).length(0),
  scope: z.object({ tenantId: ref, principalId: ref, workId: ref, rightsRevision: tick, use: z.literal("diligence"),
    root: z.object({ entityId: ref, entityType: ref }), question: z.object({ metric: ref, basis: z.unknown(), deadline: tick }) }),
  facts: z.array(z.object({ occurrence: ref, value: amount, basis: z.unknown(), effective: z.object({ periodStart: ref, periodEnd: ref }),
    documentId: ref, versionId: ref, sha256: ref, knownAt: ref, location: z.unknown() })).length(1),
});

/** Owner-only handoff. Loaders read pinned records; no callback may dispatch,
 * negotiate or grant a bid. A historical screen is not an exercisable term. */
export function reviewFinancingChange(link: Link, reads: Record<Field, unknown>, owners: {
  current: (link: Link) => boolean;
  term: (kind: "seller" | "lender", cut: string) => {
    cut: string; ref: string; owner: string; effectiveAt: number; expires: number; enforceable: boolean;
  } | null;
  now: () => number;
}) {
  const parsed = mandate.safeParse(link.mandate);
  if (!parsed.success) return null;
  const m = parsed.data;
  const deadline = Math.min(m.originalDeadline, m.optionDeadline);
  const completeBy = deadline - (m.packMinutes + m.voteMinutes + m.handoffMinutes) * 60_000;
  const now = owners.now();
  if (!Number.isSafeInteger(now) || now >= Math.min(completeBy, m.expires)
      || m.evidenceWorkId === m.workId || !owners.current(link)) return null;
  const bases = {} as Record<Field, FinancialSemantics>;
  const evidence = [];
  const facts: Partial<Record<Field, string>> = {};
  for (const field of fields) {
    const read = financialRead.safeParse(reads[field]), pin = link.pins[field];
    if (!read.success || !pin || read.data.reviewBindingDigest !== pin.reviewBindingDigest) return null;
    const { scope, boundary, expires, dependencyDigest, currentDigest, reviewBindingDigest } = read.data;
    const fact = read.data.facts[0]!, basis = pin.basis;
    if (scope.tenantId !== m.tenantId || scope.principalId !== m.principalId || scope.workId !== m.evidenceWorkId
        || scope.rightsRevision !== m.rightsRevision || scope.root.entityId !== m.entityId || scope.root.entityType !== basis.entityType
        || scope.question.metric !== field || pin.metric !== field || basis.entityType !== link.pins.grossDebt.basis.entityType
        || scope.question.deadline > deadline || expires > scope.question.deadline
        || expires <= now || !(Date.parse(fact.knownAt) <= now) || !fact.location
        || fact.effective.periodStart !== basis.periodStart || fact.effective.periodEnd !== basis.periodEnd
        || basis.entityId !== m.entityId || basis.unit !== "currency" || basis.currencyCode !== m.currency
        || sha256(scope.question.basis) !== sha256(basis) || sha256(fact.basis) !== sha256(basis)) return null;
    bases[field] = basis;
    facts[field] = fact.value;
    evidence.push({ field, metric: pin.metric, reviewBindingDigest, dependencyDigest, currentDigest, boundary, fact, expires });
  }
  if (financingBasisGap(bases, now)) return null;
  const occurrences = new Set(evidence.map(r => r.fact.occurrence));
  if (occurrences.size !== fields.length || new Set(evidence.map(r => r.currentDigest)).size !== 1
      || new Set(evidence.map(r => r.reviewBindingDigest)).size !== fields.length) return null;
  const latest = Math.min(completeBy, m.expires, ...evidence.map(r => r.expires));
  const result = screenFinancing(financing.parse({ ...m.terms, ...facts }));
  if (!result) return null;
  const cut = sha256({ mandate: m, evidence, facts });
  function read(kind: "seller" | "lender") {
    const t = owners.term(kind, cut);
    return t?.enforceable === true && t.cut === cut && t.owner.trim() && t.owner !== m.principalId
      && t.ref.trim() && !occurrences.has(t.ref) && Number.isSafeInteger(t.effectiveAt) && Number.isSafeInteger(t.expires)
      && t.effectiveAt <= now && t.expires > deadline ? t : null;
  }
  const sellerNeeded = m.terms.concession !== "0";
  const seller = sellerNeeded ? read("seller") : null, lender = read("lender");
  const missingSeller = sellerNeeded && !seller;
  const missingLender = !lender || seller?.owner === lender.owner || seller?.ref === lender.ref;
  const sellerStart = completeBy - m.sellerMinutes * 60_000;
  const lenderStart = completeBy - m.lenderMinutes * 60_000;
  const sequentialStart = sellerStart - m.lenderMinutes * 60_000;
  const startBy = m.sharedPartner && missingSeller && missingLender ? sequentialStart
    : Math.min(missingSeller ? sellerStart : completeBy, missingLender ? lenderStart : completeBy);
  const missing = [...(missingSeller ? ["seller-concession"] : []), ...(missingLender ? ["eligible-lender-terms"] : []),
    ...(!m.economics ? ["returns-and-downside"] : []), "funding-reservation", "fresh-vote", "destination-acceptance"];
  const dominated = m.economics && (!m.economics.downsideWithinMandate || BigInt(m.economics.netAfterCosts) <= BigInt(m.displaced.net));
  if (!owners.current(link)) return null;
  const asOf = owners.now();
  if (!Number.isSafeInteger(asOf) || !(now <= asOf && asOf < latest)) return null;
  const recommendation = dominated || asOf >= startBy ? "walk" : !result.screensClear ? "restructure"
    : missingSeller || missingLender ? "negotiate" : !m.economics ? "wait" : "pursue";
  const failures = [
    { test: "fund-liquidity", change: "additional-equity", room: result.remaining },
    ...([["lender", result.lender], ["committee", result.committee]] as const).flatMap(([name, screen]) => [
      { test: name + "-leverage", change: "debt-funded-fees", room: screen.debtRoom },
      { test: name + "-coverage", change: "additional-charges", room: String(BigInt(screen.maximumCharges) - BigInt(facts.eligibleCharges!)) },
    ]),
  ].map(f => ({ ...f, failsWith: String(aboveZero(BigInt(f.room) + 1n)) }));
  return {
    tenantId: m.tenantId, principalId: m.principalId, workId: m.workId, workInputId: m.workInputId,
    decisionId: m.decisionId, evidenceWorkId: m.evidenceWorkId, constraintsRef: m.constraintsRef,
    cut, evidence, asOf, deadline, completeBy, sellerStart, lenderStart, sequentialStart,
    latestExclusive: recommendation === "walk" ? latest : Math.min(startBy, latest),
    startBy, recommendation, result, displaced: m.displaced, missing, assumptions: m.terms,
    nearestFailure: failures.reduce((a,b) => BigInt(a.failsWith) <= BigInt(b.failsWith) ? a : b), failures,
    winningFact: dominated ? "downside-or-displaced-return" : asOf >= startBy ? "confirmation-window-closed"
      : result.screensClear ? "both-screens-and-funding" : !result.funded ? "fund-capacity" :
      !result.lender.leveragePass || !result.lender.coveragePass ? "lender-screen" : "committee-screen",
    terms: { seller: seller?.ref ?? null, lender: missingLender ? null : lender.ref },
    reversal: { lender: result.lender, committee: result.committee, fundCapacity: result.fundCapacity,
      netMustExceed: m.displaced.net, recheckOnSourceOrRightsChange: true },
    permittedAction: "internal-review-only", authorityGranted: false as const, priorVoteApplies: false as const,
  };
}
