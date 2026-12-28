import {
  CapacityReserve,
  PolicyResult,
  DecisionFacts,
  DecisionResult,
  DecisionLimits,
} from "../../shared-types/src/decision";
import { reserveClause, decisionIntent, problem, Problem } from "./decision";
import { z } from "zod";
import { digest } from "../../governed-execution/src/canonical";

export const analysisIntent = "reviewed_analysis_v1" as const;
export const analysisCapability = "query:reviewed_analysis_v1" as const;
const id = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,39}$/)
  .refine(
    (x) => !["constructor", "prototype", "instructions", "instruction", "prompt", "code", "system", "path"].includes(x),
  );
const number = z.number().int().min(-1e9).max(1e9);
const label = z.string().regex(/^[\p{L}\p{N}][\p{L}\p{N} _-]{0,47}$/u);
const row = z.record(id, z.union([number, label]));
const samples = z
  .array(z.object({ input: z.array(number).min(2).max(3), output: number }).strict())
  .min(3)
  .max(12);
// Learn a discrete partition from independently checkable labels. There are
// at most seven nonempty subsets of the three possible field roles.
const cases = z
  .array(z.object({ input: z.array(label).min(2).max(3), output: label }).strict())
  .min(3)
  .max(12);
export const Rule = z
  .object({
    indices: z.array(z.number().int().min(0).max(2)).min(1).max(3),
    entries: z
      .array(z.tuple([z.array(label).min(1).max(3), label]))
      .min(2)
      .max(12),
  })
  .strict();
export const Table = z
  .object({
    records: z.array(row).max(4096),
    decision: DecisionFacts.optional(),
    lookup: z
      .object({ key: id, records: z.array(row).min(1).max(128) })
      .strict()
      .optional(),
    classification: z
      .object({ group: id, fields: z.array(id).min(2).max(3), train: cases, checks: cases })
      .strict()
      .optional(),
    examples: z
      .object({ metric: id, fields: z.array(id).min(2).max(3), train: samples, checks: samples })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const invalid = () => ctx.addIssue({ code: "custom", message: "Inconsistent records or examples" });
    if (data.decision) {
      if (data.records.length || data.lookup || data.classification || data.examples) invalid();
      return;
    }
    if (!data.records.length) invalid();
    const schema = (record: z.infer<typeof row>) =>
      Object.keys(record)
        .sort()
        .map((k) => k + ":" + typeof record[k])
        .join("|");
    for (const records of [data.records, data.lookup?.records]) {
      if (!records?.length) continue;
      const first = records[0]!;
      if (Object.keys(first).length > 16 || records.some((r) => schema(r) !== schema(first))) invalid();
    }
    if (data.lookup && data.records.length && data.lookup.records.length) {
      const { key, records } = data.lookup;
      const keys = new Set(records.map((r) => r[key]));
      if (
        keys.has(undefined) ||
        keys.size !== records.length ||
        data.records.some((r) => !keys.has(r[key])) ||
        Object.keys(records[0]!).some((k) => k !== key && Object.hasOwn(data.records[0]!, k))
      )
        invalid();
    }
    if (
      data.classification &&
      (data.examples || data.lookup || new Set(data.classification.train.map((s) => s.output)).size < 2)
    )
      invalid();
    const demonstrations = data.classification ?? data.examples;
    if (demonstrations) {
      const { train, checks, fields } = demonstrations;
      const all = [...train, ...checks];
      if (
        new Set(fields).size !== fields.length ||
        all.some((e) => e.input.length !== fields.length) ||
        new Set(all.map((s) => JSON.stringify(s.input))).size !== all.length
      )
        invalid();
    }
  });
export type Table = z.infer<typeof Table>;
export const Op = z.enum(["add", "sub", "mul", "min", "max", "absdiff"]);
export const Term = z.union([z.number().int().min(0).max(3), Op]);
export const Shape = z
  .object({
    decision: Problem.optional(),
    scalar: z.literal(true).optional(),
    reduce: z.enum(["sum", "count", "min", "max", "mean"]),
    join: z.boolean(),
    predicate: z.enum(["gt", "lt", "eq", "ge", "le"]).nullable(),
    order: z.enum(["desc", "asc"]).nullable(),
    width: z.number().int().min(0).max(4),
    program: z.array(Term).max(7),
    partition: z
      .object({ group: id, fields: z.array(id).max(3), rule: Rule.nullable() })
      .strict()
      .optional(),
    learned: z
      .object({ metric: id, fields: z.array(id).max(3) })
      .strict()
      .nullable(),
  })
  .strict();
export type Shape = z.infer<typeof Shape>;
export const Bindings = z
  .object({
    reserve: CapacityReserve.optional(),
    limits: DecisionLimits.optional(),
    contactEligible: z.boolean().optional(),
    fields: z.array(id).max(4),
    group: id,
    limit: z.number().int().min(1).max(32),
    filter: z
      .object({ field: id, value: z.union([number, label]) })
      .strict()
      .nullable(),
  })
  .strict();
export type Bindings = z.infer<typeof Bindings>;
export const Answer = z
  .object({
    policy: PolicyResult.optional(),
    decision: DecisionResult.optional(),
    rows: z
      .array(
        z
          .object({
            group: label,
            numerator: z.string().regex(/^-?\d{1,40}$/),
            denominator: z.number().int().min(1).max(10000),
            count: z.number().int().min(1).max(4096),
          })
          .strict(),
      )
      .max(32),
    examined: z.number().int().min(1).max(4096),
    matched: z.number().int().min(0).max(4096),
  })
  .strict();
export type Answer = z.infer<typeof Answer>;
export type Analysis = { shape: Shape; bindings: Bindings };
const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const AnalysisCatalog = z
  .object({
    schema: z.literal("finnor.planner-analysis.v1"),
    status: z.literal("QUARANTINED"),
    tenantId: z.uuid(),
    principalId: z.uuid(),
    authorityRevision: z.number().int().nonnegative(),
    vertical: z.literal("private_equity"),
    attemptId: z.uuid(),
    incidentDigest: hash,
    contractDigest: hash,
    family: hash,
    version: hash,
    shape: Shape,
    exampleDigest: hash.nullable(),
    study: z.object({ scope: hash, checks: z.number().int().min(6).max(12) }).strict().optional(),
    expiresAt: z.string().datetime(),
    method: z
      .object({
        purpose: z.string().max(260),
        inputs: z.tuple([z.literal("table"), z.literal("bindings")]),
        prerequisites: z.tuple([
          z.literal("current_document"),
          z.literal("approved_query"),
          z.literal("verified_schema"),
        ]),
        allowedActions: z.tuple([z.literal(analysisCapability)]),
        prohibitedEffects: z.tuple([z.literal("write"), z.literal("grant"), z.literal("recognize_profit")]),
        evidence: z.literal("matched_rows_exact_fraction_source_version"),
        stop: z.literal("ambiguous_or_first_result"),
        failure: z.literal("reject_on_missing_ambiguous_or_disproved"),
        maxContextBytes: z.literal(1536),
        maxWallMs: z.literal(1000),
        maxRows: z.literal(4096),
        retire: z.literal("disable_planner_activation"),
      })
      .strict(),
    artifact: z.object({ name: z.literal("SKILL.md"), markdown: z.string().max(3000) }).strict(),
  })
  .strict();
export type AnalysisCatalog = z.infer<typeof AnalysisCatalog>;

export function family(shape: Shape) {
  // A learned concept must keep its semantics. Replacing its implementation
  // requires a new reviewed version. Explicit operations transfer by structure.
  if (shape.decision) return digest({ ...shape, decision: { ...shape.decision, steps: [] } });
  if (shape.partition) return digest({ ...shape, partition: shape.partition.group });
  return shape.learned ? digest({ ...shape, program: [], width: 0, learned: shape.learned.metric }) : digest(shape);
}
export function analysisRequest(text: string) {
  if (decisionIntent(text)) return true;
  return (
    text.length <= 384 &&
    /\b(?:total|sum|combined|count|number|maximum|max|minimum|min|mean|average)\b/i.test(text) &&
    /^(?:please )?(?:what is|calculate|compute|show|find|report|give me|rank|compare|summarize|list|which) /i.test(
      text,
    ) &&
    !/[^a-z0-9_ +*?.-]/i.test(text) &&
    !/[.?].+/i.test(text) &&
    !/\b(?:not|never|except|without|ignore|delete|send|email|skip|cancel|unless|if|then|instead|do|avoid|no|pay|submit|run|and|or)\b/i.test(
      text,
    ) &&
    /\b(?:by|per|for each|grouped by|has the|across all (?:items|records|entries|rows)|overall)\b/i.test(text)
  );
}
const reducers = {
  sum: "sum",
  total: "sum",
  combined: "sum",
  count: "count",
  number: "count",
  maximum: "max",
  max: "max",
  minimum: "min",
  min: "min",
  mean: "mean",
  average: "mean",
} as const;
const ops = {
  "+": "add",
  "-": "sub",
  "*": "mul",
  plus: "add",
  minus: "sub",
  times: "mul",
  less: "sub",
  smaller: "min",
  larger: "max",
  distance: "absdiff",
} as const;
const opsRank = (op: z.infer<typeof Op>) => (op === "mul" ? 2 : 1);
const prefix =
  /^(?:please )?(?:what is|calculate|compute|show|find|report|give me|rank|compare|summarize|list) (?:the )?/;
const normalize = (s: string) => s.trim().replace(/ +/g, "_");

/** Ground the entire request. All symbols resolve against the selected
 * schema. No labels, column values or demonstrations become control text. */
export function bindDecision(facts: DecisionFacts, contactEligible: boolean): Analysis {
  const decision = problem(facts);
  return {
    shape: { decision, reduce: "max", order: null, width: 0, program: [], join: false, predicate: null, learned: null },
    bindings: {
      group: "choice",
      fields: [],
      limit: 1,
      filter: null,
      ...(decision.goal === "recommendation" && { contactEligible }),
    },
  };
}
export function bindAnalysis(instruction: string, table: Table, contactEligible = false): Analysis | null {
  if (table.decision) {
    if (decisionIntent(instruction) !== problem(table.decision).goal) return null;
    const bound = bindDecision(table.decision, contactEligible);
    const clause = reserveClause(instruction);
    if (clause) {
      if (!("projects" in table.decision)) return null;
      const matches = table.decision.resources.filter((r) => r.id.toLowerCase() === clause[2]!.toLowerCase());
      const units = Number(clause[1]);
      if (matches.length !== 1 || matches[0]!.units < units) return null;
      bound.bindings.reserve = { id: matches[0]!.id, units };
    }
    return bound;
  }
  if (!analysisRequest(instruction)) return null;
  let text = instruction.toLowerCase().replace(/[.?]$/, "").replace(/ +/g, " ").replace(prefix, "");
  const fields: string[] = [];
  const schema = { ...table.records[0], ...table.lookup?.records[0] };
  let predicate: Shape["predicate"] = null,
    filter: Bindings["filter"] = null;
  const where =
    / (?:where|with) ([a-z][a-z0-9_ ]*?) (above|exceeds?|below|under|equals?|at least|at most|is) ([a-z0-9_-]+)$/.exec(
      text,
    );
  if (where) {
    text = text.slice(0, where.index);
    const field = normalize(where[1]!),
      rel = where[2]!,
      raw = where[3]!;
    predicate = /^(above|exceed)/.test(rel)
      ? "gt"
      : rel === "at least"
        ? "ge"
        : rel === "at most"
          ? "le"
          : /^(under|below)$/.test(rel)
            ? "lt"
            : "eq";
    if (!Object.hasOwn(schema, field)) return null;
    if (typeof schema[field] === "number") {
      if (!/^-?\d{1,9}$/.test(raw)) return null;
      filter = { field, value: Number(raw) };
    } else {
      if (predicate !== "eq") return null;
      filter = { field, value: raw };
    }
  }
  let order: Shape["order"] = null,
    limit = 32;
  const which = /^which ([a-z][a-z0-9_ ]*?) has the (highest|lowest|largest|smallest) (.+)$/.exec(text);
  if (which) {
    order = ["highest", "largest"].includes(which[2]!) ? "desc" : "asc";
    limit = 1;
    text = which[3] + " by " + which[1];
  }
  const top = /^(top|bottom) (\d{1,2}) (.+)$/.exec(text);
  if (top) {
    order = top[1] === "top" ? "desc" : "asc";
    limit = Number(top[2]);
    if (limit < 1 || limit > 32) return null;
    text = top[3]!;
  }
  const scalar = / (?:across all (?:items|records|entries|rows)|overall)$/.exec(text);
  if (scalar) {
    if (order || table.classification) return null;
    text = text.slice(0, scalar.index) + " by all";
  }
  const parts = text.replace(/multiplied by/g, "times").split(/ (?:grouped by|by|per|for each) /);
  if (parts.length !== 2) return null;
  const group = normalize(parts[1]!);
  if (table.classification && (group !== table.classification.group || Object.hasOwn(schema, group))) return null;
  const partition =
    !scalar && !Object.hasOwn(schema, group)
      ? { group, fields: table.classification?.fields ?? [], rule: null }
      : undefined;
  if (
    partition
      ? table.lookup || table.examples || partition.fields.some((k) => typeof schema[k] !== "string")
      : !scalar && typeof schema[group] !== "string"
  )
    return null;
  const [alias, ...tail] = parts[0]!.split(" ");
  if (!alias || !Object.hasOwn(reducers, alias)) return null;
  const reduce = reducers[alias as keyof typeof reducers];
  const expr = tail
    .join(" ")
    .replace(/^of /, "")
    .replace(/multiplied by/g, "times");
  const program: Shape["program"] = [];
  const pending: z.infer<typeof Op>[] = [];
  let learned: Shape["learned"] = null;
  if (reduce === "count") {
    if (!["", "rows", "items", "records", "entries"].includes(expr)) return null;
  } else if (table.examples?.metric === normalize(expr)) {
    learned = { metric: table.examples.metric, fields: table.examples.fields };
    fields.push(...learned.fields);
    if (fields.some((f) => typeof schema[f] !== "number")) return null;
  } else if (
    !Object.hasOwn(schema, normalize(expr)) &&
    id.safeParse(normalize(expr)).success &&
    !/ (plus|minus|times|less|larger|smaller|distance) /.test(expr)
  ) {
    learned = { metric: normalize(expr), fields: [] };
  } else {
    const tokens = expr.split(/ (plus|minus|times|less|larger|smaller|distance|\+|-|\*) /);
    if (tokens.length > 7) return null;
    for (const [i, token] of tokens.entries()) {
      if (i % 2) {
        const op = ops[token as keyof typeof ops];
        while (pending.length && opsRank(pending.at(-1)!) >= opsRank(op)) program.push(pending.pop()!);
        pending.push(op);
      } else {
        const f = normalize(token);
        if (typeof schema[f] !== "number") return null;
        program.push(fields.length);
        fields.push(f);
      }
    }
    program.push(...pending.reverse());
  }
  if ((partition && learned) || (table.examples && !learned)) return null;
  const used = [...(scalar ? [] : [group]), ...fields, ...(filter ? [filter.field] : [])];
  if (table.lookup && !used.some((k) => !Object.hasOwn(table.records[0]!, k))) return null;
  const shape = Shape.safeParse({
    ...(scalar && { scalar: true }),
    ...(partition && { partition }),
    reduce,
    join: Boolean(table.lookup),
    predicate,
    order,
    width: fields.length,
    program,
    learned,
  });
  const bindings = Bindings.safeParse({ fields, group, filter, limit });
  return shape.success && bindings.success ? { shape: shape.data, bindings: bindings.data } : null;
}
