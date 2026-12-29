// Lab only. Compare hypothetical commercial terms with today's *optimal*
// alternative. No change to evidence, consent, reserves or spending authority.
import { searchFulfillment } from "../../packages/orchestration/src/fulfillment-discovery";
import { FulfillmentFacts, type Allocation } from "../../packages/shared-types/src/fulfillment-discovery";
type Change = { label: string; edit(f: FulfillmentFacts): void };
type Scenario = {
  changes: string[]; gainCents: number; maxFeeCents: number; onlyTogether: boolean; plan: Allocation[];
};
const totalLimit = 262_144;
const perCaseLimit = 4_096;

export function investigate(input: FulfillmentFacts, cash: number) {
  const facts = FulfillmentFacts.parse(input);
  const base = searchFulfillment(facts, cash, "solo");
  const terms: Change[] = [];
  facts.requests.forEach((q, i) => {
    if (!q.splitAllowed && q.units > 1) terms.push({
      label: q.id + " accepts split delivery", edit: f => { f.requests[i]!.splitAllowed = true; },
    });
  });
  facts.lanes.forEach((l, i) => {
    if (l.capacity < 30) terms.push({
      label: l.id + " offers one more freight slot", edit: f => { f.lanes[i]!.capacity++; },
    });
  });
  const possible = terms.length * (terms.length + 1) / 2;
  const report = { permitsComparison: base.exhaustive, tested: 0, possible, unfinished: 0, best: null as Scenario | null };
  if (!base.exhaustive) return report;
  const singles = new Map<Change, number>();
  let left = totalLimit;
  function compare(changes: Change[]) {
    if (!left) return;
    const alt = FulfillmentFacts.parse(facts);
    changes.forEach(c => c.edit(alt));
    const result = searchFulfillment(alt, cash, "solo", Math.min(left, perCaseLimit));
    left -= result.steps;
    report.tested++;
    if (!result.exhaustive) { report.unfinished++; return; }
    const gainCents = result.contributionCents - base.contributionCents;
    if (changes.length === 1) singles.set(changes[0]!, gainCents);
    // Visiting singles first favors fewer changes on ties. Never call a
    // pair necessary unless *both* single changes were proved insufficient.
    if (gainCents <= (report.best?.gainCents ?? 0)) return;
    report.best = {
      changes: changes.map(c => c.label), gainCents, plan: result.plan,
      maxFeeCents: Math.min(gainCents - 1, cash - result.costCents),
      onlyTogether: changes.length === 2 && changes.every(c => singles.get(c) === 0),
    };
  }
  for (const a of terms) compare([a]);
  for (const [i, a] of terms.entries()) for (const b of terms.slice(i + 1)) compare([a, b]);
  return report;
}
