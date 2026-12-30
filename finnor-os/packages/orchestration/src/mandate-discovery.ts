import { z } from "zod";
import { sha256 } from "@finnor/planning";
import type { TenantContext } from "@finnor/shared-types";
import type { DiscoveryExplanation as Explanation, DiscoveryRow, ObservationGap, OpportunitySetV1,
  OpportunityHandoffV1, OpportunityReview }
  from "../../shared-types/src/opportunity-set-v1";
import { priceLeakagePotential } from "../../epistemic-runtime/src/price-leakage";
import { financing, reconcileOrigination, screenFinancing, sealDiscovery, priceOrigin, immutable,
  projectDiscovery, OriginationRosterError } from "./commercial-origination";

// Server-only slices pending MandateV1 and OperatingCutV1. Neither the roster,
// the register nor any owner function is a commercial worksheet field.
const key = z.string().min(1).max(256).refine(v => v.trim() === v);
const ms = z.int().nonnegative().max(8_640_000_000_000_000);
const minor = z.string().regex(/^(0|[1-9]\d{0,29})$/);
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const ref = z.strictObject({ id: key, owner: key, version: key, contentDigest: z.string().regex(/^[0-9a-f]{64}$/) });
const binding = z.strictObject({
  tenantId: z.uuid(), principalId: z.uuid(), entityId: z.uuid(), workId: z.uuid(), workInputId: z.uuid(),
  decisionId: key, source: key, grant: key, commercialUnit: key, requiredOrigin: key,
  rightsRevision: z.int().positive(), mandateRevision: z.int().positive(),
  periodStart: ms, periodEnd: ms, deadline: ms, purpose: key, currency: z.string().regex(/^[A-Z]{3}$/), scale: z.int().min(0).max(9),
});
const member = z.strictObject({
  id: key, entityId: z.uuid(), origin: key, family: z.enum(["service", "revenue", "spending", "contract", "financing", "acquisition"]),
  owner: key, disposition: z.enum(["offered", "excluded", "denied", "expired", "refused", "unfinished"]),
  // Fixed in the authorized cohort before any invoice rows arrive.
  line: z.strictObject({ invoiceLineId: key, arm: z.enum(["CONTROL", "FINNOR"]) }).optional(),
});
const permission = z.strictObject({
  member: key, field: key, method: key, expiresAt: ms, waitMs: z.int().nonnegative(), reviewMs: z.int().nonnegative(),
  costMinor: minor, reviewCostMinor: minor, delayCostMinor: minor, // authorized observation quotes, never orders
  // Increment over the alternative if the unknown fact is favorable.
  upsideMinor: minor.nullable(),
});
const change = { parent: ref, clause: key, companyAccepted: z.boolean(), customerAccepted: z.boolean() };
const data = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("order"), signed: z.boolean(), clause: key, due: ms,
    durationHours: z.int().positive().max(168), valueMinor: minor, creditMinor: minor }),
  z.strictObject({ kind: z.literal("amendment"), ...change, due: ms }),
  z.strictObject({ kind: z.literal("reversal"), ...change }),
  z.strictObject({ kind: z.literal("exception"), ...change, from: ms, until: ms, excludesMiss: z.boolean() }),
  z.strictObject({ kind: z.literal("acceptance"), conditionsMet: z.boolean(), performedAt: ms.nullable() }),
  z.strictObject({ kind: z.literal("power"), ready: z.boolean() }),
  z.strictObject({ kind: z.literal("equipment"), ready: z.boolean() }),
  z.strictObject({ kind: z.literal("prior-crew"), starts: z.array(ms).max(336) }),
  z.strictObject({ kind: z.literal("crew"), granted: z.boolean(), starts: z.array(ms).max(336),
    occupied: z.array(z.strictObject({ at: ms, valueMinor: minor })).max(336) }),
  z.strictObject({ kind: z.literal("revenue"), invoiceLineId: key, signed: z.boolean(), superseded: z.boolean(),
    concessionsComplete: z.boolean(), unitPriceMinor: minor, eligibleUnits: minor, fulfilled: minor,
    invoicedMinor: minor, concessionsMinor: minor, returnsMinor: minor, lossesMinor: minor, addedCostMinor: minor }),
  z.strictObject({ kind: z.literal("spending"), lineId: key, paidMinor: minor, payableMinor: minor,
    creditedMinor: minor, reversedMinor: minor, paid: z.boolean(), settled: z.boolean(), duplicate: z.boolean() }),
  z.strictObject({ kind: z.literal("contract"), signed: z.boolean(), disputed: z.boolean(), invoiceCovered: z.boolean(),
    periodStart: ms, periodEnd: ms, tierMinor: minor, volume: minor, exclusions: minor, filedMinor: minor, costMinor: minor,
    fileBy: ms }),
  z.strictObject({ kind: z.literal("financing"), terms: financing, resetAt: ms, resetChargesMinor: minor,
    interestSavedMinor: minor, costMinor: minor, quoteUntil: ms }),
  z.strictObject({ kind: z.literal("acquisition"), programmeId: z.uuid(), artifactId: z.uuid(), digest: ref.shape.contentDigest,
    attested: z.boolean(), conflict: z.boolean(), controllerReview: ref.nullable(), netMinor: minor }),
]);
const fact = z.strictObject({ member: key, ref, knownAt: ms, effectiveAt: ms, expiresAt: ms, data });
const coverage = z.strictObject({ member: key, complete: z.boolean(), register: key,
  expected: z.array(z.strictObject({ kind: key, ref, digest })).max(10) });
const source = z.strictObject({ scope: binding, knowledgeAt: ms, expiresAt: ms, cutDigest: digest,
  coverage: z.array(coverage).max(4096), facts: z.array(fact).max(4096) });
type Scope = z.infer<typeof binding>;
export type DiscoveryMember = z.infer<typeof member>;
export type DiscoveryFact = z.infer<typeof fact>;
type Cut = z.infer<typeof source>;
type Bilateral = Parameters<typeof reconcileOrigination>;
type Mandate = {
  scope: Scope; roster: DiscoveryMember[]; maxReviews: number; sweepAt: number;
  observations: z.infer<typeof permission>[]; previous?: OpportunitySetV1;
  now(): number;
  // The server must independently re-read these pins, authorized aliases,
  // cut membership, grant, budgets and progress revision on every invocation.
  current(pins: { scope: Scope; cutDigest: string; rosterDigest: string; inputsDigest: string; previous: string | null }): boolean;
  bilateral?: { roster: Bilateral[0]; projection: Bilateral[1]; acceptedByOwner: Bilateral[2] };
};
export type DiscoveryInput = { ctx: TenantContext; mandate: Mandate; cut: Cut; signal: AbortSignal };

const hour = 3_600_000;
const unique = (items: unknown[]) => new Set(items).size === items.length;
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const byId = (a: { id: string }, b: { id: string }) => compare(a.id, b.id);

function nextCheck(methods: Mandate["observations"], id: string, gap: ObservationGap, now: number): ObservationGap {
  const cost = (q: typeof methods[number]) => BigInt(q.costMinor) + BigInt(q.reviewCostMinor) + BigInt(q.delayCostMinor);
  const eligible = methods.filter(q => q.member === id && q.field === gap.field
    && now + q.waitMs + q.reviewMs < Math.min(q.expiresAt, gap.expiresAt)
    && (q.upsideMinor === null || cost(q) < BigInt(q.upsideMinor)));
  const q = eligible.sort((a, b) => cost(a) === cost(b)
    ? a.waitMs + a.reviewMs - b.waitMs - b.reviewMs || compare(a.method, b.method)
    : cost(a) < cost(b) ? -1 : 1)[0];
  if (!q) return gap;
  const total = cost(q);
  function gcd(a: bigint, b: bigint): bigint { return b === 0n ? a : gcd(b, a % b); }
  const d = q.upsideMinor === null ? 1n : gcd(total, BigInt(q.upsideMinor));
  return { ...gap, expiresAt: Math.min(q.expiresAt, gap.expiresAt) - q.waitMs - q.reviewMs,
    check: { method: q.method, waitMs: q.waitMs, reviewMs: q.reviewMs, costMinor: String(total),
      breakEvenStrictlyAbove: q.upsideMinor === null ? null
        : { numerator: String(total / d), denominator: String(BigInt(q.upsideMinor) / d) } } };
}

function serviceWindow(scope: Scope, rows: DiscoveryFact[], now: number, base: Explanation,
  missing: (field: string, owner?: string) => Explanation) {
  const at = <K extends DiscoveryFact["data"]["kind"]>(kind: K) =>
    rows.find(f => f.data.kind === kind) as (DiscoveryFact & { data: Extract<DiscoveryFact["data"], { kind: K }> }) | undefined;
  const order = at("order"), later = at("amendment"), reverse = at("reversal"), exception = at("exception");
  if (!order?.data.signed) return missing("signed-order");
  if (order.data.due <= scope.periodStart || order.data.due > scope.periodEnd ||
      (later && later.data.due > scope.periodEnd)) return missing("service-period");
  const signed = (record: typeof later | typeof reverse | typeof exception, parent: DiscoveryFact) =>
    record && record.data.companyAccepted && record.data.customerAccepted &&
    sha256(record.data.parent) === sha256(parent.ref) && record.knownAt >= parent.knownAt &&
    record.effectiveAt >= parent.effectiveAt;
  if (later && (!signed(later, order) || later.data.due <= order.data.due)) return missing("accepted-amendment");
  if (reverse && (!later || !signed(reverse, later))) return missing("accepted-reversal");
  const active = later && !reverse ? later : order;
  const due = active.data.due;
  const service = base.service!;
  service.clause = (reverse ?? active).data.clause;
  service.due = due;
  service.creditExposureMinor = base.downsideMinor = order.data.creditMinor;
  const acceptance = at("acceptance");
  if (!acceptance || (acceptance.data.performedAt !== null && acceptance.data.performedAt > acceptance.knownAt))
    return missing("acceptance");
  const exclude = (reason: string): Explanation => ({ ...base, status: "excluded", reason });
  if (acceptance.data.performedAt !== null) {
    if (!acceptance.data.conditionsMet) return missing("customer-conditions");
    service.obligation = "accepted";
    return exclude("service-already-performed");
  }
  if (exception) {
    if (!signed(exception, active) || !exception.data.excludesMiss ||
        !(exception.data.from <= due && due <= now && now < exception.data.until)) return missing("exception-scope");
    service.clause = exception.data.clause;
    base.expiresAt = Math.min(base.expiresAt, exception.data.until);
    return exclude("accepted-exception");
  }
  if (reverse) return exclude("extension-withdrawn");
  if (now >= due) return exclude("original-performance-review");
  if (!later) return missing("accepted-amendment");
  const duration = order.data.durationHours;
  // Finish at the deadline is allowed. The latest start itself is still feasible.
  if (now + duration * hour > due) return exclude("insufficient-window");
  base.expiresAt = Math.min(base.expiresAt, due - duration * hour + 1);
  if (!acceptance.data.conditionsMet) return missing("customer-conditions");
  if (!at("power")?.data.ready) return missing("power");
  if (!at("equipment")?.data.ready) return missing("equipment");
  const capacity = at("crew");
  if (!capacity?.data.granted || capacity.ref.owner === later.ref.owner) return missing("crew", "capacity");
  const { starts, occupied } = capacity.data;
  const prior = at("prior-crew");
  if (!unique(starts) || !unique(occupied.map(r => r.at)) || !starts.length ||
      (prior && (!unique(prior.data.starts) || prior.knownAt > capacity.knownAt ||
        prior.effectiveAt > capacity.effectiveAt || prior.ref.owner !== capacity.ref.owner)))
    return missing("crew-grid", "capacity");
  // One incumbent may straddle two slots. Count it once, including a binding
  // zero-value reservation. Endpoint contact alone is not a collision.
  const span = duration * hour;
  function fit(hours: number[], by: number) {
    const all = new Set(hours);
    let loss: bigint | null = null;
    for (const start of [...hours].sort((a, b) => a - b)) {
      if (start < Math.max(now, scope.periodStart) || start > by - span) continue;
      const slots = Array.from({ length: duration }, (_, i) => start + i * hour);
      if (slots.some(t => !all.has(t))) continue;
      const blockers = occupied.filter(r => r.at < start + span && start < r.at + hour);
      if (!blockers.length) return { slots, loss: 0n };
      const cost = blockers.reduce((n, r) => n + BigInt(r.valueMinor), 0n);
      if (loss === null || cost < loss) loss = cost;
    }
    return { slots: [], loss };
  }
  const current = fit(starts, due);
  if (prior) {
    const value = (fitResult: typeof current) => fitResult.slots.length ? order.data.valueMinor : "0";
    const ordinaryMinor = value(fit(prior.data.starts, order.data.due));
    const capacityOnlyMinor = value(fit(starts, order.data.due));
    const termsOnlyMinor = value(fit(prior.data.starts, due));
    const togetherMinor = value(current);
    service.interaction = { ordinaryMinor, capacityOnlyMinor, termsOnlyMinor, togetherMinor,
      jointOnly: togetherMinor !== "0" && [ordinaryMinor, capacityOnlyMinor, termsOnlyMinor].every(v => v === "0") };
  }
  if (current.slots.length) {
    service.slots = current.slots;
    service.displacedMinor = "0";
    base.expiresAt = Math.min(base.expiresAt, current.slots[0]! + 1);
    return BigInt(order.data.valueMinor) > 0n
      ? { ...base, status: "eligible" as const, reason: "accepted-window-and-free-crew", valueMinor: order.data.valueMinor }
      : exclude("no-positive-value");
  }
  service.displacedMinor = current.loss === null ? null : String(current.loss);
  return missing(current.loss === null ? "consecutive-crew" : "uncommitted-crew", "capacity");
}

type Assessment = {
  scope: Scope; item: DiscoveryMember; rows: DiscoveryFact[]; register?: z.infer<typeof coverage>;
  now: number; horizon: number; knowledge: number; checks: Mandate["observations"]; bilateral?: Mandate["bilateral"];
  receiptFor(unit: string): string | null | undefined;
};
function screen({ scope, item, rows, register, now, horizon, knowledge, checks, bilateral, receiptFor }: Assessment): Explanation {
  const { id, family, owner } = item;
  const base: Explanation = { member: id, family, owner, reason: "unresolved", status: "pending", evidence: [],
    expiresAt: horizon, valueMinor: null, downsideMinor: null, missing: null };
  if (item.disposition !== "offered") return { ...base, status: item.disposition, reason: item.disposition };
  if (family === "service") base.service = {
    clause: "unverified", obligation: "unknown", due: null, slots: [], displacedMinor: null, creditExposureMinor: null,
    options: [],
  };
  const missing = (field: string, who = owner): Explanation => {
    const gap = nextCheck(checks, id, { field, owner: who, permission: "read", expiresAt: base.expiresAt }, now);
    return { ...base, reason: "evidence-required", missing: gap, owner: who, expiresAt: gap.expiresAt };
  };
  const excluded = (reason: string): Explanation => ({ ...base, reason, status: "excluded" });
  const expired = (reason: string): Explanation => ({ ...base, reason, status: "expired" });
  const net = (value: bigint, reason: string): Explanation => value <= 0n ? excluded("no-positive-delta")
    : { ...base, reason, status: "eligible", valueMinor: String(value) };

  if (!register?.complete || register.register === scope.principalId) return missing("coverage." + family, "register");
  const expected = register.expected;
  if (!unique(expected.map(p => p.kind)) || !unique(rows.map(r => r.data.kind)) ||
      !unique(rows.map(r => sha256(r.ref))) || rows.some(r => r.ref.owner === register.register))
    return missing("independent-unambiguous-register", "register");
  // Resolve even negative claims against the independently enumerated population.
  // A verified original duty survives a missing successor. Its deadline stays unknown.
  for (const pin of [...expected].sort((a, b) => Number(b.kind === "order") - Number(a.kind === "order"))) {
    const found = rows.find(f => f.data.kind === pin.kind);
    if (!found || sha256(found.ref) !== sha256(pin.ref) || sha256({ scope, fact: found }) !== pin.digest)
      return missing(pin.kind, pin.ref.owner);
    if (found.knownAt > knowledge) return missing(pin.kind, pin.ref.owner);
    if (found.effectiveAt > now) {
      base.expiresAt = Math.min(base.expiresAt, found.effectiveAt);
      return missing(pin.kind, pin.ref.owner);
    }
    if (found.expiresAt <= now) return expired("expired-" + pin.kind);
    base.expiresAt = Math.min(base.expiresAt, found.expiresAt);
    base.evidence.push(found.ref);
    if (base.service && found.data.kind === "order" && found.data.signed) {
      base.service.obligation = "open";
      base.service.clause = found.data.clause;
      base.service.creditExposureMinor = base.downsideMinor = found.data.creditMinor;
    }
  }
  if (rows.length !== expected.length) return missing("unlisted-source", "register");
  if (family === "service") {
    if (rows.some(f => !["order", "amendment", "reversal", "exception", "power", "equipment", "crew", "prior-crew", "acceptance"].includes(f.data.kind)))
      return missing("unrecognized-clause", "register");
    return serviceWindow(scope, rows, now, base, missing);
  }
  const x = rows[0]?.data;
  if (!x || rows.length !== 1 || x.kind !== family) return missing(family + ".current", owner);
  switch (x.kind) {
    case "revenue": {
      if (!item.line || item.line.invoiceLineId !== x.invoiceLineId) return missing("eligible-invoice-line");
      if (!x.concessionsComplete) return missing("concession-history");
      const result = priceLeakagePotential(item.line, x);
      if (!result) return missing("entitlement");
      return result.valueMinor === null ? excluded(result.reason) : net(BigInt(result.valueMinor), result.reason);
    }
    case "spending": {
      if (!item.line || item.line.invoiceLineId !== x.lineId) return missing("paid-invoice-line");
      if (item.line.arm === "CONTROL" || !x.paid || x.duplicate || x.settled) return excluded("unpaid-duplicate-or-settled");
      if (BigInt(x.reversedMinor) > BigInt(x.creditedMinor)) return missing("credit-history");
      return net(BigInt(x.paidMinor) - BigInt(x.payableMinor) - BigInt(x.creditedMinor) + BigInt(x.reversedMinor),
        "unsettled-overpayment");
    }
    case "contract": {
      if (item.line?.arm === "CONTROL") return excluded("control-line");
      if (now >= x.fileBy) return expired("claim-window-elapsed");
      base.expiresAt = Math.min(base.expiresAt, x.fileBy);
      if (x.periodStart !== scope.periodStart || x.periodEnd !== scope.periodEnd) return missing("tier-period");
      if (!x.signed || x.disputed || x.invoiceCovered) return excluded("unsigned-disputed-or-covered");
      if (BigInt(x.exclusions) > BigInt(x.volume)) return missing("eligible-volume");
      return net((BigInt(x.volume) - BigInt(x.exclusions)) * BigInt(x.tierMinor)
        - BigInt(x.filedMinor) - BigInt(x.costMinor), "unfiled-tier-net");
    }
    case "financing": {
      if (now >= x.quoteUntil) return expired("quote-expired");
      base.expiresAt = Math.min(base.expiresAt, x.quoteUntil);
      // The financing owner takes whole units. Never round down a fractional charge.
      const unit = 10n ** BigInt(scope.scale);
      const terms = { ...x.terms };
      for (const field of ["grossDebt", "nettedCash", "baseEbitda", "supportedAdditions", "eligibleCharges",
        "fundCash", "protectedCash", "priorOutflow", "otherwiseDue", "cashRepayment", "freshEquity",
        "concession", "debtFundedFees", "priceStep"] as const) {
        const value = BigInt(terms[field]) + (field === "eligibleCharges" && x.resetAt < scope.periodEnd
          ? BigInt(x.resetChargesMinor) : 0n);
        if (value % unit || value / unit >= 10n ** 30n) return missing("exact-whole-unit-conversion");
        terms[field] = String(value / unit);
      }
      const result = screenFinancing(terms);
      if (!result) return missing("financing-basis");
      if (!result.screensClear) return excluded(!result.funded ? "restricted-liquidity"
        : !result.lender.leveragePass || !result.lender.coveragePass ? "lender" : "committee");
      // Never count principal released as income.
      return net(BigInt(x.interestSavedMinor) - BigInt(x.costMinor) - BigInt(x.terms.debtFundedFees), "interest-net-of-cost");
    }
    case "acquisition": {
      if (!x.attested || x.conflict) return excluded("conflicted-or-unattested");
      if (!x.controllerReview || x.controllerReview.owner === rows[0]!.ref.owner ||
          x.controllerReview.owner === scope.principalId) return missing("independent-economics", "controller");
      const read = bilateral?.projection;
      if (!bilateral || !read || read.programmeId !== x.programmeId || read.workId !== scope.workId ||
          read.workRevision !== scope.workInputId || read.status !== "COMPLETE") return missing("bilateral-roster");
      const artifact = read.artifacts.find(a => a.artifactId === x.artifactId && a.terms.companyId === id);
      if (!artifact || artifact.contentDigest !== x.digest ||
          !read.candidates.some(c => c.company_id === id && c.artifact_id === x.artifactId && c.disposition === "QUALIFIED"))
        return missing("current-artifact");
      const until = Math.min(Date.parse(artifact.validityAndExpiry.expiresAt), Date.parse(read.originalDeadline));
      if (!Number.isSafeInteger(until)) return missing("artifact-deadline");
      if (now >= until) return expired("bilateral-expired");
      base.expiresAt = Math.min(base.expiresAt, until);
      const offers = bilateral.roster.filter(o => o.companyId === id);
      if (bilateral.roster.some(o => o.economicUnit === item.origin && o.companyId !== id))
        return excluded("bilateral-alias");
      if (offers.length !== 1 || offers[0]!.economicUnit !== item.origin || !offers[0]!.eligible ||
          offers[0]!.disposition !== "offered") return excluded("outside-bilateral-roster");
      const receipt = receiptFor(item.origin);
      if (receipt === undefined) return missing("bilateral-roster");
      if (!receipt) return missing("independent-acceptance");
      base.acceptanceDigest = sha256(receipt);
      base.evidence.push(x.controllerReview);
      return net(BigInt(x.netMinor), "research-only");
    }
  }
}

/** One server-resolved company per cut. A caller without a current signed
 * binding receives no roster, diagnostics, totals or derived digest. */
export function discoverOpportunities(ctx: TenantContext, mandate: Mandate, cut: Cut, signal: AbortSignal): OpportunitySetV1 | null {
  signal.throwIfAborted();
  const authorized = binding.safeParse(mandate.scope);
  if (!authorized.success || ctx.role !== "owner" || ctx.userId !== ctx.employeeId ||
      ctx.tenantId !== authorized.data.tenantId || ctx.employeeId !== authorized.data.principalId ||
      ctx.authorityRevision !== authorized.data.rightsRevision) return null;
  const scope = authorized.data;
  const parsed = source.safeParse(cut);
  const members = z.array(member).min(1).max(4096).safeParse(mandate.roster);
  const methods = z.array(permission).max(4096).safeParse(mandate.observations);
  if (!parsed.success || !members.success || !methods.success || sha256(scope) !== sha256(parsed.data.scope)) return null;
  const snapshot = parsed.data, roster = members.data.sort(byId);
  const keys = new Set(roster.map(r => r.id));
  const offered = new Set(roster.filter(r => r.disposition === "offered").map(r => r.id));
  const lineOwner = new Map<string, string>();
  for (const r of roster) {
    if (!r.line || !offered.has(r.id)) continue;
    const line = r.line.invoiceLineId;
    if (lineOwner.has(line) && lineOwner.get(line) !== r.origin) return null;
    lineOwner.set(line, r.origin);
  }
  const sortedMethods = methods.data.sort((a, b) => compare(a.member, b.member) || compare(a.method, b.method));
  if (keys.size !== roster.length || roster.some(m => m.entityId !== scope.entityId) ||
      scope.periodStart >= scope.periodEnd ||
      !unique(snapshot.coverage.map(c => c.member)) || !unique(sortedMethods.map(o => sha256([o.member, o.method]))) ||
      [...snapshot.coverage, ...snapshot.facts, ...sortedMethods].some(f => !keys.has(f.member))) return null;
  const now = mandate.now();
  const cap = mandate.maxReviews;
  const horizon = Math.min(snapshot.expiresAt, scope.deadline, mandate.sweepAt);
  if (!ms.safeParse(now).success || snapshot.knowledgeAt > now || now >= horizon ||
      !ms.safeParse(mandate.sweepAt).success || !Number.isSafeInteger(cap) || cap < 0 || cap > 256) return null;
  const rosterDigest = sha256(roster), scopeDigest = sha256(scope);
  const prev = mandate.previous;
  if (prev) {
    const { setDigest, ...body } = prev;
    if (setDigest !== sha256(body) || prev.scopeDigest !== scopeDigest || prev.rosterDigest !== rosterDigest) return null;
  }
  if (prev && prev.knowledgeAt > snapshot.knowledgeAt) return null;
  const groups = new Map<string, DiscoveryMember[]>(), sources = new Map<string, DiscoveryFact[]>();
  const byMember = new Map<string, Mandate["observations"]>();
  for (const q of sortedMethods) {
    if (!byMember.has(q.member)) byMember.set(q.member, []);
    byMember.get(q.member)!.push(q);
  }
  const registers = new Map(snapshot.coverage.map(r => [r.member, r]));
  for (const item of roster) {
    if (!groups.has(item.origin)) groups.set(item.origin, []);
    groups.get(item.origin)!.push(item);
  }
  for (const f of snapshot.facts) {
    if (!sources.has(f.member)) sources.set(f.member, []);
    sources.get(f.member)!.push(f);
  }
  for (const list of sources.values()) list.sort((a, b) => compare(a.data.kind, b.data.kind));
  for (const record of registers.values()) record.expected.sort((a, b) => compare(a.kind, b.kind));

  // Revalidate the actual normalized inputs as well as the upstream cut reference.
  // A changed source under a previously accepted cut identity cannot be replayed.
  const inputsDigest = sha256({ scopeDigest, rosterDigest, knowledge: snapshot.knowledgeAt, expires: snapshot.expiresAt,
    facts: roster.map(r => sources.get(r.id) ?? []), coverage: roster.map(r => registers.get(r.id) ?? null),
    methods: sortedMethods });
  if (prev && prev.cutDigest === snapshot.cutDigest && prev.inputsDigest !== inputsDigest) return null;
  const pins = { scope, rosterDigest, inputsDigest, cutDigest: snapshot.cutDigest, previous: prev?.setDigest ?? null };
  if (mandate.current(structuredClone(pins)) !== true) return null;
  // Reconcile the owner's already-read roster once, including duplicate receipts.
  // No candidate may borrow another company's independent acceptance.
  const bilateral = mandate.bilateral;
  const research = new Map(roster.filter(r => r.family === "acquisition" && offered.has(r.id)).map(r => [r.origin, r.id]));
  let accepted: Map<string, string | null> | null | undefined;
  function receiptFor(unit: string) {
    if (!bilateral?.projection || !research.has(unit)) return null;
    if (accepted === null || !bilateral.roster.length || bilateral.roster.length > 4096) return undefined;
    if (accepted === undefined) {
      const read = bilateral.projection;
      const companies = new Map(read.artifacts.map(a => [a.artifactId, a.terms.companyId]));
      try {
        const result = reconcileOrigination(bilateral.roster, read, (...args) => {
          if (!research.has(args[0]) || research.get(args[0]) !== companies.get(args[1])) return null;
          const receipt = bilateral.acceptedByOwner(...args);
          return receipt && Date.parse(receipt.acceptedAt) <= snapshot.knowledgeAt ? receipt : null;
        });
        accepted = new Map(result.decisions.map(d => [d.unit, d.receipt]));
      } catch (error) {
        if (!(error instanceof OriginationRosterError)) throw error;
        // An unreconciled bilateral list cannot clear research or block billing.
        accepted = null;
        return undefined;
      }
    }
    return accepted.get(unit) ?? null;
  }
  const researchDigest = bilateral && research.size
    ? sha256({ roster: bilateral.roster, projection: bilateral.projection }) : null;
  // A shared current record may appear under multiple economic origins.
  // Reconcile the independently registered versions before reusing any
  // cached row. Neither member order nor a version string proves priority.
  // Do not let a denied or future observation affect a visible comparison.
  const bindings = new Map<string,string>(), disputed = new Set<string>();
  const identity = (f: DiscoveryFact) => sha256([f.ref.owner, f.ref.id, f.data.kind]);
  for (const item of roster) {
    const register = registers.get(item.id);
    signal.throwIfAborted();
    if (!offered.has(item.id) || !register?.complete || register.register === scope.principalId ||
        !unique(register.expected.map(pin => pin.kind))) continue;
    const facts = sources.get(item.id) ?? [];
    for (const pin of register.expected) {
      if (pin.ref.owner === register.register) continue;
      const key = sha256([pin.ref.owner,pin.ref.id,pin.kind]);
      const members = facts.filter(f=>f.data.kind===pin.kind);
      // An authorized register explicitly requires this certificate.
      // Missing, expired or mismatched coverage cannot be repaired by a
      // different member's cached copy. A later edition is not yet evidence.
      if (members.length && members.every(f=>f.knownAt>snapshot.knowledgeAt || f.effectiveAt>now)) continue;
      const matching = members.filter(f=>f.knownAt<=snapshot.knowledgeAt && f.effectiveAt<=now);
      const f = matching[0];
      if (matching.length!==1 || !f || f.expiresAt<=now || sha256(pin.ref)!==sha256(f.ref) ||
          pin.digest!==sha256({scope,fact:f})) {
        disputed.add(key);
        continue;
      }
      const version = sha256([f.ref, f.data]);
      if (bindings.has(key) && bindings.get(key) !== version) disputed.add(key);
      bindings.set(key,version);
    }
  }
  const prior = new Map(prev?.rows.map(row => [row.origin, row]));
  const rows: DiscoveryRow[] = [];
  const withdrawn: OpportunitySetV1["withdrawn"] = [];
  let used = 0, cursor: number | null = null;
  for (const origin of [...groups.keys()].sort(compare)) {
    signal.throwIfAborted();
    const members = groups.get(origin)!, old = prior.get(origin);
    const inputs = members.map(item => ({ item,
      rows: (sources.get(item.id) ?? []).filter(f => f.expiresAt <= now || !disputed.has(identity(f))), register: registers.get(item.id),
      checks: byMember.get(item.id) ?? [] }));
    const visible = inputs.map(v => v.rows.map(f => f.knownAt <= snapshot.knowledgeAt && f.effectiveAt <= now));
    const dependency = sha256({ scopeDigest, inputs, visible, ...(research.has(origin) && { researchDigest }) });
    // Never carry a prior acceptance across a changed source or a new right.
    // An unfinished group consumes its next review on resume, including aliases.
    const reusable = old && old.dependency === dependency && now < old.expiresAt && old.expiresAt <= horizon &&
      !old.explanations.some(e => e.reason === "review-budget" ||
        (e.acceptanceDigest && e.acceptanceDigest !== sha256(receiptFor(origin) ?? null)) ||
        (e.missing?.field === "independent-acceptance" && receiptFor(origin) !== null) ||
        (e.family === "acquisition" && prev?.cutDigest !== snapshot.cutDigest));
    let row: DiscoveryRow;
    if (reusable) row = structuredClone(old);
    else if (members.every(m => m.disposition !== "offered") || (used < cap && mandate.now() < horizon)) {
      if (members.some(m => m.disposition === "offered")) used++;
      const explanations = inputs.map(v => screen({ ...v, scope, now, knowledge: snapshot.knowledgeAt,
        horizon, bilateral, receiptFor }));
      row = priceOrigin(origin, scope, dependency, explanations, old);
    } else {
      cursor ??= rows.length;
      row = priceOrigin(origin, scope, dependency, members.map(m => ({ member: m.id, family: m.family, owner: m.owner,
        reason: m.disposition === "offered" ? "review-budget" : m.disposition,
        status: m.disposition === "offered" ? "unfinished" : m.disposition, evidence: [], expiresAt: horizon,
        missing: null, valueMinor: null, downsideMinor: null })), old);
    }
    rows.push(row);
    if (old?.status === "eligible" && old.revision !== row.revision)
      withdrawn.push({ revision: old.revision, pending: "cancel-dependent-only", attempted: "reconcile" });
  }
  const until = Math.min(...rows.map(r => r.expiresAt));
  signal.throwIfAborted();
  if (mandate.current(structuredClone(pins)) !== true) return null;
  const end = mandate.now();
  if (!Number.isSafeInteger(end) || end < now || end >= until) return null;
  // Replaying an identical completed observation must not charge or append twice.
  if (prev && prev.cutDigest === snapshot.cutDigest && sha256(prev.rows) === sha256(rows) && end < prev.nextWake)
    return immutable(structuredClone(prev));
  return sealDiscovery({ scopeDigest, rosterDigest, cutDigest: snapshot.cutDigest, inputsDigest,
    knowledgeAt: snapshot.knowledgeAt, rows, withdrawn,
    basis: { currency: scope.currency, scale: scope.scale, periodStart: scope.periodStart, periodEnd: scope.periodEnd },
    nextWake: cursor === null || cap === 0 ? until : end }, offered, cursor, until - end, cap - used);
}

type DiscoveryEvent = {
  producer: "discovery"; type: "opportunity-set.v1"; eventKey: string;
  predecessor: string | null; sourceRevision: number; observedAt: number;
  set: OpportunitySetV1; handoff: OpportunityHandoffV1;
};
type Progress = { revision: number; predecessor: string | null; latest: DiscoveryEvent | null };

/** Only server ports. The transaction owner must lock and revalidate the
 * Work, grant, active input, source and review heads before comparing and
 * appending. A change to any pin is a conflict, never a second attempt. */
export type DiscoveryOwners = {
  readMandateProgress(ctx: TenantContext, workId: string, signal: AbortSignal): Promise<Progress | null>;
  readOperatingCut(ctx: TenantContext, scope: Scope, asOf: number, signal: AbortSignal):
    Promise<{ cut: Cut; revision: number } | null>;
  readReviews(ctx: TenantContext, set: OpportunitySetV1, signal: AbortSignal): Promise<OpportunityReview[]>;
  appendMandateProgressTx(scope: Scope, expectedRevision: number, event: DiscoveryEvent,
    signal: AbortSignal): Promise<"applied" | "reused" | "conflict">;
};
const review = z.strictObject({ scopeDigest: digest, cutDigest: digest, revision: digest,
  reviewedAt: ms, expiresAt: ms, receipt: ref });

/** A native source wake or scheduled sweep is a hint only. Read the latest
 * authorized version, even following a redelivery or an ambiguous commit. */
export async function observeDiscoveryWake(ctx: TenantContext, mandate: Omit<Mandate, "previous">,
  owners: DiscoveryOwners, signal: AbortSignal): Promise<DiscoveryEvent | null> {
  signal.throwIfAborted();
  const parsed = binding.safeParse(mandate.scope);
  if (!parsed.success || ctx.role !== "owner" || ctx.userId !== ctx.employeeId ||
      ctx.tenantId !== parsed.data.tenantId || ctx.employeeId !== parsed.data.principalId ||
      ctx.authorityRevision !== parsed.data.rightsRevision) return null;
  const scope = parsed.data;
  const start = mandate.now();
  if (!ms.safeParse(start).success || start >= Math.min(scope.deadline, mandate.sweepAt)) return null;
  const progress = await owners.readMandateProgress(ctx, scope.workId, signal);
  signal.throwIfAborted();
  if (!progress || !Number.isSafeInteger(progress.revision) || progress.revision < 0) return null;
  const last = progress.latest;
  if (last) {
    const { eventKey, ...body } = last;
    if (sha256(body) !== eventKey || last.set.scopeDigest !== sha256(scope) || last.observedAt > start ||
        last.handoff.setDigest !== last.set.setDigest) return null;
  }
  const current = await owners.readOperatingCut(ctx, scope, start, signal);
  signal.throwIfAborted();
  if (!current || !Number.isSafeInteger(current.revision) || current.revision <= 0 ||
      (last && (current.revision < last.sourceRevision ||
        (current.revision === last.sourceRevision && current.cut.cutDigest !== last.set.cutDigest)))) return null;
  const set = discoverOpportunities(ctx, { ...mandate, previous: last?.set }, current.cut, signal);
  if (!set) return null;
  const checked = z.array(review).max(4096).safeParse(await owners.readReviews(ctx, set, signal));
  signal.throwIfAborted();
  if (!checked.success || mandate.current({ scope: structuredClone(scope), cutDigest: set.cutDigest,
    rosterDigest: set.rosterDigest, inputsDigest: set.inputsDigest, previous: last?.set.setDigest ?? null }) !== true) return null;
  const observedAt = mandate.now();
  if (!ms.safeParse(observedAt).success || observedAt < start || set.rows.some(r => observedAt >= r.expiresAt)) return null;
  const handoff = projectDiscovery(set, checked.data, observedAt, scope.principalId, last?.handoff);
  if (last && last.sourceRevision === current.revision && sha256(last.handoff) === sha256(handoff))
    return immutable(last);
  const body = { producer: "discovery", type: set.schema, predecessor: progress.predecessor,
    sourceRevision: current.revision, observedAt, set, handoff } as const;
  const event = immutable({ ...body, eventKey: sha256(body) });
  const outcome = await owners.appendMandateProgressTx(scope, progress.revision, event, signal);
  signal.throwIfAborted();
  return outcome === "applied" || outcome === "reused" ? event : null;
}
