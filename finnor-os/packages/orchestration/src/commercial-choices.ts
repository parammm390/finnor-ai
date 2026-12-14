import { assertAcquisitionBudget } from "../../epistemic-runtime/src/information-actions";
import { z } from "zod";
import { sha256 } from "@finnor/planning";
import type { InformationAction, InformationObservation } from "../../epistemic-runtime/src/contracts";
import { examineObservation, nominationPolicies, proposedObservation, type InquiryScope } from "../../epistemic-runtime/src/commercial-inquiry";

const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
const money = z.string().regex(/^(0|[1-9][0-9]{0,29})$/);
const instant = z.iso.datetime({ precision: 3 });
const quote = z.object({
  id, expiresAt: instant, feeMinor: money, disclosureMinor: money, availableAt: instant,
});
const method = z.discriminatedUnion("kind", [
  quote.extend({ kind: z.literal("site"), position: z.int().min(0).max(7) }).strict(),
  quote.extend({ kind: z.literal("binary") }).strict(),
  quote.extend({ kind: z.literal("option"), exerciseBy: instant }).strict(),
  quote.extend({ kind: z.literal("substitute") }).strict(),
]);

/** Private, conditional inputs. Source terms describe a negotiation space.
 * No wallet, consent, signature, outcome or acceptance may be loaded from it. */
export const commercialTerms = z.object({
  unit: id, currency: z.string().regex(/^[A-Z]{3}$/),
  commitBy: instant, fixedDue: instant, early: instant, late: instant,
  start: money, held: money, floor: money, dueNow: money,
  collection: z.object({ id, amount: money, irrevocable: z.boolean() }).strict(),
  minimumSurplus: money, lossLimit: money, spendingLimit: money, maxInquiryLoss: money,
  histories: z.array(z.string().regex(/^[01]{1,8}$/)).min(1).max(128),
  reliefAvailable: z.int().min(0).max(8), reliefUnitCost: money,
  methods: z.array(method).max(12),
  offers: z.array(z.object({
    id, kind: z.enum(["acquisition", "partnership", "license", "smaller"]),
    delivery: z.enum(["all", "select"]), price: money, displaced: money, expiresAt: instant,
    flexibility: z.object({
      reductions: z.array(money).min(1).max(8), premium: money,
      allowReceiptCondition: z.boolean(), reserveRegardless: z.boolean(),
    }).strict().optional(),
  }).strict()).min(1).max(8),
}).strict().superRefine((t, ctx) => {
  const ids = [...t.methods, ...t.offers].map(x => x.id);
  if (new Set(ids).size !== ids.length || new Set(t.histories).size !== t.histories.length
    || t.histories.some(x => x.length !== t.histories[0]!.length)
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
  };
  const room = Object.values(constraints).reduce(min);
  const failure = Object.entries(constraints).filter(([, value]) => value < 0n).map(([reason]) => reason);
  return {
    trigger: p.trigger, triggerRef: contingent ? t.collection.id : p.trigger === "fixed" ? t.fixedDue : null,
    dueNow: String(p.now), deferred: String(p.deferred), reserved: String(carry),
    histories, worst: { collection: worst.collection, ...worst.minimum },
    defeatingFuture: histories.find(h => h.breach) ?? (constraints.loss < 0n ? histories[2] : constraints.return < 0n || constraints.funding < 0n ? histories[0] : null),
    failure, maxUpfrontPrice: room + p.now < 0n ? null : String(room + p.now),
    maxFee: room + fee < 0n ? null : String(room + fee),
    surplus: histories[0]!.surplus,
  };
}

type Scope = InquiryScope & { rightsRevision: string };
type Inquiry = {
  method: string; action: InformationAction | null; cut: string; latest: number;
  required: readonly string[];
};
/** Owner ports are code dependencies. No evidence, permissions or callbacks
 * are deserialized from a workbook. Missing ports leave conditional gaps. */
export type CommercialOwners = {
  current: (scope: Scope) => boolean;
  inquire: (request: Inquiry) => {
    authorizationRefs: string[];
    observation?: InformationObservation;
    independentlyVerified: boolean;
  } | null;
  boundTerm: (digest: string, through: number) => string | null;
};

function delivery(t: Terms, context: Scope, plans: ReturnType<typeof nominationPolicies>,
  channel: Method | null, owners?: CommercialOwners) {
  const { now } = context;
  const cutoff = Math.min(Date.parse(t.commitBy), Date.parse(context.budget.deadline));
  const common = { method: channel?.id ?? null, mechanism: channel?.kind ?? "none",
    fee: channel?.feeMinor ?? "0", disclosure: channel?.disclosureMinor ?? "0" };
  const fallback = { branches: plans.none, reserve: plans.none[0]!.relief };
  const base = { ...common, ...fallback, cutoff, state: "unobserved", gaps: [] as string[],
    action: null as InformationAction | null, evidence: [] as string[], observedAt: null as string | null,
    selectedAnswer: null as number | null };
  if (!channel) return base;
  const available = Date.parse(channel.availableAt), expiry = Date.parse(channel.expiresAt);
  const option = channel.kind === "option", substitute = channel.kind === "substitute";
  const latest = Math.min(expiry, cutoff);
  const branches = channel.kind === "site" ? plans.raw[channel.position]! : plans.binary;
  const question = channel.kind === "site" ? "site:" + channel.position
    : "0-if-member-else-1:" + branches[0]!.members.join(",");
  const action = option || substitute ? null : proposedObservation(context, channel.id, question, Math.max(0, available - now));
  const required = option ? ["enforceable-later-choice", "timely-exact-nomination"]
    : substitute ? ["accepted-equivalence", "reserved-delivery"] : ["release", "recipient-use", "observable-action"];
  const request = { method: channel.id, cut: context.basis, latest, action, required };
  const result = { ...base, action, cutoff: latest, availableAt: channel.availableAt,
    expiresAt: channel.expiresAt, exerciseBy: option ? channel.exerciseBy : null };
  if (now >= latest || expiry < Date.parse(t.commitBy)
      || (option ? available >= Date.parse(channel.exerciseBy) || Date.parse(channel.exerciseBy) > expiry
        || Date.parse(channel.exerciseBy) > Date.parse(context.budget.deadline)
        || Date.parse(channel.exerciseBy) > Date.parse(t.early) : available >= latest)) {
    return { ...result, state: "late", gaps: ["timing"] };
  }
  const receipt = owners?.inquire(request);
  if (owners && (!receipt?.authorizationRefs.length || receipt.authorizationRefs.some(ref => !ref.trim()))) {
    return { ...result, action: null, state: "denied", gaps: ["permission"] };
  }
  if (!action) {
    const firm = receipt?.independentlyVerified && (option || available <= now);
    return { ...result, branches: [], reserve: 0, state: firm ? "right-held" : "conditional",
      evidence: firm ? receipt.authorizationRefs : [], gaps: firm ? [] : required };
  }
  if (receipt) {
    const answer = examineObservation(context, action, latest, branches.map(b => b.answer),
      receipt.authorizationRefs, available, receipt.observation);
    if (answer.state === "observed" && receipt.independentlyVerified && available <= now) {
      const selected = branches.find(b => b.answer === answer.answer)!;
      return { ...result, state: answer.state, branches: [selected], reserve: selected.relief,
        selectedAnswer: selected.answer, evidence: [...receipt.authorizationRefs, answer.evidenceId],
        observedAt: answer.observedAt };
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
  if (![usage.actions, usage.userInterruptions, usage.latencyMs, usage.costUnits].every(x => Number.isFinite(x) && x >= 0)
      || !Array.isArray(usage.selectedActionFingerprints)
      || usage.selectedActionFingerprints.some(f => !/^[0-9a-f]{64}$/.test(f))
      || new Set(usage.selectedActionFingerprints).size !== usage.selectedActionFingerprints.length
      || usage.actions !== usage.selectedActionFingerprints.length || usage.actions > budget.maxActions
      || usage.latencyMs > budget.maxLatencyMs || usage.userInterruptions > budget.maxUserInterruptions
      || usage.costUnits > budget.maxCostUnits) return hold("invalid-usage");
  // A partial enumeration would bias the decision toward earlier rows.
  if (t.offers.reduce((n, o) => n + structures(t, o).length * (o.delivery === "all" ? 1 : t.methods.length + 1), 0) > 256) {
    return hold("alternative-limit");
  }
  if (!Number.isSafeInteger(scope.now) || !scope.purpose || !scope.basis || !scope.rightsRevision
      || !scope.scope.tenantId || !scope.scope.principalId || !scope.scope.workId || !scope.scope.decisionId
      || !(scope.now < Math.min(Date.parse(t.commitBy), Date.parse(scope.budget.deadline)))) return hold("scope-or-deadline");
  if (owners && !owners.current(scope)) return hold("source-or-consent-changed");
  const basis = sha256({ source: scope.basis, terms: t, scope: scope.scope, purpose: scope.purpose,
    rights: scope.rightsRevision, deadline: scope.budget.deadline });
  const context = { ...scope, basis };
  const plans = nominationPolicies(t.histories);
  const none = delivery(t, context, plans, null);
  const methods = t.methods.map(m => delivery(t, context, plans, m, owners));
  const alternatives = t.offers.flatMap(offer => {
    const choices = offer.delivery === "all" ? [{ ...none, reserve: 0, branches: [] }] : [none, ...methods];
    return choices.flatMap(choice => structures(t, offer).map(payment => {
      const fee = BigInt(choice.fee), disclosure = BigInt(choice.disclosure);
      const cost = stress(t, offer, payment, fee, BigInt(choice.reserve) * BigInt(t.reliefUnitCost), disclosure);
      const latest = Math.min(choice.cutoff, Date.parse(offer.expiresAt));
      const key = sha256({ basis, offer: offer.id, method: choice.method, now: cost.dueNow,
        deferred: cost.deferred, trigger: cost.trigger, triggerRef: cost.triggerRef });
      const reasons = [...cost.failure];
      if (payment.trigger === "on-collection" && payment.deferred > BigInt(t.collection.amount))
        reasons.push("unfunded-condition");
      if (choice.reserve > t.reliefAvailable) reasons.push("relief");
      if (scope.now >= latest || offer.expiresAt < t.commitBy) reasons.push("expiry");
      if (choice.method && !["conditional", "observed", "right-held"].includes(choice.state)) reasons.push(choice.state);
      const lossRoom = BigInt(t.maxInquiryLoss) - disclosure;
      if (choice.method && fee > lossRoom) reasons.push("refusal-loss");
      const bound = reasons.length ? null : owners?.boundTerm(key, Date.parse(t.commitBy));
      const feeLimit = cost.maxFee === null ? -1n : choice.method ? min(lossRoom, BigInt(cost.maxFee)) : BigInt(cost.maxFee);
      return { ...cost, maxFee: feeLimit < 0n ? null : String(feeLimit), key, kind: offer.kind, offer: offer.id,
        latest, method: choice.method, reserve: choice.reserve, fee: choice.fee, displaced: offer.displaced,
        reasons, termRef: bound || null, missingRights: [...choice.gaps, ...(!bound ? ["binding-supplier-term"] : []),
          "funding-reservation", "fresh-vote", "destination-acceptance"],
        onRefusalOrSilence: { move: "decline", cost: String(fee + disclosure), retainPriorHold: t.held } };
    }));
  });
  const feasible = alternatives.filter(a => !a.reasons.length);
  feasible.sort((a, b) => {
    const diff = BigInt(b.surplus) - BigInt(a.surplus);
    if (diff) return diff > 0n ? 1 : -1;
    return a.missingRights.length - b.missingRights.length || a.reserve - b.reserve || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  });
  if (owners && !owners.current(scope)) return hold("source-or-consent-changed");
  const choice = feasible[0] ?? null;
  const missing = (["acquisition", "partnership", "license", "smaller"] as const)
    .filter(kind => !t.offers.some(o => o.kind === kind));
  return { status: "proposal" as const, authorityGranted: false as const, basis, unit: t.unit,
    currency: t.currency, deadline: scope.budget.deadline, asOf: scope.now,
    assumptions: { terms: t, source: scope.basis, purpose: scope.purpose, rightsRevision: scope.rightsRevision,
      scope: scope.scope, usage: scope.usage, budget: scope.budget },
    proposal: choice?.key ?? null, methods: [none, ...methods], alternatives, missing,
    fallback: { decline: { newExposure: "0", priorHold: t.held },
      delay: { untilExclusive: t.commitBy, continuingAvailability: "unconfirmed", onExpiry: "decline" } } };
}
