import type { DiscoveryExplanation as Explanation, DiscoveryRequest, DiscoveryRow, OpportunitySetV1,
  OpportunityHandoffV1, OpportunityReview }
  from "../../shared-types/src/opportunity-set-v1";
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

export class OriginationRosterError extends Error {}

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
        && identity.get(offer.companyId) !== offer.economicUnit)) throw new OriginationRosterError("Unresolved economic identity");
    identity.set(offer.companyId, offer.economicUnit);
    for (const field of Object.keys(effort) as (keyof Effort)[]) {
      const n = offer.effort[field];
      if (!Number.isSafeInteger(n) || n < 0 || !Number.isSafeInteger(effort[field] + n)) throw new OriginationRosterError("Missing or invalid charge");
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
      || candidates.size !== (read?.candidates.length ?? 0)) throw new OriginationRosterError("Unreconciled roster");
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
type Link = { mandate: Mandate; pins: Record<Field, Pin>; revision?: number; mandateDigest?: string };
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
    revision?: number; digest?: string; disposition?: string;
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
  const sellerNeeded = m.terms.concession !== "0";
  const heads = { seller: sellerNeeded ? owners.term("seller", cut) : null, lender: owners.term("lender", cut) };
  function read(kind: "seller" | "lender") {
    const t = heads[kind];
    return t?.enforceable === true && (t.disposition === undefined || t.disposition === "binding")
      && t.cut === cut && t.owner.trim() && t.owner !== m.principalId
      && t.ref.trim() && !occurrences.has(t.ref) && Number.isSafeInteger(t.effectiveAt) && Number.isSafeInteger(t.expires)
      && t.effectiveAt <= now && t.expires > deadline ? t : null;
  }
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
  const latestExclusive = recommendation === "walk" ? latest : Math.min(startBy, latest);
  const winningFact = dominated ? "downside-or-displaced-return" : asOf >= startBy ? "confirmation-window-closed"
    : result.screensClear ? "both-screens-and-funding" : !result.funded ? "fund-capacity" :
      !result.lender.leveragePass || !result.lender.coveragePass ? "lender-screen" : "committee-screen";
  // The signature target must stay stable while the seller and lender answer.
  // The discovery revision, by contrast, includes independent term heads.
  const discovery = (() => {
    const { revision, mandateDigest } = link;
    if (!revision || !Number.isSafeInteger(revision) || revision < 1 || !mandateDigest ||
        !/^[0-9a-f]{64}$/.test(mandateDigest)) return null; // uncommitted pin issuance
    const origin = sha256([m.tenantId, m.entityId, m.workId, m.evidenceWorkId, "financing"]);
    const scopeDigest = sha256({ tenant: m.tenantId, principal: m.principalId, work: m.workId, input: m.workInputId,
      entity: m.entityId, rights: m.rightsRevision, decision: m.decisionId, revision, mandateDigest, deadline });
    const refs = [{ id: m.workId, owner: "mandate", version: String(revision), contentDigest: mandateDigest },
      ...evidence.map(e => ({ id: e.fact.occurrence, owner: e.field, version: e.fact.versionId,
        contentDigest: sha256(e).slice(7) }))];
    const absent = [];
    for (const kind of ["seller", "lender"] as const) {
      if (kind === "seller" && !sellerNeeded) continue;
      const t = heads[kind];
      const pinned = t && t.cut === cut && t.digest && /^[a-f0-9]{64}$/.test(t.digest) &&
        t.revision && Number.isSafeInteger(t.revision) && t.revision > 0;
      if (pinned) refs.push({ id: t.ref, owner: kind, version: String(t.revision), contentDigest: t.digest! });
      if (!pinned || (kind === "seller" ? missingSeller : missingLender)) {
        const adverse = pinned && (t.disposition === "withdrawn" || t.disposition === "refused");
        absent.push({ kind, reason: kind + "-" + (adverse ? t.disposition : "unconfirmed"),
          start: kind === "seller" ? sellerStart : lenderStart, adverse });
      }
    }
    const gap = absent.sort((a, b) => Number(b.adverse) - Number(a.adverse) || a.start - b.start)[0];
    const excluded = recommendation === "walk" || recommendation === "restructure";
    // The native mandate measures whole currency units. Only USD minor units
    // have a confirmed conversion on this pathway. Never credit principal.
    const unresolved = gap || !m.economics || m.currency !== "USD";
    const status = excluded ? "excluded" : unresolved ? "pending" : "eligible";
    const owner = excluded ? "treasury" : gap?.kind ?? (unresolved ? "controller" : "investment-committee");
    const reason = excluded ? winningFact : gap?.reason ?? (!m.economics ? "returns-and-downside"
      : m.currency !== "USD" ? "currency-scale" : "net-after-displacement");
    const cutDigest = sha256({ cut, scopeDigest, heads });
    const inputsDigest = sha256({ cutDigest, refs, result, status, reason });
    const basis = { currency: m.currency, scale: m.currency === "USD" ? 2 : 0,
      periodStart: Date.parse(bases.baseEbitda.periodStart), periodEnd: Date.parse(bases.baseEbitda.periodEnd) + 86_400_000 };
    const row = priceOrigin(origin, { ...basis, entityId: m.entityId }, inputsDigest, [{
      member: origin, family: "financing", status, owner, reason, evidence: refs, expiresAt: latestExclusive,
      missing: status === "pending" ? { field: gap ? gap.kind + ".binding" : reason, owner,
        permission: "read", expiresAt: latestExclusive } : null,
      valueMinor: status === "eligible" && m.economics
        ? String((BigInt(m.economics.netAfterCosts) - BigInt(m.displaced.net)) * 100n) : null,
      downsideMinor: null,
    }]);
    return sealDiscovery({ scopeDigest, rosterDigest: sha256([origin]), cutDigest, inputsDigest,
      knowledgeAt: asOf, rows: [row], withdrawn: [], basis, nextWake: latestExclusive },
      new Set([origin]), null, latestExclusive - asOf, 0);
  })();
  return {
    tenantId: m.tenantId, principalId: m.principalId, workId: m.workId, workInputId: m.workInputId,
    decisionId: m.decisionId, evidenceWorkId: m.evidenceWorkId, constraintsRef: m.constraintsRef,
    cut, evidence, asOf, deadline, completeBy, sellerStart, lenderStart, sequentialStart,
    latestExclusive, discovery, handoff: discovery && projectDiscovery(discovery, [], asOf, m.principalId),
    startBy, recommendation, result, displaced: m.displaced, missing, assumptions: m.terms,
    nearestFailure: failures.reduce((a,b) => BigInt(a.failsWith) <= BigInt(b.failsWith) ? a : b), failures,
    winningFact,
    terms: { seller: seller?.ref ?? null, lender: missingLender ? null : lender.ref },
    reversal: { lender: result.lender, committee: result.committee, fundCapacity: result.fundCapacity,
      netMustExceed: m.displaced.net, recheckOnSourceOrRightsChange: true },
    permittedAction: "internal-review-only", authorityGranted: false as const, priorVoteApplies: false as const,
  };
}

export function priceOrigin(origin: string, scope: { entityId: string; periodStart: number; periodEnd: number }, dependency: string, explanations: Explanation[], old?: DiscoveryRow): DiscoveryRow {
  const positive = explanations.filter(e => e.status === "eligible");
  // A positive label cannot override a correction or exclusion on another path.
  const conflict = new Set(positive.map(e => e.valueMinor)).size > 1 ||
    (positive.length > 0 && explanations.some(e => !["eligible", "pending", "unfinished"].includes(e.status)));
  const blocked = explanations.find(e => e.status === "pending" || e.status === "unfinished");
  const winner = positive[0], decisive = blocked ?? winner ?? explanations[0]!;
  const status = conflict ? "pending" : decisive.status;
  for (const explanation of explanations) {
    const s = explanation.service;
    if (!s) continue;
    const covered = explanation.reason === "accepted-exception" || s.obligation === "accepted";
    const stage = status === "eligible" && s.slots.length > 0;
    s.options = [
      { step: "wait", status: covered ? "covered" : "conditional",
        condition: "Keep commitments. Check credit exposure before the last feasible start." },
      { step: "check-amendment", status: s.due === null ? "review-only" : "covered",
        condition: "Verify the successor, its scope and both acceptances." },
      { step: "internal-readiness", status: s.obligation === "open" ? "review-only" : "blocked",
        condition: "Check power, equipment and customer prerequisites without activation." },
      { step: "stage", status: stage ? "review-only" : "blocked",
        condition: "Requires consecutive free capacity, valid terms and separate fresh approval." },
      { step: "seek-extension", status: covered || stage ? "covered" : "conditional",
        condition: "No outreach. A proposed extension grants no additional time." },
    ];
  }
  const value = status === "eligible" ? decisive.valueMinor : null;
  const body = { origin, entityId: scope.entityId, overlap: sha256([scope.entityId, scope.periodStart, scope.periodEnd, origin]),
    dependency, status, owner: decisive.owner, reason: conflict ? "conflicting-origin-values" : decisive.reason,
    explanations, expiresAt: Math.min(...explanations.map(e => e.expiresAt)),
    resourceUse: { crewSlots: decisive.service?.slots ?? [], reviewOnly: true as const },
    stopRule: "Stop on expiry or changed rights, source, roster or commitment. Reconcile attempted effects.",
    range: value === null ? null : { lowerMinor: "0", upperMinor: value } };
  const revision = sha256(body);
  return { ...body, revision, supersedes: old?.revision === revision ? old.supersedes : old?.revision ?? null };
}

export function immutable<T>(v: T): T {
  if (v && typeof v === "object") {
    for (const child of Object.values(v)) immutable(child);
    Object.freeze(v);
  }
  return v;
}

type DiscoverySnapshot = Pick<OpportunitySetV1, "scopeDigest" | "rosterDigest" | "cutDigest" | "inputsDigest"
  | "knowledgeAt" | "rows" | "withdrawn" | "basis" | "nextWake">;

/** The same accounting applies to an installed single-mandate read and a multi-origin sweep. */
export function sealDiscovery(snapshot: DiscoverySnapshot, offered: ReadonlySet<string>,
  cursor: number | null, remainingMs: number, remainingReviews: number): OpportunitySetV1 {
  const dispositions: OpportunitySetV1["dispositions"] = [];
  const candidates: string[] = [], holes: string[] = [], exclusions: string[] = [];
  const evidenceRequests: DiscoveryRequest[] = [];
  let investigated = 0;
  for (const row of snapshot.rows) {
    if (row.status === "eligible") candidates.push(row.revision);
    else if (row.status === "pending" || row.status === "unfinished") holes.push(row.origin);
    else exclusions.push(row.revision);
    if (row.explanations.some(e => offered.has(e.member) && e.reason !== "review-budget")) investigated++;
    const primary = row.explanations.find(e => e.status === row.status) ?? row.explanations[0]!;
    for (const e of row.explanations) {
      dispositions.push({ member: e.member, disposition: e === primary ? row.status : "duplicate" });
      const gap = e.missing;
      if (row.status !== "pending" || !gap?.check) continue;
      evidenceRequests.push({ ...gap, check: gap.check, origin: row.origin, revision: row.revision,
        decision: gap.check.breakEvenStrictlyAbove === null ? "resolve-coverage" : "verify-upside" });
    }
  }
  // No likelihood model. Prefer priced, decision-changing checks, then the
  // earliest feasible last start. Break ties by full cost and stable identity.
  evidenceRequests.sort((a, b) => {
    if (a.decision !== b.decision) return a.decision === "verify-upside" ? -1 : 1;
    if (a.expiresAt !== b.expiresAt) return a.expiresAt - b.expiresAt;
    const delta = BigInt(a.check.costMinor) - BigInt(b.check.costMinor);
    if (delta) return delta < 0n ? -1 : 1;
    return a.revision < b.revision ? -1 : a.revision > b.revision ? 1 : 0;
  });
  const origins = snapshot.rows.length;
  const body: Omit<OpportunitySetV1, "setDigest"> = {
    schema: "opportunity-set.v1", model: "commercial-discovery.v1", ...snapshot,
    dispositions, candidates, exclusions, evidenceRequests,
    coverage: { offered: dispositions.length, origins, duplicates: dispositions.length - origins, investigated,
      eligible: candidates.length, excluded: exclusions.length, outstanding: holes.length, holes, cursor,
      remainingMs, remainingReviews },
    permittedAction: "internal-review-only", authorityGranted: false,
  };
  return immutable({ ...body, setDigest: sha256(body) });
}

/** Replace each overlap by its current revision. A term can disappear even
 * when the underlying financial workbook and its signing cut stay the same. */
export function projectDiscovery(set: OpportunitySetV1, reviews: readonly OpportunityReview[],
  at: number, principal: string, previous?: OpportunityHandoffV1): OpportunityHandoffV1 {
  const result: OpportunityHandoffV1 = {
    schema: "opportunity-handoff.v1", setDigest: set.setDigest, cutDigest: set.cutDigest,
    scopeDigest: set.scopeDigest, basis: set.basis, nextWake: set.nextWake, authorityGranted: false,
    selection: [], operator: [], comparison: [], withdrawn: [...set.withdrawn],
  };
  const approvals = new Map<string, OpportunityReview | null>();
  const receipts = new Map<string, OpportunityReview>();
  const prior = new Map(previous?.operator.map(item => [item.origin, item]));
  for (const r of reviews) {
    if (r.scopeDigest !== set.scopeDigest || r.cutDigest !== set.cutDigest || r.receipt.owner === principal ||
        r.reviewedAt < set.knowledgeAt || r.reviewedAt > at || at >= r.expiresAt) continue;
    const id = sha256([r.receipt.owner, r.receipt.id, r.receipt.version]);
    const seen = receipts.get(id);
    if (seen) {
      if (sha256(seen) === sha256(r)) continue;
      // Scope the conflict to the affected rows, even under reordered delivery.
      approvals.set(seen.revision, null);
      approvals.set(r.revision, null);
      continue;
    }
    receipts.set(id, r);
    approvals.set(r.revision, approvals.has(r.revision) ? null : r);
  }
  for (const row of set.rows) {
    const { origin, entityId, revision, overlap, status, reason, owner, range, expiresAt, stopRule } = row;
    const service = row.explanations.find(e => e.service)?.service;
    const obligation = service?.obligation;
    const open = prior.get(origin)?.obligation === "open" && obligation !== "accepted";
    result.operator.push({ origin, revision, status, owner, reason, obligation: open ? "open" : obligation ?? null,
      missing: row.explanations.find(e => e.missing)?.missing ?? null });
    const review = approvals.get(revision);
    // Research-only bilateral evidence cannot be selected as an investment.
    const reviewed = review && status === "eligible" && at < expiresAt && at < set.nextWake &&
      !row.explanations.some(e => e.family === "acquisition");
    if (reviewed) {
      const until = Math.min(expiresAt, review.expiresAt);
      result.nextWake = Math.min(result.nextWake, until);
      result.selection.push({ origin, entityId, revision, overlap, range, stopRule, expiresAt: until,
        crewSlots: row.resourceUse.crewSlots, review: { ...review.receipt } });
    }
    result.comparison.push({ origin, revision, overlap, supersedes: row.supersedes,
      estimate: reviewed ? range : null, recognition: "unverified" });
  }
  const retained = new Set([...result.selection, ...result.withdrawn].map(v => v.revision));
  if (previous?.setDigest === set.setDigest) {
    for (const w of previous.withdrawn) {
      if (!retained.has(w.revision)) result.withdrawn.push({ ...w });
    }
  }
  for (const old of previous?.selection ?? []) {
    if (!retained.has(old.revision)) result.withdrawn.push({
      revision: old.revision, pending: "cancel-dependent-only", attempted: "reconcile",
    });
  }
  return immutable(result);
}
