// L9. Enumerate from the admitted source rule independently of solver output.
// A caller supplies the original authority record, never the solver's maximum.
import assert from "node:assert/strict";

export function nominations({ sites, exceptions }: { sites: number; exceptions: number }) {
  assert(Number.isInteger(sites) && sites >= 1 && sites <= 16);
  assert(Number.isInteger(exceptions) && exceptions >= 0 && exceptions <= sites);
  const rows = [];
  for (let mask = 0; mask < 2 ** sites; mask++) {
    const bits = mask.toString(2).padStart(sites, "0");
    const ones = bits.replaceAll("0", "").length;
    // Keep the authorized early observation distinct from the later vector.
    if (ones <= exceptions) rows.push("0:" + bits);
    if (sites - ones <= exceptions) rows.push("1:" + bits);
  }
  return rows;
}

export function comparePopulation(original: string[], producer: string[], checker: string[]) {
  const expected = new Set(original);
  assert(expected.size && expected.size === original.length, "Invalid owner roster");
  return [producer, checker].map((rows) => {
    const supplied = new Set(rows);
    const missing = original.filter((id) => !supplied.has(id));
    const extra = rows.filter((id) => !expected.has(id));
    return {
      complete: !missing.length && !extra.length && rows.length === supplied.size,
      missing,
      extra,
      duplicates: rows.length - supplied.size,
    };
  });
}
