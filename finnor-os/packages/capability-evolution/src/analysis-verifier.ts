import { verifyDecision } from "./decision-verifier";
import { digest } from "../../governed-execution/src/canonical";
import { type Answer, type Analysis, type Table, type Shape } from "./analysis";

/** This reference consumes the owner's parsed request, never candidate
 * bytecode. It performs nested lookups and exact cross-multiplication. For
 * learned concepts the verifier consumes independently withheld labels. */
export function expectedAnalysis(table: Table, request: Analysis, labels?: number[], categories?: string[]): Answer {
  const { shape, bindings } = request;
  if (table.decision) return verifyDecision(table.decision, bindings.contactEligible === true, bindings.limits, bindings.reserve);
  if (shape.learned && labels?.length !== table.records.length) throw Error("MISSING_INDEPENDENT_LABELS");
  const values = new Map<string, bigint[]>();
  let matched = 0;
  for (const [index, r] of table.records.entries()) {
    const right = table.lookup;
    const item = right ? { ...r, ...right.records.find((x) => x[right.key] === r[right.key]) } : r;
    const f = bindings.filter;
    if (f) {
      const observed = item[f.field];
      const delta =
        typeof observed === "string"
          ? observed.toLowerCase() === f.value
            ? 0
            : 1
          : Number(observed) - Number(f.value);
      if (
        shape.predicate === "eq"
          ? delta !== 0
          : shape.predicate === "gt"
            ? delta <= 0
            : shape.predicate === "ge"
              ? delta < 0
              : shape.predicate === "le"
                ? delta > 0
                : delta >= 0
      )
        continue;
    }
    const tokens = [...shape.program];
    function value(): bigint {
      const op = tokens.pop();
      if (typeof op === "number") return BigInt(item[bindings.fields[op]!]!);
      if (op == null) throw Error("UNBOUND_EXPRESSION");
      const rhs = value(),
        lhs = value();
      switch (op) {
        case "add":
          return lhs + rhs;
        case "sub":
          return lhs - rhs;
        case "mul":
          return lhs * rhs;
        case "min":
          return lhs < rhs ? lhs : rhs;
        case "max":
          return lhs > rhs ? lhs : rhs;
        case "absdiff":
          return lhs >= rhs ? lhs - rhs : rhs - lhs;
      }
    }
    const classifier = shape.partition;
    const key = shape.scalar
      ? "All"
      : !classifier
        ? String(item[bindings.group])
        : (categories?.[index] ??
          classifier.rule?.entries.find(([values]) =>
            values.every((v, i) => v === item[classifier.fields[classifier.rule!.indices[i]!]!]),
          )?.[1]);
    if (key == null) throw Error("MISSING_INDEPENDENT_CATEGORY");
    const group = values.get(key) ?? [];
    group.push(shape.reduce === "count" ? 1n : shape.learned ? BigInt(labels![index]!) : value());
    values.set(key, group);
    matched++;
  }
  const rows = [...values].map(([group, entries]) => {
    const n = entries.reduce((a, b) =>
      shape.reduce === "min" ? (a < b ? a : b) : shape.reduce === "max" ? (a > b ? a : b) : a + b,
    );
    return {
      group,
      numerator: n.toString(),
      denominator: shape.reduce === "mean" ? entries.length : 1,
      count: entries.length,
    };
  });
  rows.sort((a, b) => {
    const delta = BigInt(a.numerator) * BigInt(b.denominator) - BigInt(b.numerator) * BigInt(a.denominator);
    if (shape.order && delta !== 0n) return (delta > 0n ? 1 : -1) * (shape.order === "desc" ? -1 : 1);
    return Buffer.compare(Buffer.from(a.group), Buffer.from(b.group));
  });
  if (!shape.order && rows.length > 32) throw Error("RESULT_LIMIT");
  return { examined: table.records.length, matched, rows: rows.slice(0, bindings.limit) };
}

export function checkAnalysis(table: Table, request: Analysis, actual: Answer, labels?: number[]) {
  if (request.shape.learned && !labels) {
    // Inference beyond the labelled sample is explicitly marked as such.
    // Independently verify group membership, coverage and denominator.
    const shape: Shape = { ...request.shape, learned: null, program: [], reduce: "count", order: null };
    const coverage = expectedAnalysis(table, { shape, bindings: { ...request.bindings, limit: 32 } });
    return (
      actual.examined === coverage.examined &&
      actual.matched === coverage.matched &&
      actual.rows.length === Math.min(request.bindings.limit, coverage.rows.length) &&
      new Set(actual.rows.map((r) => r.group)).size === actual.rows.length &&
      actual.rows.every(
        (r) =>
          coverage.rows.some((c) => c.group === r.group && c.count === r.count) &&
          r.denominator === (request.shape.reduce === "mean" ? r.count : 1),
      )
    );
  }
  return digest(actual) === digest(expectedAnalysis(table, request, labels));
}
