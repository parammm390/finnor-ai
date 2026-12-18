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
// Project only decision-level financing facts. Raw underwriting, signer
// records and evidence Work contents stay with the signed review owner.
const financing = z.object({
  tenantId: z.uuid(), principalId: z.uuid(), workId: z.uuid(), workInputId: z.uuid(),
  decisionId: key, mandateDigest: bytes, revision: z.int().positive(), asOf: z.int().positive(),
  latestExclusive: z.int().positive(), deadline: z.int().positive(),
  recommendation: z.enum(["pursue", "negotiate", "walk", "restructure", "wait"]),
  winningFact: key, missing: z.array(key).max(16),
  dispositions: z.array(z.object({
    kind: z.enum(["seller", "lender"]), digest: bytes.optional(),
    status: z.enum(["unavailable", "superseded", "expires-before-completion", "binding", "withdrawn", "refused"]),
  })).length(2),
  permittedAction: z.literal("internal-review-only"), authorityGranted: z.literal(false), priorVoteApplies: z.literal(false),
});

export const canvasChoices = z.object({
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
    conditionalOnly: z.literal(true), anchor: z.object({ sheet: key, address: z.literal("A1"), id: key, hash: bytes }),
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
  const advice = v.financing;
  if (advice && (advice.decisionId !== v.decisionDigest || advice.workId !== v.workId ||
      advice.workInputId !== v.workInputId || advice.tenantId !== v.tenantId || advice.principalId !== v.employeeId ||
      advice.asOf > t || advice.asOf < Date.parse(v.decisionAt) || latest > advice.latestExclusive ||
      t >= advice.latestExclusive || advice.deadline > Date.parse(v.deadlineAt) ||
      new Set(advice.dispositions.map(row => row.kind)).size !== 2)) return null;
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
