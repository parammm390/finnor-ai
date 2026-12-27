import { assertAcquisitionBudget, informationActionFingerprint } from "../../epistemic-runtime/src/information-actions";
import { z } from "zod";
import { sha256 } from "@finnor/planning";
import { discoverOpportunities, type DiscoveryInput } from "./mandate-discovery";
import type { InformationAction, InformationObservation } from "../../epistemic-runtime/src/contracts";
import { serviceMarket, servicePolicies } from "../../epistemic-runtime/src/commercial-service";
import { completeNominationPolicies, examineObservation, nominationPolicies, proposedObservation, type InquiryScope } from "../../epistemic-runtime/src/commercial-inquiry";

const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
const money = z.string().regex(/^(0|[1-9][0-9]{0,29})$/);
const instant = z.iso.datetime({ precision: 3 });
const quote = z.object({
  // A restriction can rule out a request. No affirmative source field grants it.
  delayLoss: money.optional(),
  restrictions: z.array(z.enum(["seller-refused", "buyer-withheld", "disclosure-forbidden", "use-prohibited"])).max(4).optional(),
  id, expiresAt: instant, feeMinor: money, disclosureMinor: money, availableAt: instant,
});
const method = z.discriminatedUnion("kind", [
  quote.extend({ kind: z.literal("site"), position: z.int().min(0).max(254) }).strict(),
  quote.extend({ kind: z.literal("detail") }).strict(),
  quote.extend({ kind: z.literal("binary") }).strict(),
  quote.extend({ kind: z.literal("option"), exerciseBy: instant }).strict(),
  quote.extend({ kind: z.literal("substitute"), capacityId: id.optional() }).strict(),
]);

/** Private, conditional inputs. Source terms describe a negotiation space.
 * No wallet, consent, signature, outcome or acceptance may be loaded from it. */
export const commercialTerms = z.object({
  unit: id, currency: z.string().regex(/^[A-Z]{3}$/),
  commitBy: instant, fixedDue: instant, early: instant, late: instant,
  start: money, held: money, floor: money, dueNow: money,
  collection: z.object({ id, amount: money, irrevocable: z.boolean() }).strict(),
  minimumSurplus: money, lossLimit: money, spendingLimit: money, maxInquiryLoss: money,
  competingUse: z.object({ id, net: money, expiresAt: instant }).strict().optional(),
  // This is a supported shape, never an assertion that a roster is complete.
  roster: z.literal("complementary-one-inversion").optional(),
  service: serviceMarket.optional(),
  fullDelivery: z.literal(true).optional(),
  histories: z.array(z.string().regex(/^[01]{1,255}$/)).max(512),
  reliefAvailable: z.int().min(0).max(255), reliefUnitCost: money,
  methods: z.array(method).max(12),
  offers: z.array(z.object({
    id, kind: z.enum(["acquisition", "partnership", "license", "smaller"]),
    delivery: z.enum(["all", "select"]), price: money, displaced: money, expiresAt: instant,
    sellerMinimumNow: money.optional(), buyerMaximumNow: money.optional(),
    restrictions: z.array(z.enum(["buyer-consent-denied", "seller-withdrawn", "closing-condition"])).max(3).optional(),
    flexibility: z.object({
      reductions: z.array(money).min(1).max(8), premium: money,
      allowReceiptCondition: z.boolean(), reserveRegardless: z.boolean(),
    }).strict().optional(),
  }).strict()).min(1).max(8),
}).strict().superRefine((t, ctx) => {
  const ids = [...t.methods, ...t.offers].map(x => x.id);
  const whole = t.fullDelivery === true;
  if ((whole && (t.methods.length || t.roster || t.service || t.reliefAvailable || t.histories.length
        || t.offers.some(o => o.delivery !== "all"))) || (!whole && !t.histories.length)
    || new Set(ids).size !== ids.length || new Set(t.histories).size !== t.histories.length
    || t.histories.some(x => x.length !== t.histories[0]!.length)
    || (!t.roster && (t.reliefAvailable > 8 || t.histories.length > 128 || (t.histories[0]?.length ?? 0) > 8))
    || (t.service && (t.roster || t.methods.some(m => m.kind === "site")
      || t.offers.some(o => o.delivery !== "select") || t.reliefAvailable !== 0))
    || t.methods.some(m => m.kind === "site" && m.position >= t.histories[0]!.length)
    || !(t.commitBy < t.early && t.early < t.fixedDue && t.fixedDue < t.late)
    || t.offers.some(o => o.flexibility && (new Set(o.flexibility.reductions).size !== o.flexibility.reductions.length
      || o.flexibility.reductions.some(r => BigInt(r) <= 0n || BigInt(r) > BigInt(o.price))))) {
    ctx.addIssue({ code: "custom", message: "Ambiguous terms, dates or histories" });
  }
});

type Terms = z.infer<typeof commercialTerms>;
type Offer = Terms["offers"][number];
type Method = Terms["methods"][number];
type Payment = { now: bigint; deferred: bigint; trigger: "at-entry" | "fixed" | "on-collection"; reserve: boolean };
const min = (x: bigint, y: bigint) => x < y ? x : y;

function structures(t: Terms, offer: Offer) {
  const price = BigInt(offer.price);
  const payments: Payment[] = [{ now: price, deferred: 0n, trigger: "at-entry", reserve: false }];
  const f = offer.flexibility;
  if (f) for (const reduction of f.reductions) {
    const split = { now: price - BigInt(reduction), deferred: BigInt(reduction) + BigInt(f.premium) };
    payments.push({ ...split, trigger: "fixed", reserve: false });
    if (f.allowReceiptCondition && t.collection.irrevocable) {
      payments.push({ ...split, trigger: "on-collection", reserve: f.reserveRegardless });
    }
  }
  return payments;
}

/** Exact minor units in one currency. No netting of a later receipt against
 * an earlier debit. A contingent debt survives the no-collection history. */
function stress(t: Terms, offer: Offer, p: Payment, fee: bigint, otherCost: bigint, disclosure: bigint) {
  const start = BigInt(t.start) - BigInt(t.held) - BigInt(t.dueNow);
  const floor = BigInt(t.floor), contingent = p.trigger === "on-collection";
  const paid = p.now + fee + otherCost;
  const carry = p.reserve ? p.deferred : 0n;
  const histories = (["early", "late", "absent"] as const).map(collection => {
    let cash = start - paid - carry;
    const points = [{ at: "entry", balance: String(cash) }];
    for (const at of ["early", "fixedDue", "late"] as const) {
      if (collection === at) {
        cash += BigInt(t.collection.amount);
        if (contingent) cash -= p.deferred - carry;
      }
      if (at === "fixedDue" && !contingent) cash -= p.deferred;
      points.push({ at: t[at], balance: String(cash) });
    }
    const minimum = points.reduce((a, b) => BigInt(b.balance) < BigInt(a.balance) ? b : a);
    const open = contingent && collection === "absent" ? p.deferred : 0n;
    const proceeds = collection === "absent" ? 0n : BigInt(t.collection.amount);
    const surplus = proceeds - paid - p.deferred + open - BigInt(offer.displaced) - disclosure;
    return { collection, points, minimum, surplus: String(surplus), outstanding: String(open),
      breach: points.find(x => BigInt(x.balance) < floor) ?? null };
  });
  const worst = histories.reduce((a, b) => BigInt(b.minimum.balance) < BigInt(a.minimum.balance) ? b : a);
  const constraints = {
    liquidity: BigInt(worst.minimum.balance) - floor,
    funding: BigInt(t.spendingLimit) - paid - p.deferred,
    return: BigInt(histories[0]!.surplus) - BigInt(t.minimumSurplus),
    loss: BigInt(histories[2]!.surplus) + BigInt(t.lossLimit),
    ...(offer.buyerMaximumNow !== undefined ? { buyer: BigInt(offer.buyerMaximumNow) - paid } : {}),
    ...(t.competingUse ? { displacement: BigInt(histories[0]!.surplus) - BigInt(t.competingUse.net) - 1n } : {}),
  };
  const room = Object.values(constraints).reduce(min);
  const binding = Object.entries(constraints).filter(([, value]) => value === room).map(([reason]) => reason);
  const failure = Object.entries(constraints).filter(([, value]) => value < 0n).map(([reason]) => reason);
  return {
    binding, headroom: String(room),
    trigger: p.trigger, triggerRef: contingent ? t.collection.id : p.trigger === "fixed" ? t.fixedDue : null,
    dueNow: String(p.now), deferred: String(p.deferred), reserved: String(carry),
    histories, worst: { collection: worst.collection, ...worst.minimum },
    defeatingFuture: histories.find(h => h.breach) ?? (constraints.loss < 0n ? histories[2] : room < 0n ? histories[0] : null),
    failure, maxUpfrontPrice: room + p.now < 0n ? null : String(room + p.now),
    maxFee: room + fee < 0n ? null : String(room + fee),
    surplus: histories[0]!.surplus,
  };
}

type Scope = InquiryScope & { rightsRevision: string; observationFor?: string };
function observationSubject(input: DiscoveryInput) {
  const { workInputId, entityId, grant, mandateRevision, requiredOrigin, periodStart, periodEnd,
    commercialUnit, currency, scale } = input.mandate.scope;
  return sha256({ workInputId, entityId, grant, mandateRevision, requiredOrigin, periodStart, periodEnd,
    commercialUnit, currency, scale });
}
type Inquiry = {
  method: string; action: InformationAction | null; cut: string; latest: number;
  required: readonly string[];
};
/** Owner ports are code dependencies. No evidence, permissions or callbacks
 * are deserialized from a workbook. Missing ports leave conditional gaps. */
export type CommercialOwners = {
  /** Only the owner of the bound Work may attach an operating observation. */
  observation?: DiscoveryInput;
  current: (scope: Scope) => boolean;
  inquire: (request: Inquiry) => {
    authorizationRefs: string[];
    observation?: InformationObservation;
    independentlyVerified: boolean;
  } | null;
  // Only the owner of the original attempt can price a charge no longer
  // present on this source cut. Values are additional to the opening ledger.
  priorCharge?: (scope: Scope, fingerprint: string) => {
    fingerprint: string; workId: string; tenantId: string; currency: string; fee: string; disclosure: string; delayLoss: string;
  } | null;
  boundTerm: (digest: string, through: number) => string | null;
};

type Nomination = ReturnType<typeof nominationPolicies>["none"][number];
type Service = ReturnType<typeof servicePolicies>["none"][number];
type Branch = Service | Nomination;
function derivePolicies(t: Terms) {
  if (t.fullDelivery) return { none: [], raw: [], full: [], binary: [], rows: null };
  if (t.service) return { ...servicePolicies(t.service, t.histories, t.commitBy,
    new Set(t.methods.flatMap(m => m.kind === "substitute" && m.capacityId ? [m.capacityId] : []))), raw: [] };
  const sites = t.methods.flatMap(m => m.kind === "site" ? [m.position] : []);
  const policy = t.roster ? completeNominationPolicies(t.histories, sites) : nominationPolicies(t.histories);
  const full = [...t.histories].sort().map((free, answer) => ({
    free, answer, members: [free], assignEarly: free.replace(/[01]/g, x => x === "0" ? "1" : "0"),
    worst: free, relief: 0,
  }));
  return { ...policy, full, rows: null };
}

function delivery(t: Terms, context: Scope, plans: ReturnType<typeof derivePolicies>,
  channel: Method | null, owners?: CommercialOwners) {
  const { now } = context;
  const cutoff = Math.min(Date.parse(t.commitBy), Date.parse(context.budget.deadline));
  const common = { method: channel?.id ?? null, mechanism: channel?.kind ?? "none",
    fee: channel?.feeMinor ?? "0", disclosure: channel?.disclosureMinor ?? "0", delayLoss: channel?.delayLoss ?? "0" };
  const fallback = { branches: plans.none as Branch[], reserve: t.fullDelivery ? 0 : plans.none[0]!.relief };
  const base = { ...common, ...fallback, cutoff, state: "unobserved", gaps: [] as string[],
    action: null as InformationAction | null, evidence: [] as string[], observedAt: null as string | null,
    selectedAnswer: null as number | null };
  if (!channel) return base;
  const available = Date.parse(channel.availableAt), expiry = Date.parse(channel.expiresAt);
  const option = channel.kind === "option", substitute = channel.kind === "substitute";
  const latest = Math.min(expiry, cutoff);
  if (channel.restrictions?.length) return { ...base, state: "restricted", gaps: channel.restrictions };
  let branches: Branch[] = channel.kind === "site" ? plans.raw[channel.position]!
    : option || channel.kind === "detail" ? plans.full : plans.binary;
  if (substitute && plans.rows) {
    const id = channel.capacityId;
    const source = t.service!.capacity.find(c => c.id === id)?.source;
    if (!id || !source || !plans.rows.every(r => r.moves.includes(id))) {
      return { ...base, state: "non-equivalent", gaps: ["accepted-equivalence"] };
    }
    branches = [{ answer: 0, members: plans.rows.map(r => r.history), relief: 0, fulfilment: id, source, conflict: [] }];
  }
  const question = channel.kind === "site" ? "site:" + channel.position
    : channel.kind === "detail" ? "index-in-sorted-admitted-roster"
    : t.roster && "free" in branches[0]! ? "0-if-within-one-change-else-1:" + branches[0].free
    : "0-if-member-else-1:" + branches[0]!.members.join(",");
  const action = option || substitute ? null : proposedObservation(context, channel.id, question, Math.max(0, available - now));
  const required = option ? ["enforceable-later-choice", "timely-exact-nomination"]
    : substitute ? ["accepted-equivalence", "reserved-delivery"] : ["release", "recipient-use", "observable-action"];
  const request = { method: channel.id, cut: context.basis, latest, action, required };
  const result = { ...base, action, cutoff: latest, availableAt: channel.availableAt,
    expiresAt: channel.expiresAt, exerciseBy: option ? channel.exerciseBy : null };
  if (now >= latest || (option && (now >= Date.parse(channel.exerciseBy)
      || t.service?.capacity.some(c => branches.some(b => "fulfilment" in b && b.fulfilment === c.id) && c.at < channel.exerciseBy))) || expiry < Date.parse(t.commitBy)
      || (option ? available >= Date.parse(channel.exerciseBy) || Date.parse(channel.exerciseBy) > expiry
        || Date.parse(channel.exerciseBy) > Date.parse(context.budget.deadline)
        || Date.parse(channel.exerciseBy) > Date.parse(t.early) : available >= latest)) {
    return { ...result, state: "late", gaps: ["timing"] };
  }
  const receipt = owners?.inquire(request);
  if (owners && (!receipt?.authorizationRefs.length || receipt.authorizationRefs.some(ref => !ref.trim())
      || new Set(receipt.authorizationRefs).size !== receipt.authorizationRefs.length)) {
    return { ...result, action: null, state: "denied", gaps: ["permission"] };
  }
  if (!action) {
    const firm = receipt?.independentlyVerified && (option || available <= now);
    return { ...result, branches: option || plans.rows ? branches : [], reserve: 0, state: firm ? "right-held" : "conditional",
      evidence: firm ? receipt.authorizationRefs : [], gaps: firm ? [] : required };
  }
  if (receipt) {
    const answer = examineObservation(context, action, latest, branches.map(b => b.answer),
      receipt.authorizationRefs, available, receipt.observation);
    if (answer.state === "observed" && receipt.independentlyVerified && available <= now) {
      const selected = branches.find(b => b.answer === answer.answer)!;
      return { ...result, state: answer.state, branches: [selected], reserve: selected.relief,
        selectedAnswer: selected.answer, evidence: [...receipt.authorizationRefs, answer.evidenceId],
        observedAt: answer.observedAt, validUntil: answer.validUntil };
    }
    if (answer.state !== "pending") {
      return { ...result, state: answer.state === "observed" ? "unverified" : answer.state, gaps: ["no-usable-answer"] };
    }
  }
  return { ...result, state: "conditional", branches, reserve: Math.max(...branches.map(b => b.relief)),
    gaps: receipt ? ["verified-answer"] : [...required, "verified-answer"] };
}

/** Recompute from the current cut after every interruption. No candidate,
 * receipt or selected branch is carried from a prior cut. The output cannot
 * reserve, authorize, approach, approve, send, or close anything. */
export function proposeCommercialChoices(raw: unknown, scope: Scope, owners?: CommercialOwners) {
  const parsed = commercialTerms.safeParse(raw);
  const hold = (reason: string) => ({ status: "hold" as const, reason, authorityGranted: false as const });
  if (!parsed.success) return hold("unsupported-or-contradictory-terms");
  const t = parsed.data;
  const { usage, budget } = scope;
  try { assertAcquisitionBudget(budget); } catch { return hold("invalid-budget"); }
  if (![usage.actions, usage.userInterruptions, usage.latencyMs, usage.costUnits].every(x => Number.isSafeInteger(x) && x >= 0)
      || !Array.isArray(usage.selectedActionFingerprints)
      || usage.selectedActionFingerprints.some(f => typeof f !== "string" || !/^[0-9a-f]{64}$/.test(f))
      || new Set(usage.selectedActionFingerprints).size !== usage.actions
      || usage.actions !== usage.selectedActionFingerprints.length || usage.actions > budget.maxActions
      || usage.latencyMs > budget.maxLatencyMs || usage.userInterruptions > budget.maxUserInterruptions
      || usage.costUnits > budget.maxCostUnits) return hold("invalid-usage");
  if (!Number.isSafeInteger(scope.now) || !scope.purpose || !scope.basis || !scope.rightsRevision
      || !scope.scope.tenantId || !scope.scope.principalId || !scope.scope.workId || !scope.scope.decisionId
      || !(scope.now < Math.min(Date.parse(t.commitBy), Date.parse(scope.budget.deadline)))) return hold("scope-or-deadline");
  if (owners && !owners.current(scope)) return hold("source-or-consent-changed");
  const observation = owners?.observation;
  if (scope.observationFor !== undefined && (!observation || scope.observationFor !== observationSubject(observation)))
    return hold("source-or-consent-changed");
  // Count the complete denominator before invoking even the first inquiry.
  const total = t.offers.reduce((n, o) => n + structures(t, o).length * (o.delivery === "all" ? 1 : t.methods.length + 1), 0);
  const limit = 256;
  let discovery = null;
  if (observation) {
    const { ctx, mandate, cut, signal } = observation;
    const s = mandate.scope;
    if (s.tenantId !== scope.scope.tenantId || s.principalId !== scope.scope.principalId ||
        s.workId !== scope.scope.workId || s.decisionId !== scope.scope.decisionId ||
        s.commercialUnit !== t.unit || s.currency !== t.currency || s.purpose !== scope.purpose ||
        s.source !== scope.basis || String(s.rightsRevision) !== scope.rightsRevision ||
        s.deadline !== Date.parse(budget.deadline) || mandate.now() < scope.now)
      return hold("source-or-consent-changed");
    discovery = discoverOpportunities(ctx, mandate, cut, signal);
    if (!discovery || !owners.current(scope) || !(mandate.now() < Date.parse(t.commitBy)))
      return hold("source-or-consent-changed");
  }
  if (total > limit) return { ...hold("alternative-limit"), ...(discovery && { discovery }),
    coverage: { total, examined: 0, unresolved: total, limit, resume: "recheck-complete-book" as const } };
  if (discovery && (discovery.coverage.cursor !== null ||
      !discovery.rows.some(r => r.origin === observation?.mandate.scope.requiredOrigin && r.status === "eligible")))
    return { ...hold("discovery-unresolved"), discovery };
  const basis = sha256({ source: scope.basis, terms: t, scope: scope.scope, purpose: scope.purpose,
    ...(discovery && { opportunitySet: discovery.setDigest }),
    rights: scope.rightsRevision, deadline: scope.budget.deadline });
  const context = { ...scope, basis };
  let plans: ReturnType<typeof derivePolicies>;
  try { plans = derivePolicies(t); }
  catch (error) {
    if (error instanceof RangeError) return hold("unsupported-or-incomplete-roster");
    throw error;
  }
  if (t.competingUse && Date.parse(t.competingUse.expiresAt) < Date.parse(t.commitBy)) return hold("unconfirmed-competing-use");
  const none = delivery(t, context, plans, null);
  const methods = t.methods.map(m => delivery(t, context, plans, m, owners));
  // An already charged unsuccessful request consumes money and privacy
  // even if the next move is to acquire an option or use a different source.
  const attempts = methods.filter(m => m.action &&
    usage.selectedActionFingerprints.includes(informationActionFingerprint(m.action)));
  let previousFees = 0n, previousLoss = 0n, unpriced = 0;
  for (const fingerprint of usage.selectedActionFingerprints) {
    if (attempts.some(m => informationActionFingerprint(m.action!) === fingerprint)) continue;
    const charge = owners?.priorCharge?.(scope, fingerprint);
    if (!charge || charge.fingerprint !== fingerprint || charge.workId !== scope.scope.workId
        || charge.tenantId !== scope.scope.tenantId || charge.currency !== t.currency
        || ![charge.fee, charge.disclosure, charge.delayLoss].every(x => money.safeParse(x).success)) {
      unpriced++;
      continue;
    }
    previousFees += BigInt(charge.fee);
    previousLoss += BigInt(charge.disclosure) + BigInt(charge.delayLoss);
  }
  const sunk = attempts.reduce((sum,m) => sum + BigInt(m.fee) + BigInt(m.disclosure) + BigInt(m.delayLoss),
    previousFees + previousLoss);
  const alternatives = t.offers.flatMap(offer => {
    const choices = offer.delivery === "all" ? [{ ...none, reserve: 0, branches: [] }] : [none, ...methods];
    return choices.flatMap(choice => structures(t, offer).map(payment => {
      const prior = attempts.filter(m => m.method !== choice.method);
      const paid = prior.reduce((sum,m) => sum + BigInt(m.fee), previousFees);
      const priorLoss = prior.reduce((sum,m) => sum + BigInt(m.disclosure) + BigInt(m.delayLoss), previousLoss);
      const fee = BigInt(choice.fee), disclosure = BigInt(choice.disclosure) + BigInt(choice.delayLoss) + priorLoss;
      const cost = stress(t, offer, payment, fee, paid + BigInt(choice.reserve) * BigInt(t.reliefUnitCost), disclosure);
      const latest = Math.min(choice.cutoff, Date.parse(offer.expiresAt));
      const key = sha256({ basis, offer: offer.id, method: choice.method, now: cost.dueNow,
        deferred: cost.deferred, trigger: cost.trigger, triggerRef: cost.triggerRef });
      const reasons = [...cost.failure, ...(offer.restrictions ?? [])];
      if (payment.trigger === "on-collection" && payment.deferred > BigInt(t.collection.amount))
        reasons.push("unfunded-condition");
      if (unpriced) reasons.push("unresolved-prior-charge");
      const unserved = choice.branches.find(b => "fulfilment" in b && !b.fulfilment);
      if (unserved) reasons.push("no-common-service");
      if (payment.now < BigInt(offer.sellerMinimumNow ?? "0")) reasons.push("seller-minimum");
      if (choice.reserve > t.reliefAvailable) reasons.push("relief");
      if (scope.now >= latest || offer.expiresAt < t.commitBy) reasons.push("expiry");
      if (choice.method && !["conditional", "observed", "right-held"].includes(choice.state)) reasons.push(choice.state);
      const lossRoom = BigInt(t.maxInquiryLoss) - disclosure - paid;
      if ((choice.method || sunk > 0n) && fee > lossRoom) reasons.push("refusal-loss");
      const exercise = "exerciseBy" in choice && typeof choice.exerciseBy === "string" ? Date.parse(choice.exerciseBy) : 0;
      const through = Math.max(Date.parse(t.commitBy), exercise);
      if (Date.parse(offer.expiresAt) < through) reasons.push("right-expires-before-exercise");
      const term = reasons.length ? null : owners?.boundTerm(key, through);
      const bound = term?.trim() && !choice.evidence.includes(term) ? term : null;
      const feeLimit = cost.maxFee === null ? -1n : choice.method ? min(lossRoom, BigInt(cost.maxFee)) : BigInt(cost.maxFee);
      const obstruction = unserved && "conflict" in unserved ? unserved.conflict : null;
      const collision = choice.branches.find(b => "worst" in b && b.relief > t.reliefAvailable);
      return { ...cost, obstruction, collision: collision && "worst" in collision ? collision.worst : null,
        delayLoss: choice.delayLoss, disclosure: choice.disclosure,
        maxFee: feeLimit < 0n ? null : String(feeLimit), key, kind: offer.kind, offer: offer.id,
        latest, method: choice.method, reserve: choice.reserve, fee: choice.fee, displaced: offer.displaced,
        reasons, termRef: bound, conditional: !bound || choice.gaps.length > 0,
        missingRights: [...choice.gaps, ...(!bound ? ["binding-supplier-term"] : []),
          "funding-reservation", "fresh-vote", "destination-acceptance"],
        onRefusalOrSilence: { move: "decline", cost: String(paid + fee + disclosure), retainPriorHold: t.held } };
    }));
  });
  const feasible = alternatives.filter(a => !a.reasons.length);
  feasible.sort((a, b) => {
    if (a.conditional !== b.conditional) return a.conditional ? 1 : -1;
    const diff = BigInt(b.surplus) - BigInt(a.surplus);
    if (diff) return diff > 0n ? 1 : -1;
    return a.missingRights.length - b.missingRights.length || a.reserve - b.reserve || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  });
  if (owners && !owners.current(scope)) return hold("source-or-consent-changed");
  if (observation && discovery) {
    observation.signal.throwIfAborted();
    if (sha256(observation.mandate.scope) !== discovery.scopeDigest ||
        observation.mandate.current({ scope: structuredClone(observation.mandate.scope), rosterDigest: discovery.rosterDigest,
          cutDigest: discovery.cutDigest, inputsDigest: discovery.inputsDigest,
          previous: observation.mandate.previous?.setDigest ?? null }) !== true) return hold("source-or-consent-changed");
    const at = observation.mandate.now();
    if (!Number.isSafeInteger(at) || at < scope.now || at >= Math.min(Date.parse(t.commitBy), discovery.nextWake))
      return hold("source-or-consent-changed");
  }
  const choice = feasible[0] ?? null;
  const missing = (["acquisition", "partnership", "license", "smaller"] as const)
    .filter(kind => !t.offers.some(o => o.kind === kind));
  const fields = ["offer", "method", "trigger", "dueNow", "deferred", "reserve", "fee"] as const;
  const distance = (a: typeof alternatives[number]) => fields.filter(k => a[k] !== choice?.[k]).length;
  const nearest = alternatives.filter(a => a.reasons.length).sort((a,b) =>
    distance(a) - distance(b) || a.reasons.length - b.reasons.length || a.key.localeCompare(b.key))[0];
  const explain = (a: typeof alternatives[number]) => ({
    key: a.key, offer: a.offer, trigger: a.trigger, method: a.method,
    reasons: a.reasons, future: a.defeatingFuture ?? a.obstruction ?? a.collision ?? a.reasons,
    balance: a.worst, shortfall: BigInt(a.headroom) < 0n ? String(-BigInt(a.headroom)) : "0",
  });
  const initial = alternatives.filter(a => a.method === null && a.trigger === "at-entry");
  const selected = methods.find(m => m.method === choice?.method);
  const untilExclusive = Math.min(Date.parse(t.commitBy), Date.parse(budget.deadline),
    discovery?.nextWake ?? Infinity,
    selected && "validUntil" in selected ? selected.validUntil : Infinity,
    selected && "exerciseBy" in selected && selected.exerciseBy ? Date.parse(selected.exerciseBy) : Infinity);
  const recommendation = unpriced ? "hold" : !choice ? "walk" : selected?.mechanism === "option" ? "wait"
    : choice.trigger !== "at-entry" || choice.kind !== "acquisition" ? "restructure"
    : choice.conditional ? "negotiate" : "pursue";
  return { status: "proposal" as const, authorityGranted: false as const, basis, unit: t.unit,
    currency: t.currency, deadline: scope.budget.deadline, asOf: scope.now,
    coverage: { total, examined: alternatives.length, unresolved: 0, limit }, ...(discovery && { discovery }),
    assumptions: { terms: t, source: scope.basis, purpose: scope.purpose, rightsRevision: scope.rightsRevision,
      ...(observation && { observationFor: observationSubject(observation) }),
      scope: scope.scope, usage: scope.usage, budget: scope.budget },
    comparison: {
      recommendation, permittedAction: "internal-review-only", untilExclusive,
      winningFact: choice ? { offer: choice.offer, method: choice.method, trigger: choice.trigger,
        dueNow: choice.dueNow, deferred: choice.deferred, worst: choice.worst,
        surplus: choice.surplus, displaced: choice.displaced, termRef: choice.termRef,
        observation: selected?.evidence ?? [], conditional: choice.conditional } : null,
      reverseIf: choice ? { upfrontAbove: choice.maxUpfrontPrice, feeAbove: choice.maxFee,
        rightsRequired: choice.missingRights, onWithdrawal: "recompute-or-decline" }
        : { resolve: nearest?.reasons, shortfall: nearest ? explain(nearest).shortfall : null },
      initial: initial.map(explain), binding: choice?.binding ?? null,
      nearestFailure: nearest ? explain(nearest) : null,
      competingUse: t.competingUse ?? null, admissibleForReview: Boolean(choice),
      maximumNow: choice?.maxUpfrontPrice ?? null, maximumFee: choice?.maxFee ?? null,
      proposedQuestion: selected?.action?.requiredInput.query.question ?? null,
    },
    proposal: choice?.key ?? null, methods: [none, ...methods], alternatives, missing,
    charges: { priorInquiryLoss: unpriced ? null : String(sunk), recordedAttempts: usage.actions, matchedCurrentCut: attempts.length, unpriced },
    fallback: { decline: { newExposure: "0", priorHold: t.held, priorInquiryLoss: unpriced ? null : String(sunk) },
      delay: { untilExclusive: new Date(untilExclusive).toISOString(), continuingAvailability: "unconfirmed", onExpiry: "decline" } } };
}

/** Compare the old structure, not its old vote or authority. A lost option
 * must not be described as merely repriced under a reused offer name. */
export function compareCommercialRevision(previous: Terms, previousBasis: string,
  current: ReturnType<typeof proposeCommercialChoices>, decisionAt: number) {
  if (current.status !== "proposal" || previous.unit !== current.unit || previous.currency !== current.currency
    || decisionAt > current.asOf) return null;
  const old = proposeCommercialChoices(previous, { ...current.assumptions, basis: previousBasis, now: decisionAt });
  if (old.status !== "proposal") return null;
  const incumbent = old.alternatives.find(a => a.key === old.proposal);
  const revised = current.alternatives.find(a => a.key === current.proposal);
  const method = (t: Terms) => t.methods.find(m => m.id === incumbent?.method) ?? null;
  const successor = incumbent && current.alternatives.find(a => a.offer === incumbent.offer && a.kind === incumbent.kind
    && a.method === incumbent.method && sha256(method(previous)) === sha256(method(current.assumptions.terms))
    && a.trigger === incumbent.trigger && a.triggerRef === incumbent.triggerRef && a.dueNow === incumbent.dueNow
    && a.deferred === incumbent.deferred && a.reserved === incumbent.reserved);
  return {
    historicalOnly: true, previousVoteApplies: false, previousBasis, originalDue: previous.dueNow,
    currentDue: current.assumptions.terms.dueNow, incumbent: incumbent?.key ?? null, revised: revised?.key ?? null,
    before: incumbent?.worst ?? null, after: successor?.worst ?? null,
    rejectedBy: incumbent ? successor?.reasons ?? ["not-offered"] : old.comparison.nearestFailure?.reasons,
    reopened: !incumbent && !!revised && sha256(previous) !== sha256(current.assumptions.terms),
  };
}

/** A continuation reads the previous owner's persisted attempt, never an
 * annex-supplied balance. A replacement source or consent can change the
 * question but cannot buy more time or erase an unsuccessful observation.
 * A resume may not transfer employees or change purpose. Hand off separately. */
export function resumeCommercialChoices(
  raw: unknown, scope: Scope, owners: CommercialOwners,
  loadPrevious: (workId: string) => Readonly<Scope> | null,
) {
  const previous = loadPrevious(scope.scope.workId);
  if (!previous || previous.scope.tenantId !== scope.scope.tenantId
      || previous.scope.principalId !== scope.scope.principalId || previous.scope.workId !== scope.scope.workId
      || previous.purpose !== scope.purpose || !(previous.now <= scope.now)
      || previous.budget.deadline !== scope.budget.deadline
      || scope.budget.maxActions > previous.budget.maxActions || scope.budget.maxCostUnits > previous.budget.maxCostUnits
      || scope.budget.maxLatencyMs > previous.budget.maxLatencyMs
      || scope.budget.maxUserInterruptions > previous.budget.maxUserInterruptions
      || previous.usage.actions !== previous.usage.selectedActionFingerprints.length
      || previous.usage.selectedActionFingerprints.some((fingerprint,i) => fingerprint !== scope.usage.selectedActionFingerprints[i])
      || previous.usage.latencyMs > scope.usage.latencyMs || previous.usage.costUnits > scope.usage.costUnits
      || previous.usage.userInterruptions > scope.usage.userInterruptions) {
    return { status: "hold" as const, reason: "incompatible-continuation", authorityGranted: false as const };
  }
  if (previous.observationFor !== undefined && previous.observationFor !== scope.observationFor) {
    if (scope.observationFor !== undefined)
      return { status: "hold" as const, reason: "incompatible-continuation", authorityGranted: false as const };
    scope = { ...scope, observationFor: previous.observationFor };
  }
  return proposeCommercialChoices(raw, scope, owners);
}
