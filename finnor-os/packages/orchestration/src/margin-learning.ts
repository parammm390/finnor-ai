import { deriveMargin, predictMargin, type MarginProgram } from "../../capability-evolution/src/search-process";
import { lower, marginValue, pairedCosts, signGate, useAlternative, type CostBatch, type Margin, type OperatingTest } from "./operating-experiment";

export type PriorMargin = { program: MarginProgram; origin: string };

/** Discovery sees integer coordinates and measured differences, never IDs,
 * field names, reserve outcomes, eligibility, capital, ranking or release. */
export async function learnMargin(base: OperatingTest, raw: unknown, deadline: number, prior?: PriorMargin): Promise<OperatingTest> {
  const batch = pairedCosts.parse(raw);
  const { rows, error } = batch;
  const { terms, rule } = base;
  if (rule.margin || rows.length < 32 || rows.some(r => !r.intact) ||
      new Set(rows.map(r => r.x.join(","))).size !== rows.length) return base;

  let missed = 0, largest = 0, gross = 0, firstMiss = -1, misses = 0, wins = 0;
  for (const [i, r] of rows.entries()) {
    const margin = lower(r, error);
    if (margin > 0) { gross += margin; wins++ }
    if (!margin || useAlternative(rule, r.x) === (margin > 0)) continue;
    if (firstMiss < 0) firstMiss = i;
    misses++;
    missed += Math.abs(margin);
    largest = Math.max(largest, Math.abs(margin));
  }
  // Even perfect foresight must recover more than one windfall. Reserve
  // separate sign tests for absolute value and improvement in both panels.
  const scale = (n: number) => BigInt(n) * BigInt(terms.volume) / BigInt(rows.length);
  const predicted = scale(gross);
  const denominator = 2 * base.signDenominator;
  if (!signGate(misses, misses, denominator) || !signGate(wins, wins, denominator) ||
      scale(missed - largest) <= BigInt(terms.materiality) ||
      predicted <= BigInt(terms.fixedCost) + BigInt(terms.materiality) || Date.now() >= deadline) return base;
  const parent = prior?.program ?? null;
  try {
    const observations = rows.map(r => [...r.x, lower(r, error)]);
    const { program, attempts } = await deriveMargin(observations, parent, deadline);
    if (!program) return base;
    const margin: Margin = { program, parent, inheritedFrom: prior?.origin ?? null, rival: rule,
      misses, firstMiss, regret: String(scale(missed)), attempts };
    for (const r of rows) {
      const { numerator, denominator } = marginValue(margin, r.x);
      if (numerator !== BigInt(lower(r, error)) * denominator) return base;
    }
    return { ...base, rule: { domain: rule.domain, combinations: rule.combinations, cuts: [], mask: 1, margin },
      history: { ...base.history, readings: rows.map(r => JSON.stringify(r.x)) },
      predicted: String(predicted), viable: true, signDenominator: denominator };
  } catch {
    // An unavailable isolated worker cannot confer any learning credit.
    return base;
  }
}

// Two implementations, different arithmetic. The sandbox gets no answers
// even during verification. The calling owner still checks prices, support,
// output quality, replication, duplicates and the attainable alternative.
export async function replayMargin(m: Margin, panels: CostBatch[], deadline: number) {
  try {
    if (panels.length !== 2) return false;
    for (const panel of panels) {
      if (panel.rows.length < 16 || panel.rows.length > 768) return false;
      for (let offset = 0; offset < panel.rows.length; offset += 256) {
        const rows = panel.rows.slice(offset, offset + 256);
        const signs = await predictMargin(rows.map(r => r.x), m.program, m.parent, deadline);
        if (rows.some((r, i) => {
          const { numerator } = marginValue(m, r.x);
          return signs[i] !== (numerator > 0n ? "+" : numerator < 0n ? "-" : "0");
        })) return false;
      }
    }
    return true;
  } catch { return false }
}
