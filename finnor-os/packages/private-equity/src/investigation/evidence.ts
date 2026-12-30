import { z } from "zod";
import { add, cmp, decimal, mul, sub } from "@finnor/underwriting";
import { modelSchema, money } from "./model";

const signed = z.string().regex(/^-?(?:0|[1-9]\d{0,15})(?:\.\d{1,4})?$/);
const factsSchema = z.strictObject({
  operatingCash: signed, netIncome: signed, assets: money, liabilities: money, currentAssets: money,
  currentLiabilities: money, sales: money, priorSales: money, cash: money, dueWithinYear: money,
  disputedClaim: money, topCustomerSales: money,
}).partial().refine(f => Object.keys(f).length > 0);
export type Facts = z.infer<typeof factsSchema>;
export type Metric = keyof Facts;
export const statementSchema = z.strictObject({ yearEnd: z.iso.date(), facts: factsSchema });
const filed = statementSchema.extend({
  origin: z.string().regex(/^[A-Za-z0-9._-]{1,96}$/),
  currency: z.literal("USD"), basis: z.literal("annual-consolidated"),
});
export const requestSchema = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("scenario"), statement: statementSchema.optional(), model: modelSchema.optional() }),
  z.strictObject({ mode: z.literal("exhibits"), model: modelSchema.optional() }),
]);
export type RequestInput = z.infer<typeof requestSchema>;
export type Exhibit = {
  sourceId: string; versionId: string; asOf: string; hash: string; content: string;
  prior?: { versionId: string; hash: string; asOf: string; content: string };
};
type RecordLine = { ref: string; origin: string; hash: string; yearEnd: string; facts: Facts };

function recurring(text: string) {
  const match = /^Q([1-4]) recurring revenue was USD (\d{1,12}(?:\.\d{1,4})?) million\.$/.exec(text.trim());
  return match ? { period: "Q" + match[1], amount: mul(match[2]!, "1000000") } : null;
}

export function reconcile(input: RequestInput, exhibits: Exhibit[], cutoff: string) {
  const records: RecordLine[] = [];
  const gaps: string[] = [];
  if (input.mode === "scenario" && !input.statement && !input.model)
    gaps.push("Enter annual statement amounts or a modeled scenario.");
  const revisions: { ref: string; period: string; from: string; to: string; change: string }[] = [];
  const pins = [];
  const time = Date.parse(cutoff);
  if (!Number.isFinite(time)) throw Error("A valid evidence cutoff is required");
  if (input.mode === "scenario" && input.statement) {
    records.push({ ref: "Assumptions", origin: "self", hash: "self", ...input.statement });
  }
  for (const e of input.mode === "exhibits" ? exhibits : []) {
    if (!(Date.parse(e.asOf) <= time) || (e.prior && !(Date.parse(e.prior.asOf) <= Date.parse(e.asOf)))) {
      gaps.push("A version falls outside the knowledge cut.");
      continue;
    }
    const { content, prior, ...pin } = e;
    const ref: string = "E" + (pins.length + 1);
    pins.push({ ref, ...pin, previousVersion: prior?.versionId ?? null, previousHash: prior?.hash ?? null });
    const a = prior && recurring(prior.content), b = recurring(content);
    if (a && b && a.period === b.period) {
      revisions.push({ ref, period: a.period, from: a.amount, to: b.amount, change: sub(b.amount, a.amount) });
      gaps.push(ref + " is a quarterly revision. Confirm fiscal year and scope before using it in annual underwriting.");
      continue;
    }
    let body: unknown;
    try { body = JSON.parse(content); } catch { body = null; }
    // Every legal key and value is a whitespace-free ASCII token. Refuse
    // duplicate JSON keys (otherwise the last occurrence silently wins).
    const row = filed.safeParse(JSON.stringify(body) === content.replace(/\s/g, "") ? body : null);
    if (!row.success || row.data.yearEnd > e.asOf.slice(0, 10)) {
      gaps.push(ref + " lacks a usable annual USD consolidated statement at the exhibit date.");
      continue;
    }
    records.push({ ref, hash: e.hash, ...row.data });
  }
  if (input.mode === "exhibits" && !exhibits.length) gaps.push("No current, cited exhibits are available to test.");
  const mixed = new Set(records.map(s => s.yearEnd)).size > 1 || records.some(s => s.yearEnd > cutoff.slice(0, 10));
  if (mixed) gaps.push("Use a single completed year across the source set.");
  const rows = mixed ? [] : records;
  if (input.mode === "exhibits" && rows.length && rows.some(row =>
      row.yearEnd < new Date(time - 548 * 86400000).toISOString().slice(0, 10)))
    gaps.push("The annual statements are over 548 days old. Obtain a current trading and cash bridge.");
  // Merge both direct and transitive links. Different declared origins do not
  // establish independence. Repackaging identical facts creates no extra votes.
  const clusters: RecordLine[][] = [];
  const key = (s: RecordLine) => JSON.stringify(Object.entries(s.facts).sort().map(([k,v]) => [k, decimal(v)]));
  for (const row of rows) {
    const group = [row];
    for (let i = clusters.length - 1; i >= 0; i--) {
      if (clusters[i]!.some(s => s.hash === row.hash || s.origin === row.origin || key(s) === key(row)))
        group.push(...clusters.splice(i, 1)[0]!);
    }
    clusters.push(group);
  }
  const families = clusters.map(group => group.map(r => r.ref).sort());
  const facts: Facts = {};
  const conflicts: Metric[] = [];
  const evidence = [...new Set(rows.flatMap(s => Object.keys(s.facts) as Metric[]))].sort().map(metric => {
    const claims = rows.flatMap(row => row.facts[metric] !== undefined
      ? [{ ref: row.ref, value: decimal(row.facts[metric]!) }] : []);
    if (new Set(claims.map(c => c.value)).size !== 1) conflicts.push(metric);
    else facts[metric] = claims[0]!.value;
    return { metric, claims };
  });
  for (const [part, total] of [["currentAssets","assets"],["currentLiabilities","liabilities"],
    ["cash","currentAssets"],["topCustomerSales","sales"]] as const) {
    if (facts[part] && facts[total] && cmp(facts[part]!, facts[total]!) > 0) {
      gaps.push(part + " exceeds " + total + ". Reconcile the scope.");
      conflicts.push(part, total);
      delete facts[part];
      delete facts[total];
    }
  }
  if (input.model && facts.sales && cmp(facts.sales, add(...input.model.cohorts.map(c => c.sales))) !== 0)
    gaps.push("Cohort sales do not reconcile with annual sales.");
  return { yearEnd: rows[0]?.yearEnd ?? null, facts, evidence, conflicts, families, pins, revisions, gaps };
}
export type Reconciled = ReturnType<typeof reconcile>;
