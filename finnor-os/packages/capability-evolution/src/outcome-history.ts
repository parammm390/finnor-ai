import type { Tournament } from "./search-process";
import { expectedAnalysis } from "./analysis-verifier";
import type { Analysis, AnalysisCatalog, Shape } from "./analysis";

import { z } from "zod";
import { Table, bindAnalysis } from "./analysis";
import { digest } from "../../governed-execution/src/canonical";

// One authorized, current, selected document. History is data, never a
// source of instructions, candidate code, field roles or a preferred split.
const records = Table.shape.records;
const ledger = z.object({
  records,
  history: z.array(z.record(z.string().max(40), z.union([z.string().max(48), z.number().int()])))
    .min(12).max(24),
}).strict();

export interface HistoryCut {
  through: string;
  firstCheck: string;
  lastCheck: string;
  trainCount: number;
  checkCount: number;
  trainingDigest: string;
  challengeDigest: string;
}

/**
 * Work asks for a missing quantity. Only settle that exact target, never an
 * observed column. Isolate pending records before finding any predictors.
 * Historical outcomes are reported by the source, not independently booked
 * profit. Time here is an eligibility constraint, not evidence of causality.
 */
export function splitOutcomeHistory(raw: unknown, objective: string, knownAt: number) {
  // The ordinary upload can be one flat export. Presence of a recorded
  // timestamp distinguishes completed rows. The question identifies the
  // missing measure. Do not infer outcomes from ordering or blank values.
  if (Array.isArray(raw)) {
    if (raw.length > 4120 || raw.some(r => !r || typeof r !== "object" || Array.isArray(r))) return null;
    const rows = raw as Array<Record<string, unknown>>;
    const pending = Table.safeParse({ records: rows.filter(r => !Object.hasOwn(r, "observed_at")) });
    if (!pending.success) return null;
    const group = bindAnalysis(objective, pending.data)?.bindings.group;
    if (!group || group === "observed_at" || !Object.hasOwn(pending.data.records[0]!, group)) return null;
    const completed = rows.filter(r => Object.hasOwn(r, "observed_at"));
    if (completed.some(r => typeof r[group] !== "string" || !/^[\p{L}\p{N}][\p{L}\p{N} _-]{0,47}$/u.test(String(r[group])))) return null;
    raw = { records: pending.data.records, history: completed.map(({ [group]: _name, ...rest }) => rest) };
  }
  const parsed = ledger.safeParse(raw);
  if (!parsed.success || !Number.isFinite(knownAt)) return null;
  const { records, history } = parsed.data;
  const pending = Table.safeParse({ records });
  if (!pending.success) return null;
  const request = bindAnalysis(objective, pending.data);
  const metric = request?.shape.learned?.metric;
  if (!metric || request.shape.partition || request.shape.predicate || metric === "observed_at") return null;
  const sample = records[0]!;
  if (Object.hasOwn(sample, "observed_at")) return null;
  const fields = Object.keys(sample).filter(k => typeof sample[k] === "number").sort();
  if (fields.length < 2 || fields.length > 3) return null;
  const expected = [...fields, metric, "observed_at"].sort();
  const vector = (row: typeof sample) => fields.map(k => Number(row[k]));
  const pendingInputs = new Set(records.map(r => JSON.stringify(vector(r))));
  const settled = [];
  for (const row of history) {
    const at = row.observed_at;
    if (typeof at !== "string" || !z.iso.datetime().safeParse(at).success ||
        !Number.isFinite(Date.parse(at)) || Date.parse(at) > knownAt ||
        Object.keys(row).length !== expected.length ||
        expected.some(k => k !== "observed_at" && typeof row[k] !== "number")) return null;
    const input = vector(row);
    if (pendingInputs.has(JSON.stringify(input))) return null;
    settled.push({ time: Date.parse(at), input, output: Number(row[metric]) });
  }
  settled.sort((a, b) => a.time - b.time);
  // Keep every input, including outliers. Refuse a split through a single
  // simultaneous batch. Table rejects duplicate vectors even across periods.
  const cut = Math.ceil(settled.length / 2);
  const remaining = settled.length - cut;
  for (const i of [cut, cut + Math.floor(remaining / 3), cut + Math.floor(2 * remaining / 3)]) {
    if (settled[i - 1]!.time >= settled[i]!.time) return null;
  }
  const samples = settled.map(({ input, output }) => ({ input, output }));
  const train = samples.slice(0, cut), checks = samples.slice(cut);
  const table = Table.safeParse({ records, examples: { metric, fields, train, checks } });
  if (!table.success) return null;
  const historyCut: HistoryCut = {
    through: new Date(settled[cut - 1]!.time).toISOString(),
    firstCheck: new Date(settled[cut]!.time).toISOString(),
    lastCheck: new Date(settled.at(-1)!.time).toISOString(),
    trainCount: train.length, checkCount: checks.length,
    trainingDigest: digest(settled.slice(0, cut)), challengeDigest: digest(settled.slice(cut)),
  };
  return { table: table.data, historyCut };
}

type Samples = NonNullable<Table["examples"]>["train"];

// Evaluate the chosen program and all rejected rivals with the independent
// integer evaluator. The rankings cannot feed back into the sealed search.
export function scoreProgram(program: Shape["program"], rows: Samples, request: Analysis) {
  const { fields } = request.bindings;
  const group = ["case_id", "case_a", "case_b", "case_c"].find(f => !fields.includes(f))!;
  const records = rows.map(({ input }, i) => Object.fromEntries([
    [group, String(i).padStart(2, "0")], ...fields.map((f, j) => [f, input[j]!] as const),
  ]));
  const projected = expectedAnalysis({ records }, {
    bindings: { fields, group, limit: 32, filter: null },
    shape: { program, reduce: "sum", order: null, join: false, width: fields.length, predicate: null, learned: null },
  });
  if (projected.rows.length !== rows.length) throw Error("OUTCOME_COVERAGE");
  const errors = projected.rows.map((row, i) => {
    const delta = BigInt(row.numerator) - BigInt(rows[i]!.output);
    return delta < 0n ? -delta : delta;
  });
  const first = errors.findIndex(x => x !== 0n);
  return { misses: errors.filter(x => x !== 0n).length, firstMiss: first < 0 ? null : first,
    totalAbsoluteError: errors.reduce((a,b) => a+b, 0n).toString(),
    worstError: errors.reduce((a,b) => a>b ? a : b, 0n).toString() };
}

export function compareOutcomes(
  cut: HistoryCut, table: Table, request: Analysis, sealed: Tournament, incumbent: AnalysisCatalog | null,
) {
  const { train, checks } = table.examples!;
  if (sealed.solutions !== 1 || !sealed.winner || !sealed.program.length) throw Error("OUTCOME_AMBIGUOUS");
  const rivals = sealed.rivals.map(r => {
    const development = scoreProgram(r.program, train, request);
    if (development.misses !== r.misses) throw Error("OUTCOME_SEARCH_MISMATCH");
    return { family: r.family, programDigest: digest(r.program), development,
      later: scoreProgram(r.program, checks, request) };
  });
  const winner = rivals.find(r => r.family === sealed.winner && r.programDigest === digest(sealed.program));
  if (!winner || winner.development.misses) throw Error("OUTCOME_SEARCH_MISMATCH");
  const parent = incumbent?.shape.learned &&
      digest(incumbent.shape.learned.fields) === digest(request.bindings.fields)
    ? { version: incumbent.version, later: scoreProgram(incumbent.shape.program, checks, request) } : null;
  return {
    protocol: "CHRONOLOGICAL_INTEGER_V1" as const, cut, visited: sealed.visited,
    selected: winner.family, programDigest: winner.programDigest, parent, rivals,
    omitted: request.bindings.fields.filter((_, i) => !sealed.program.includes(i)),
    qualification: "SOURCE_REPLAY_ONLY" as const,
  };
}
