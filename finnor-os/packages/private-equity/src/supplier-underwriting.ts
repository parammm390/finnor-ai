import { sha256 } from "@finnor/planning";
import { z } from "zod";
import { epistemicHash } from "../../epistemic-runtime/src/source-precedence";

// Fixed integer units of one currency. Dates are commit, early receipt,
// fixed due date, late receipt, and end of the enforceable window.
// No FX, financing, forecasts as cash, retroactive netting or clawbacks.
const amount = z.string().regex(/^(0|[1-9][0-9]{0,11})$/);
const id = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/);
const tick = z.number().int().nonnegative();
export const supplierBasis = z.object({
  tenantId: id, workId: id, principalId: id, entityId: id, originalDeadline: tick,
  evidence: id, rights: id, revision: id, currency: z.literal("USD"),
  dates: z.tuple([tick, tick, tick, tick, tick]),
  opening: amount, prior: amount, floor: amount, amendment: amount, collection: amount,
  lossLimit: amount,
  answer: z.object({
    ref: id, recipient: id, availableAt: tick, expiresAt: tick, allowed: z.boolean(),
    route: z.enum(["A","B"]), fee: amount,
  }).strict().nullable(),
  offers: z.array(z.object({
    id, termRef: id, availableAt: tick, bindingUntil: tick, enforceable: z.boolean(),
    routes: z.enum(["both","one"]), upfront: amount, deferred: amount,
    obligation: z.enum(["NONE","FIXED","ONLY_AGAINST_IRREVOCABLE_COLLECTION"]),
  }).strict()).min(1).max(32),
}).strict();
export type SupplierBasis = z.infer<typeof supplierBasis>;
type Offer = SupplierBasis["offers"][number];
type Collection = "early" | "late" | "absent";
const events: readonly Collection[] = ["early","late","absent"];
const collectionDate = (event: Collection) => event === "early" ? 1 : event === "late" ? 3 : Infinity;

function project(b: SupplierBasis, offer: Offer, event: Collection) {
  const fixed = offer.obligation === "FIXED";
  const contingent = offer.obligation === "ONLY_AGAINST_IRREVOCABLE_COLLECTION";
  const cost = BigInt(offer.upfront) + (offer.routes === "one" ? BigInt(b.answer?.fee ?? "0") : 0n);
  let balance = BigInt(b.opening) - BigInt(b.prior), collected = 0n, paid = 0n;
  let worst = balance, binding = b.dates[0]!;
  const dates = b.dates.map((date, index) => {
    const debit = index === 0 ? cost + BigInt(b.amendment) : 0n;
    // Receipt is observed before the contingent debit. No earlier payment
    // depends on a later observation. Absent never enters the receipt branch.
    const receipt = index === collectionDate(event) ? BigInt(b.collection) : 0n;
    const deferred = (fixed && index === 2) || (contingent && receipt > 0n) ? BigInt(offer.deferred) : 0n;
    collected += receipt;
    paid += deferred;
    balance += receipt - debit - deferred;
    if (balance < worst) { worst = balance; binding = date; }
    return { date, debit: String(debit), receipt: String(receipt), deferred: String(deferred),
      balance: String(balance), margin: String(balance - BigInt(b.floor)) };
  });
  return { event, dates, worst: String(worst), binding, loss: String(cost + paid - collected),
    contingentOutstanding: contingent && !collected ? offer.deferred : "0" };
}

type Scenario = ReturnType<typeof project>;
/** A second, closed-form check of every prefix and of the tail. Takes the
 * original dated facts, not a ledger, proposed minima or chosen scenario. */
export function verifySupplierScenarios(b: SupplierBasis, offer: Offer, scenarios: Scenario[]) {
  if (scenarios.length !== 3 || new Set(scenarios.map(x => x.event)).size !== 3) return false;
  for (const row of scenarios) {
    if (!events.includes(row.event) || row.dates.length !== 5) return false;
    const first = BigInt(offer.upfront) + BigInt(b.amendment) +
      (offer.routes === "both" ? 0n : BigInt(b.answer?.fee ?? "0"));
    const at = row.event === "absent" ? 5 : row.event === "late" ? 3 : 1;
    const due = offer.obligation === "FIXED" ? 2 : offer.obligation === "NONE" ? 5 : at;
    const base = BigInt(b.opening) - BigInt(b.prior) - first;
    let low = base, when = b.dates[0]!;
    for (let i = 0; i < 5; i++) {
      const v = row.dates[i]!;
      const net = base + (i >= at ? BigInt(b.collection) : 0n) - (i >= due ? BigInt(offer.deferred) : 0n);
      if (v.date !== b.dates[i] || v.debit !== (i === 0 ? String(first) : "0") ||
          v.receipt !== (i === at ? b.collection : "0") || v.deferred !== (i === due ? offer.deferred : "0") ||
          v.balance !== String(net) || v.margin !== String(net - BigInt(b.floor))) return false;
      if (net < low) { low = net; when = v.date; }
    }
    const loss = BigInt(b.opening) - BigInt(b.prior) - BigInt(b.amendment) - BigInt(row.dates[4]!.balance);
    if (row.worst !== String(low) || row.binding !== when || row.loss !== String(loss) ||
        row.contingentOutstanding !== (due === 5 ? offer.deferred : "0")) return false;
  }
  return true;
}

/**
 * Proposal interface: the planner can name an offer, never change an owner
 * fact. A ready comparison is neither a committee vote nor a reservation.
 * The caller must independently authenticate the basis and pin the vote.
 */
export function evaluateSupplierScenarios(original: SupplierBasis, proposedId: string, asOf: number) {
  const parsed = supplierBasis.safeParse(original);
  if (!parsed.success) return { status: "UNSUPPORTED" as const, reason: "SUPPLIER_PROFILE" };
  const b = parsed.data, start = b.dates[0], end = b.dates[4];
  if (b.dates.some((date,i) => i > 0 && date <= b.dates[i-1]!) ||
      new Set(b.offers.map(x => x.id)).size !== b.offers.length || b.collection === "0" ||
      b.offers.some(x => (x.deferred === "0") !== (x.obligation === "NONE")))
    return { status: "UNSUPPORTED" as const, reason: "AMBIGUOUS_TERMS_OR_CALENDAR" };
  if (!Number.isSafeInteger(asOf) || asOf < start || asOf >= b.originalDeadline || asOf >= b.dates[1])
    return { status: "UNRESOLVED" as const, reason: "ORIGINAL_WINDOW_CLOSED" };
  const alternatives = b.offers.map(offer => {
    const excluded: string[] = [], answer = b.answer;
    if (!offer.enforceable || offer.availableAt > start || offer.bindingUntil <= end) excluded.push("TERM_UNAVAILABLE");
    if (offer.routes === "one" && (!answer?.allowed || answer.recipient !== b.principalId ||
        answer.availableAt > start || answer.expiresAt <= asOf)) excluded.push("NO_AUTHORIZED_EARLY_ANSWER");
    if (offer.obligation === "ONLY_AGAINST_IRREVOCABLE_COLLECTION" && BigInt(offer.deferred) > BigInt(b.collection))
      excluded.push("COLLECTION_CANNOT_FUND_TERM");
    const scenarios = events.map(event => project(b,offer,event));
    if (!verifySupplierScenarios(b,offer,scenarios)) excluded.push("INDEPENDENT_REPLAY_MISMATCH");
    const worst = scenarios.reduce((a,v) => BigInt(v.worst) < BigInt(a.worst) ? v : a);
    const downside = scenarios.reduce((a,v) => BigInt(v.loss) > BigInt(a.loss) ? v : a);
    if (BigInt(worst.worst) < BigInt(b.floor)) excluded.push("DATED_CASH_FLOOR");
    if (BigInt(downside.loss) > BigInt(b.lossLimit)) excluded.push("INVESTMENT_LOSS_LIMIT");
    // The separate collection right is senior and non-recourse in this
    // profile. Unconditional S5 use never decreases for a forecast receipt.
    const funding = [scenarios[0]!.dates[0]!.debit, "0", offer.obligation === "FIXED" ? offer.deferred : "0", "0", "0"];
    return { id: offer.id, termRef: offer.termRef, excluded, scenarios, funding,
      route: offer.routes === "both" ? "both" : excluded.includes("NO_AUTHORIZED_EARLY_ANSWER") ? null : answer!.route,
      worst: { event: worst.event, date: worst.binding, balance: worst.worst },
      downside: { event: downside.event, loss: downside.loss } };
  });
  const selected = alternatives.find(v => v.id === proposedId);
  if (!selected) return { status: "UNRESOLVED" as const, reason: "NO_SUCH_OWNER_OFFER" };
  return { status: selected.excluded.length ? "REJECTED" as const : "CHECKED" as const,
    basisDigest: epistemicHash(b), selected, alternatives, executionAuthorityGranted: false as const,
    recognitionGranted: false as const };
}

// Projection of proposeCommercialChoices. Ignore rankings, claimed approval,
// price ceilings and explanations. They are never copied to the owner record.
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const instant = z.iso.datetime({ precision: 3 });
const point = z.object({ at: z.union([instant,z.literal("entry")]), balance: z.string().max(18) });
const proposal = z.object({
  status: z.literal("proposal"), authorityGranted: z.literal(false), basis: digest,
  unit: id, currency: z.literal("USD"), deadline: instant, asOf: tick, proposal: digest,
  assumptions: z.object({
    source: id, purpose: id, rightsRevision: id, budget: z.object({deadline:instant}).passthrough(),
    usage: z.object({actions:tick, costUnits:tick, latencyMs:tick, selectedActionFingerprints:z.array(z.string().regex(/^[a-f0-9]{64}$/))}).passthrough(),
    scope: z.object({tenantId:id,principalId:id,workId:id,decisionId:id}).passthrough(),
    terms: z.object({
      unit: id, currency:z.literal("USD"), start:amount, held:amount, dueNow:amount, floor:amount,
      commitBy:instant, early:instant, fixedDue:instant, late:instant,
      collection:z.object({id,amount,irrevocable:z.literal(true)}),
      histories:z.array(z.string().length(1)).length(2),
      lossLimit:amount, minimumSurplus:amount, spendingLimit:amount,
      methods:z.array(z.object({id,kind:id,feeMinor:amount,disclosureMinor:amount,availableAt:instant,expiresAt:instant}).passthrough()).max(12),
      offers:z.array(z.object({id,delivery:id,expiresAt:instant}).passthrough()).max(8),
    }).passthrough(),
  }).strict(),
  methods:z.array(z.object({
    method:id.nullable(), state:id, mechanism:id, cutoff:tick,
    selectedAnswer:z.number().int().nullable(), observedAt:instant.nullable(),
    evidence:z.array(id).max(64), disclosure:amount,
    action:z.object({id,requiredInput:z.object({query:z.record(z.string(),z.unknown())})}).nullable(),
  })).max(13),
  alternatives:z.array(z.object({
    key:digest, offer:id, method:id.nullable(), termRef:id.nullable(), latest:tick, reasons:z.array(id).max(32),
    dueNow:amount, deferred:amount, trigger:z.enum(["at-entry","fixed","on-collection"]),
    triggerRef:z.string().max(128).nullable(), fee:amount, reserved:amount, displaced:amount, reserve:z.int().nonnegative(),
    histories:z.array(z.object({collection:z.enum(["early","late","absent"]),points:z.array(point).length(4),
      outstanding:amount,surplus:z.string().max(18)})).length(3),
    missingRights:z.array(id).max(32),
  })).min(1).max(256),
});

/** The mandate owner supplies the digest of its original assumptions (including
 * the remaining budget and consumed actions) and the supplier's binding from
 * CommercialOwners.boundTerm. Neither pin may be taken from planner output.
 * Narrow profile: a single binary route with no extra placement or displacement
 * costs. More complex proposals require separate underwriting. */
export function verifyCommercialProposal(original: SupplierBasis, raw: unknown, now: number,
  pins: { assumptionsDigest: string; boundKey: string; ownerOfferId: string;
    questionId?: string; questionDigest?: string; chargedFingerprint?: string; askedAt?: number },
  review?: {runId: string; memoAt: number; collectionRight: string}) {
  const fail = (reason:string) => ({status:"UNRESOLVED" as const,reason,executionAuthorityGranted:false as const});
  const parsed = proposal.safeParse(raw), basis = supplierBasis.safeParse(original);
  if (!basis.success || !parsed.success) return fail("NO_SUPPORTED_PROPOSAL");
  const b = basis.data, p = parsed.data, a = p.assumptions, t = a.terms;
  // The reviewed profile reserves through the original deadline. Do not
  // extend a shorter quote or alias one receivable under another hold key.
  if (review && (!pins.questionId || a.scope.decisionId !== review.runId ||
      !(p.asOf <= review.memoAt && review.memoAt <= now) || Date.parse(t.commitBy) !== b.originalDeadline ||
      review.collectionRight !== epistemicHash([b.tenantId,b.entityId,t.unit,t.collection.id])))
    return fail("REVIEWED_COMMERCIAL_BINDING");
  if (sha256(a) !== pins.assumptionsDigest || a.source !== b.evidence || a.scope.workId !== b.workId ||
      a.scope.principalId !== b.principalId || a.scope.tenantId !== b.tenantId || p.deadline !== a.budget.deadline ||
      Date.parse(p.deadline) !== b.originalDeadline || p.asOf > now || p.asOf < b.dates[0] ||
      now >= Date.parse(t.commitBy) || p.unit !== t.unit || t.start !== b.opening || t.held !== b.prior ||
      t.dueNow !== b.amendment || t.floor !== b.floor || t.collection.amount !== b.collection ||
      t.lossLimit !== b.lossLimit || t.histories.slice().sort().join("") !== "01" ||
      [t.early,t.fixedDue,t.late].some((v,i)=>Date.parse(v) !== b.dates[i+1]) ||
      p.basis !== sha256({source:a.source,terms:t,scope:a.scope,purpose:a.purpose,rights:a.rightsRevision,deadline:p.deadline}))
    return fail("STALE_COMMERCIAL_CUT");
  const picks = p.alternatives.filter(x=>x.key===p.proposal), v = picks[0];
  const offer = b.offers.find(o=>o.id===pins.ownerOfferId);
  if (!v || picks.length !== 1 || !offer || v.key !== pins.boundKey ||
      v.key !== sha256({basis:p.basis,offer:v.offer,method:v.method,now:v.dueNow,deferred:v.deferred,
        trigger:v.trigger,triggerRef:v.triggerRef}) ||
      v.termRef !== offer.termRef || now >= v.latest || v.reasons.length ||
      v.missingRights.some(r=>!["fresh-vote","funding-reservation","destination-acceptance"].includes(r)))
    return fail("NO_CURRENT_BOUND_TERM");
  const trigger = offer.obligation==="NONE" ? "at-entry" : offer.obligation==="FIXED" ? "fixed" : "on-collection";
  const ref = trigger==="at-entry" ? null : trigger==="fixed" ? t.fixedDue : t.collection.id;
  if (v.dueNow !== offer.upfront || v.deferred !== offer.deferred || v.trigger !== trigger || v.triggerRef !== ref ||
      v.reserve !== 0 || v.reserved !== "0" || v.displaced !== "0") return fail("TERMS_OUTSIDE_BINARY_PROFILE");
  const quotes = t.offers.filter(o => o.id === v.offer), quote = quotes[0];
  if (!quote || quotes.length !== 1 || quote.delivery !== (offer.routes==="one" ? "select" : "all")
      || Date.parse(quote.expiresAt) < Date.parse(t.commitBy) ||
      v.latest !== Math.min(Date.parse(quote.expiresAt), Date.parse(t.commitBy), b.originalDeadline))
    return fail("NO_CURRENT_BOUND_TERM");
  if (offer.routes==="one") {
    const methods = p.methods.filter(m=>m.method===v.method), m = methods[0], answer = b.answer;
    const channels = t.methods.filter(c => c.id === v.method), channel = channels[0];
    if (pins.questionId !== undefined && (!m?.action || m.action.id !== pins.questionId ||
        pins.questionDigest !== epistemicHash(m.action.requiredInput.query) ||
        !pins.chargedFingerprint || a.usage.actions !== 1 ||
        a.usage.selectedActionFingerprints.length !== 1 || a.usage.selectedActionFingerprints[0] !== pins.chargedFingerprint ||
        a.rightsRevision !== b.rights || a.purpose !== "portfolio_rebate" || !answer || pins.askedAt === undefined ||
        pins.askedAt + a.usage.latencyMs < answer.availableAt)) return fail("NO_CURRENT_QUESTION");
    if (!answer || !v.method || !m || methods.length !== 1 || channels.length !== 1 || !channel
        || channel.kind!=="binary" || channel.feeMinor!==v.fee || channel.disclosureMinor!==m.disclosure
        || Date.parse(channel.availableAt)>answer.availableAt || Date.parse(channel.expiresAt)<Date.parse(t.commitBy)
        || m.cutoff!==Math.min(Date.parse(channel.expiresAt),Date.parse(t.commitBy),b.originalDeadline)
        || m.evidence.length<2 || m.evidence.at(-1)!==answer.ref || new Set(m.evidence).size!==m.evidence.length || m.mechanism !== "binary" || m.state !== "observed" ||
        !m.observedAt || Date.parse(m.observedAt) !== answer.availableAt || answer.availableAt > p.asOf ||
        !m.evidence.includes(answer.ref) || m.selectedAnswer !== (answer.route==="A" ? 0 : 1) ||
        m.cutoff <= now || m.disclosure !== "0" || answer.fee !== v.fee) return fail("NO_MATCHING_RECEIPT");
  } else if (v.method !== null || v.fee !== "0") return fail("UNSUPPORTED_METHOD");
  const checked = evaluateSupplierScenarios(b,offer.id,now);
  if (checked.status !== "CHECKED") return checked;
  for (const scenario of checked.selected.scenarios) {
    const h = v.histories.find(x=>x.collection===scenario.event);
    if (!h || h.outstanding !== scenario.contingentOutstanding || h.surplus !== String(-BigInt(scenario.loss)) ||
        h.points.some((pt,i)=>pt.balance !== scenario.dates[i]!.balance ||
          (i===0 ? pt.at!=="entry" : Date.parse(pt.at)!==scenario.dates[i]!.date))) return fail("PLANNER_SCENARIO_MISMATCH");
  }
  if (-BigInt(checked.selected.scenarios[0]!.loss) < BigInt(t.minimumSurplus) ||
      BigInt(v.fee)+BigInt(v.dueNow)+BigInt(v.deferred) > BigInt(t.spendingLimit)) return fail("MANDATE_LIMIT");
  // No substitution of an authenticated answer, committee vote or reservation.
  return {...checked, proposalKey:v.key, required:["fresh-vote","funding-reservation","destination-acceptance"]};
}
