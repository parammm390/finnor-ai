import { z } from "zod";

// Public source observations supplied by this owner. Identifiers are local
// references only. No fetching URLs or authority implied by a filing.
const key = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const label = z.string().trim().min(1).max(96);
const sentence = z.string().trim().min(12).max(480);
const day = z.string().date();
export const VentureSource = z.object({
  id: key, issuer: key, ticker: label, date: day,
  url: z.string().url().max(360).regex(/^https:\/\/[a-zA-Z0-9.-]+\//),
  role: z.enum(["asset", "constraint", "substitute", "contradiction"]),
  text: sentence,
}).strict();
export type VentureSource = z.infer<typeof VentureSource>;
export const VentureDraft = z.object({
  title: label, market: label, buyer: sentence, problem: sentence, product: sentence, transfer: sentence,
  alternative: sentence, model: sentence, experiment: sentence, stop: sentence,
}).strict();
export type VentureDraft = z.infer<typeof VentureDraft>;
const witness = z.tuple([key,key,key]);
export const VentureBook = z.object({
  cutoff: day, evidence: z.array(VentureSource).min(1).max(48),
  // Optional, attributed research from an earlier lab pass. An owner
  // can submit observations alone. No money or progress fields accepted.
  drafts: z.array(z.object({ sources: witness, draft: VentureDraft }).strict()).max(6).optional(),
}).strict().superRefine((book,ctx) => {
  const seen=new Map<string,VentureSource>();
  const cite=new Map<string,string>();
  const reject=(message:string)=>ctx.addIssue({code:"custom", message});
  for (const row of book.evidence) {
    const prior=cite.get(row.url);
    if (seen.has(row.id) || (prior && prior!==row.issuer) || row.date>book.cutoff) reject("Invalid source identity or date");
    cite.set(row.url,row.issuer);
    seen.set(row.id,row);
  }
  const used = new Set<string>();
  for (const d of book.drafts ?? []) {
    const rows=d.sources.map(id=>seen.get(id));
    const group=d.sources.slice(0,2).sort().join("/");
    if (used.has(group) || rows[0]?.role!=="constraint" || rows[1]?.role!=="constraint" || rows[2]?.role!=="asset" ||
        new Set(rows.map(s=>s?.issuer)).size!==3) reject("Draft requires two independent constraints and a third issuer's asset");
    used.add(group);
  }
});
export type VentureBook = z.infer<typeof VentureBook>;
export const VentureLead = z.object({
  signal: z.array(z.string().min(1).max(64)).min(1).max(4),
  sources: z.tuple([VentureSource,VentureSource,VentureSource]),
  challenge: VentureSource.nullable(),
  stage: z.enum(["investigate","compare_existing","blocked"]),
  draft: VentureDraft.nullable(),
  question: z.string().min(1).max(500),
}).strict();
export type VentureLead = z.infer<typeof VentureLead>;
export const VentureReview = z.object({
  cutoff: day, examined: z.number().int().min(1).max(48),
  leads: z.array(VentureLead).max(6), unmatchedDrafts: z.number().int().min(0).max(6),
  verifiedDemand: z.null(), verifiedProfit: z.null(), executionAuthorityGranted: z.literal(false),
}).strict();
export type VentureReview = z.infer<typeof VentureReview>;
