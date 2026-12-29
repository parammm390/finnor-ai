import { applyField as apply, repairParts as parts, batchCount, wholeCount,
  type BatchRepair, type FieldRepair, type Repair } from "./repair-rule";

type Observation = { before: string; after: string };
type Step = FieldRepair["output"][number];

// All compatible divisors form one interval per rounding convention.
// Intersect those intervals exactly. A tie is a reason to keep observing.
function inferBatch(rows: Observation[]): BatchRepair | undefined {
  if (new Set(rows.map(r => r.before)).size < 5 || new Set(rows.map(r => r.after)).size < 3
    || !rows.every(r => wholeCount.test(r.before) && wholeCount.test(r.after))) return;
  const inputs = rows.map(r => Number(r.before));
  const minimum = Math.min(...inputs), maximum = Math.max(...inputs);
  let found: BatchRepair | undefined;
  for (const rounding of ["up", "down", "nearest"] as const) {
    let low = 2, high = 999_999_999;
    for (const row of rows) {
      const n = Number(row.before), y = Number(row.after);
      // First divisor whose output is no greater than the target.
      function boundary(target: number) {
        let left = low, right = high + 1;
        while (left < right) {
          const mid = Math.floor((left + right) / 2);
          if (batchCount(n, mid, rounding) <= target) right = mid;
          else left = mid + 1;
        }
        return left;
      }
      low = boundary(y);
      high = boundary(y - 1) - 1;
      if (low > high) break;
    }
    if (low > high) continue;
    if (found || low !== high) return;
    found = { divideBy: low, rounding, minimum, maximum };
  }
  return found;
}

// Factor the search by output position. If two fields explain the same history,
// refuse to guess. Outside accounts never train or disambiguate the program.
export function inferRepair(rows: Observation[]): Repair | undefined {
  if (new Set(rows.map(r => r.before)).size < 3 || new Set(rows.map(r => r.after)).size < 2) return;
  if (rows.every(r => wholeCount.test(r.before))) return inferBatch(rows);
  const first = rows[0]!;
  const x = parts(first.before), y = parts(first.after);
  if (!x || !y || !rows.some(r => r.before !== r.after)) return;
  const samples = rows.map(r => ({ x: parts(r.before), y: parts(r.after) }));
  if (!samples.every(s => s.x?.delimiter === x.delimiter && s.x.fields.join() === x.fields.join()
    && s.y?.delimiter === y.delimiter && s.y.tokens.length === y.tokens.length)) return;
  const output: Step[] = [];
  for (let j = 0; j < y.tokens.length; j++) {
    const compatible: Step[] = [];
    for (const [index, kind] of x.fields.entries()) {
      const ops: Step["operation"][] = kind === "digits" ? ["copy", "unpad"]
        : kind === "lower" ? ["copy", "upper"] : kind === "upper" ? ["copy", "lower"] : ["copy"];
      for (const operation of ops) {
        if (samples.every(s => apply(s.x!.tokens[index]!, operation) === s.y!.tokens[j])) compatible.push({ index, operation });
      }
    }
    if (compatible.length !== 1) return;
    output.push(compatible[0]!);
  }
  return { fields: x.fields, split: x.delimiter, join: y.delimiter, output };
}

// Infer each desk independently, then try successive applications. Keep
// stage identities local. Nothing from a buyer's answers trains a stage.
export function* repairPaths<T extends Observation>(desks: Map<string, T[]>) {
  const stages = [...desks.keys()].sort().flatMap(id => {
    const rows = desks.get(id)!;
    const rule = inferRepair(rows);
    return rule ? [{ id, rule, rows }] : [];
  });
  type Stage = typeof stages[number];
  function* walk(prefix: Stage[]): Generator<Stage[]> {
    if (prefix.length) yield prefix;
    if (prefix.length === 3) return;
    for (const stage of stages) {
      if (!prefix.includes(stage)) yield* walk([...prefix, stage]);
    }
  }
  yield* walk([]);
}
