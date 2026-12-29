import { z } from "zod";

// Portable data, never a script. No customer identifiers or arbitrary literals.
const separator = z.enum(["-", "/", "_", ":", ".", " "]);
const fieldShape = z.enum(["digits", "lower", "upper", "mixed"]);
const fieldRule = z.strictObject({
  fields: z.array(fieldShape).min(1).max(6),
  split: separator, join: separator,
  output: z.array(z.strictObject({
    index: z.int().min(0).max(5),
    operation: z.enum(["copy", "upper", "lower", "unpad"]),
  })).min(1).max(6),
}).refine(r => r.output.every(o => o.index < r.fields.length));
export type FieldRepair = z.infer<typeof fieldRule>;
const bound = z.int().min(0).max(999_999_999);
const batchRule = z.strictObject({
  divideBy: bound.min(2), rounding: z.enum(["up", "down", "nearest"]),
  minimum: bound, maximum: bound,
}).refine(r => r.minimum < r.maximum);
export type BatchRepair = z.infer<typeof batchRule>;
export const RepairRule = z.union([fieldRule, batchRule]);
export type Repair = z.infer<typeof RepairRule>;

const count = z.int().nonnegative().max(64);
const minor = z.string().regex(/^(0|[1-9][0-9]{0,17})$/);
export const RepairReview = z.strictObject({
  rule: RepairRule, currency: z.string().regex(/^[A-Z]{3}$/),
  internalJobs: count, internalMinor: minor, tested: count, failed: count,
  outsideGroups: count, uses: count, priceMinor: minor.nullable(), ceilingMinor: minor,
  // Only bounded drafts for pending work at the original desk can be previewed.
  pending: count, previews: z.array(z.strictObject({
    line: z.int().min(2).max(65), result: z.string().max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/ -]*$/),
  })).max(4),
  // Line numbers in ONE authorized version. No names, customer data or contact grants.
  // One lowest historical charge per qualifying control group, without
  // party identifiers. Older work can still replay its original proposal.
  incumbentMinor: z.array(minor).max(64).optional(),
  training: z.array(z.int().min(2).max(65)).max(64),
  alternatives: z.array(z.int().min(2).max(65)).max(64),
});
export type RepairFinding = z.infer<typeof RepairReview>;

type Step = FieldRepair["output"][number];
type Shape = FieldRepair["fields"][number];
const separators = /[-/_.: ]/;
function shape(s: string): Shape {
  return /^\d+$/.test(s) ? "digits" : /^[a-z]+$/.test(s) ? "lower" : /^[A-Z]+$/.test(s) ? "upper" : "mixed";
}
export function applyField(s: string, op: Step["operation"]) {
  switch (op) {
    case "upper": return s.toUpperCase();
    case "lower": return s.toLowerCase();
    case "unpad": return s.replace(/^0+(?=\d)/, "");
    case "copy": return s;
  }
}
export function repairParts(value: string) {
  const delimiter = value.match(separators)?.[0] ?? "-";
  const tokens = value.split(delimiter);
  if (tokens.length > 6 || !tokens.every(t => /^[A-Za-z0-9]{1,24}$/.test(t))) return;
  return { delimiter: delimiter as FieldRepair["split"], tokens, fields: tokens.map(shape) };
}

// Whole counts only. Doubling the numerator keeps ties exact within the
// nine-digit bounds. Nearest rounds ties up.
export function batchCount(n: number, d: number, mode: BatchRepair["rounding"]) {
  return mode === "up" ? Math.ceil(n / d) : mode === "down" ? Math.floor(n / d) : Math.floor((2 * n + d) / (2 * d));
}
export const wholeCount = /^(0|[1-9][0-9]{0,8})$/;

/** Only runs a finite validated projection. Unsupported jobs go back to the desk. */
export function replayRepair(raw: unknown, value: string): string | null {
  const parsed = RepairRule.safeParse(raw);
  return parsed.success ? runRepair(parsed.data, value) : null;
}
export function runRepair(rule: Repair, value: string) {
  if (value.length > 128) return null;
  if ("divideBy" in rule) {
    if (!wholeCount.test(value) || Number(value) < rule.minimum || Number(value) > rule.maximum) return null;
    return String(batchCount(Number(value), rule.divideBy, rule.rounding));
  }
  const partsIn = repairParts(value);
  if (!partsIn || partsIn.delimiter !== rule.split || partsIn.fields.join() !== rule.fields.join()) return null;
  return rule.output.map(({ index, operation }) => applyField(partsIn.tokens[index]!, operation)).join(rule.join);
}

// At any fixed volume the highest strictly cheaper price dominates every
// lower price. Scan just the breakpoints. Maximize the contribution still
// available if one payer leaves, then compare the full cohort.
export function switchScenarios(incumbents: readonly string[], friction: string, cost: string) {
  if (!minor.safeParse(friction).success || !minor.safeParse(cost).success) return null;
  const charges = incumbents.map(n => BigInt(n));
  const service = BigInt(cost), switching = BigInt(friction);
  const idle = { price: BigInt(0), groups: 0, contribution: BigInt(0), retained: BigInt(0) };
  let best = idle, full = idle;
  for (const amount of charges) {
    const price = amount - switching - BigInt(1);
    if (price <= service) continue;
    const groups = charges.filter(limit => limit > price + switching).length;
    const contribution = BigInt(groups) * (price - service);
    const retained = BigInt(groups - 1) * (price - service);
    const option = { price, groups, contribution, retained };
    if (contribution > full.contribution || (contribution === full.contribution && groups > full.groups)) full = option;
    if (retained > best.retained || (retained === best.retained && contribution > best.contribution)) best = option;
  }
  return { best, full };
}

// A licensed recipe contains only operations on the recipient's own input.
// No network calls, source rows, desk names or arbitrary code are portable.
export const RepairRecipe = z.array(RepairRule).min(1).max(3);
export type Recipe = z.infer<typeof RepairRecipe>;
export function replayRecipe(raw: unknown, input: string): string | null {
  const recipe = RepairRecipe.safeParse(raw);
  if (!recipe.success) return null;
  for (const rule of recipe.data) {
    const value = runRepair(rule, input);
    if (!value || value.length > 128) return null;
    input = value;
  }
  return input;
}
