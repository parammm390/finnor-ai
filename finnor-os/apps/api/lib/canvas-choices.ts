import { z } from "zod";

// This is a read projection. Strip raw planning inputs, provider objects and
// capability claims. Only the upstream comparison owner can evaluate cash.
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const bytes = z.string().regex(/^[a-f0-9]{64}$/);
const key = z.string().min(1).max(160);
const iso = z.iso.datetime();
const minor = z.string().regex(/^-?(0|[1-9][0-9]{0,39})$/);
const point = z.object({ at: z.union([z.literal("entry"), iso]), balance: minor });
const history = z.object({
  collection: z.enum(["early", "late", "absent"]), minimum: point,
  outstanding: minor, breach: point.nullable(), points: z.array(point).length(4).optional(),
});
const alternative = z.object({
  key: digest, offer: key, kind: key, method: key.nullable(), latest: z.int().positive(),
  trigger: z.enum(["at-entry", "fixed", "on-collection"]), triggerRef: key.nullable(),
  dueNow: minor, deferred: minor, fee: minor, displaced: minor, reserved: minor,
  reserve: z.int().nonnegative(), missingRights: z.array(key).max(32), reasons: z.array(key).max(32),
  worst: point.extend({ collection: history.shape.collection }),
  histories: z.array(history).length(3),
  onRefusalOrSilence: z.object({ move: z.literal("decline"), cost: minor, retainPriorHold: minor }),
});
// Compact review only. Keep raw financial records and owner signatures behind their own reads.
const financing = z.object({
  tenantId: z.uuid(), principalId: z.uuid(), workId: z.uuid(), workInputId: z.uuid(), decisionId: key,
  evidenceWorkId: z.uuid(), cut: digest, mandateDigest: key, revision: z.int().positive(),
  asOf: z.int().positive(), latestExclusive: z.int().positive(), startBy: z.int().positive(),
  recommendation: z.enum(["walk", "restructure", "negotiate", "wait", "pursue"]),
  winningFact: key, missing: z.array(key).max(12), currency: z.string().regex(/^[A-Z]{3}$/),
  permittedAction: z.literal("internal-review-only"), authorityGranted: z.literal(false), priorVoteApplies: z.literal(false),
  dispositions: z.array(z.object({ kind: z.enum(["seller","lender"]),
    status: z.enum(["binding","refused","withdrawn","unavailable","superseded","expires-before-completion"]) })).length(2),
  nearestFailure: z.object({test: key, change: key, room: minor, failsWith: minor}),
  displaced: z.object({unit: key, net: minor}),
  assumptions: z.object({freshEquity: minor, concession: minor}),
  result: z.object({remaining: minor, committee:z.object({ debtRoom:minor, coverageRoom:minor })}),
  evidence: z.array(z.object({field:key, reviewBindingDigest:key, expires:z.int().positive()})).length(5),
});
const citedCell = z.object({ sheet: key, address: z.string().regex(/^[A-L](?:[1-9]|1[0-8])$/), id: key, hash: bytes });
const amount = z.string().regex(/^(0|[1-9][0-9]{0,29})$/);
export const canvasChoices = z.object({
  quotes: z.object({
    previousPayable: amount, currentPayable: amount,
    offers: z.array(z.object({ id: key, price: amount, priorPrice: amount.nullable(), minimum: amount,
      premium: amount, withdrawn: z.boolean(), priceCell: citedCell })).min(1).max(8),
  }).optional(),
  financing: financing.nullish(),
  workId: z.uuid(), tenantId: z.uuid(), employeeId: z.uuid(), workInputId: z.uuid(),
  objectiveLoopId: z.uuid(), planRevisionId: z.uuid(), plannerAttemptId: z.uuid().nullable(),
  authorityRevision: z.int().nonnegative(), accessDecisionId: z.uuid(),
  decisionDigest: key, deadlineAt: iso, latestExclusive: iso, decisionAt: iso,
  documentId: z.uuid(), versionId: z.uuid(), previousVersionId: z.uuid(),
  previousByteSha256: bytes, sourceByteSha256: bytes,
  authorityGranted: z.literal(false), priorVoteAppliesToProposal: z.literal(false),
  remaining: z.object({ actions: z.int().nonnegative(), steps: z.int().nonnegative(),
    queries: z.int().nonnegative(), estimatedCostMicros: z.string().regex(/^\d+$/) }),
  exploration: z.object({
    conditionalOnly: z.literal(true), anchor: citedCell,
    result: z.object({
      status: z.literal("proposal"), authorityGranted: z.literal(false), basis: digest, deadline: iso,
      currency: z.string().regex(/^[A-Z]{3}$/), unit: key, asOf: z.int().positive(),
      assumptions: z.object({
        purpose: z.literal("sourcing"), rightsRevision: key,
        scope: z.object({ tenantId: z.uuid(), principalId: z.uuid(), workId: z.uuid(), decisionId: key }),
        terms: z.object({ unit: key, currency: key, commitBy: iso, floor: minor, held: minor, dueNow: minor,
          fixedDue: iso, collection: z.object({ id: key, amount: minor, irrevocable: z.boolean() }) }),
      }),
      proposal: digest.nullable(), alternatives: z.array(alternative).min(1).max(256),
    }),
  }),
});

export type CanvasChoices = z.infer<typeof canvasChoices>;
export type CanvasAlternative = z.infer<typeof alternative>;
type Binding = {
  tenantId: string; employeeId: string; workId: string; authorityRevision: number; checkedAt: string;
  documents: readonly { documentId: string; versionId: string | null; contentHash: string | null }[];
  plans: readonly { id: string; status: string; planningSnapshot: unknown }[];
};

/** Exact joins only. A different head, principal, revision, budget owner or
 * ambiguous selection withholds this comparison without hiding ordinary Work. */
export function bindCanvasChoices(input: unknown, binding: Binding): CanvasChoices | null {
  const parsed = canvasChoices.safeParse(input);
  if (!parsed.success) return null;
  const v = parsed.data;
  const plan = binding.plans.at(-1);
  const wake = (plan?.planningSnapshot as { sourcingDecision?: Record<string, unknown> } | null)?.sourcingDecision;
  const { proposal, assumptions, alternatives, currency, unit, asOf, deadline } = v.exploration.result;
  const { terms, scope } = assumptions;
  const t = Date.parse(binding.checkedAt);
  const cutoff = Math.min(Date.parse(deadline), Date.parse(terms.commitBy));
  const latest = Date.parse(v.latestExclusive);
  if (!plan || plan.status !== "active" || !wake || plan.id !== v.planRevisionId
    || v.tenantId !== binding.tenantId || v.employeeId !== binding.employeeId || v.workId !== binding.workId
    || v.authorityRevision !== binding.authorityRevision || String(v.authorityRevision) !== assumptions.rightsRevision
    || v.decisionDigest !== wake.digest || v.decisionDigest !== scope.decisionId
    || v.workId !== scope.workId || v.employeeId !== scope.principalId || v.tenantId !== scope.tenantId
    || v.previousVersionId === v.versionId || terms.currency !== currency || terms.unit !== unit
    || !Number.isFinite(t) || asOf > t || Date.parse(v.decisionAt) > asOf || latest > cutoff
    || Date.parse(deadline) > Date.parse(v.deadlineAt) || t >= latest
    || !binding.documents.some(d => d.documentId === v.documentId && d.versionId === v.versionId && d.contentHash === v.sourceByteSha256)) return null;
  for (const field of ["workId", "tenantId", "workInputId", "objectiveLoopId", "documentId", "versionId",
    "sourceByteSha256", "previousVersionId", "previousByteSha256", "decisionAt"] as const) {
    if (v[field] !== wake[field]) return null;
  }
  if (wake.principalId !== v.employeeId || new Set(alternatives.map(a => a.key)).size !== alternatives.length) return null;
  if (v.quotes) {
    const offers = new Map(v.quotes.offers.map(o => [o.id, o]));
    if (wake.inputClass !== "internal_review_only" || wake.method !== "sourcing_quote_review_v1"
      || wake.recommendation !== "hold" || v.quotes.currentPayable !== terms.dueNow
      || offers.size !== v.quotes.offers.length || v.exploration.anchor.address[0] !== "B"
      || new Set(v.quotes.offers.map(o => o.priceCell.id)).size !== offers.size
      || v.quotes.offers.some(o => !alternatives.some(a => a.offer === o.id && a.trigger === "at-entry"))) return null;
    for (const a of alternatives) {
      const q = offers.get(a.offer);
      if (!q || a.method !== null || q.withdrawn !== a.reasons.includes("seller-withdrawn")
        || BigInt(a.dueNow) < BigInt(q.minimum) || BigInt(a.dueNow) + BigInt(a.deferred) !==
          BigInt(q.price) + (a.trigger === "at-entry" ? BigInt(0) : BigInt(q.premium))) return null;
    }
  } else if (wake.method === "sourcing_quote_review_v1" || v.exploration.anchor.address !== "A1") return null;
  const f = v.financing;
  if (f && (f.tenantId !== v.tenantId || f.principalId !== v.employeeId || f.workId !== v.workId ||
    f.workInputId !== v.workInputId || f.evidenceWorkId === v.workId || f.decisionId !== v.decisionDigest ||
    f.asOf > t || latest > f.latestExclusive || t >= f.latestExclusive ||
    new Set(f.dispositions.map(item => item.kind)).size !== 2 ||
    new Set(f.evidence.map(item => item.reviewBindingDigest)).size !== 5 ||
    f.evidence.some(item => item.expires < latest) ||
    (f.recommendation === "pursue" && f.dispositions.some(item =>
      (item.kind === "lender" || f.assumptions.concession !== "0") && item.status !== "binding")))) return null;
  const selected = alternatives.find(a => a.key === proposal);
  if (proposal ? !selected || selected.reasons.length > 0 || selected.latest <= t : alternatives.some(a => !a.reasons.length)) return null;
  for (const a of alternatives) {
    for (const h of a.histories) {
      if (h.points) {
        const [entry, early, due, late] = h.points;
        if (!entry || entry.at !== "entry" || !early || !due || !late || due.at !== terms.fixedDue ||
          !(Date.parse(early.at) < Date.parse(due.at) && Date.parse(due.at) < Date.parse(late.at))) return null;
        const minimum = h.points.reduce((m, p) => BigInt(p.balance) < BigInt(m.balance) ? p : m);
        const first = h.points.find(p => BigInt(p.balance) < BigInt(terms.floor));
        if (minimum.at !== h.minimum.at || minimum.balance !== h.minimum.balance
          || first?.at !== h.breach?.at || first?.balance !== h.breach?.balance) return null;
      }
    }
    if (a.histories.some(h => BigInt(h.minimum.balance) < BigInt(a.worst.balance))
      || new Set(a.histories.map(h => h.collection)).size !== 3
      || !a.histories.some(h => h.collection === a.worst.collection && h.minimum.at === a.worst.at && h.minimum.balance === a.worst.balance)
      || a.latest > cutoff
      || (a.trigger === "on-collection" && (!terms.collection.irrevocable || a.triggerRef !== terms.collection.id))
      || (a.trigger === "fixed" && a.triggerRef !== terms.fixedDue)
      || (a.trigger === "at-entry" && a.triggerRef !== null)) return null;
  }
  return v;
}
