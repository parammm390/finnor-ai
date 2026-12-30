import type { StrategyProposal } from "../../../packages/shared-types/src/mission-ports";
import { expect, it } from "vitest";
import fc from "fast-check";
import { allocateInvestigations, opportunityTerms } from "../../../packages/orchestration/src/mission-allocation";
import { decimal } from "../../../packages/orchestration/src/mandate-intake";
import type { AcceptedMandate } from "../../../packages/shared-types/src/mandate-v1";

const item = fc.record({
  value: fc.integer({ min: -6, max: 15 }),
  cash: fc.nat(6),
  exposure: fc.option(fc.nat(4)),
  shared: fc.option(fc.nat(2)),
  expires: fc.integer({ min: 0, max: 7 }).map(n => n === 0),
  requires: fc.oneof(fc.constant<number[]>([]), fc.uniqueArray(fc.nat(10), { maxLength: 2 })),
});
type Offer = typeof item extends fc.Arbitrary<infer T> ? T : never;
const scale = 1000000000001n;
const name = (i: number) => "i" + String(i).padStart(2,"0");
const key = (i: number) => "record/" + name(i);
const exposure = (o: Offer, i: number) => o.exposure === null ? "solo" + i : "shared" + o.exposure;
const now = new Date("2031-05-08T00:00:00Z");
const mandate = { grant: { controllerDeadline: new Date(+now + 1000).toISOString() } } as AcceptedMandate;

// Independent finite oracle on raw indices. Never read product feasibility
// masks, projected bundles, or the production comparator.
function enumerate(offers: Offer[], budget: number) {
  const feasible = [];
  for (let mask = 0; mask < 2 ** offers.length; mask++) {
    const ids = offers.map((_,i)=>i).filter(i => (mask & 2 ** i) !== 0);
    const used = new Set<string>();
    let cash = 0, value = 0;
    if (!ids.every(i => {
      const o = offers[i]!;
      cash += o.cash;
      value += o.value;
      const terms = [exposure(o,i), ...(o.shared === null ? [] : ["tool" + o.shared])];
      if (o.expires || cash > budget || terms.some(t => used.has(t))) return false;
      terms.forEach(t => used.add(t));
      return o.requires.every(r => r !== i && ids.includes(r));
    })) continue;
    feasible.push({ ids, cash, value });
  }
  return feasible.sort((a,b) => {
    const primary = b.value-a.value || a.cash-b.cash || a.ids.length-b.ids.length;
    if (primary) return primary;
    for (let i=0; i<a.ids.length; i++) {
      if (a.ids[i] !== b.ids[i]) return key(a.ids[i]!) < key(b.ids[i]!) ? -1 : 1;
    }
    return 0;
  });
}

it("matches every forced inclusion and removal under arbitrary constraints and input order", () => {
  fc.assert(fc.property(fc.array(item, {minLength:1,maxLength:10}), fc.nat(24), fc.boolean(),
    (offers, cash, loose) => {
      const cap = loose ? offers.reduce((c,p)=>c+p.cash,0) : cash;
      const feasible = enumerate(offers,cap), winner = feasible[0]!;
      const rows = offers.map((o,i) => {
        const quote = {
          key: name(i), lever:"change", exposure:exposure(o,i), contribution:"1", cost:"0",
          evidence:"input", cashRequired:decimal(BigInt(o.cash)*scale),
          expiresAt:new Date(+now+(o.expires ? 0 : 1000)).toISOString(),
          resourceKeys:o.shared === null ? [] : ["tool"+o.shared],
          requires:o.requires.map(name),
        };
        return { key:key(i), lever:quote.lever, exposure:quote.exposure, experiment:"test", source:"input",
          projectedNet:decimal(BigInt(o.value)*scale), cashRequired:quote.cashRequired,
          objections:[] as string[], ...opportunityTerms(quote) };
      });
      for (const order of [rows,rows.slice().reverse()]) {
        const check: StrategyProposal[] = structuredClone(order);
        const plan = allocateInvestigations(check, BigInt(cap)*scale, mandate, now, null);
        expect(plan.selected).toEqual(winner.ids.map(key));
        expect(plan.best).toBe(BigInt(winner.value)*scale);
        for (const [i, row] of rows.entries()) {
          const p = check.find(q=>q.key===row.key)!;
          const included = feasible.find(v=>v.ids.includes(i));
          expect(plan.including.get(p)).toBe(included ? BigInt(included.value)*scale : undefined);
          if (winner.ids.includes(i)) {
            const alt = feasible.find(v=>!v.ids.includes(i))!;
            expect(p.allocation?.alternative.map(j=>check[j]!.key)).toEqual(alt.ids.map(key));
            expect(p.allocation?.alternativeNet).toBe(decimal(BigInt(alt.value)*scale));
            expect(p.allocation?.foregoneNet).toBe(decimal(BigInt(winner.value-alt.value)*scale));
          } else expect(p.allocation).toBeUndefined();
        }
      }
    }), { numRuns: 500, verbose: true });
}, 30_000);

it("keeps the funded fallback when a raw offer is missing cash or value", () => {
  const rows: StrategyProposal[] = ["fallback","unpriced","no capital proof"].map((key,i) => ({
    key, lever:"change", exposure:key, experiment:"check", source:"input", objections:[],
    projectedNet:i===1 ? null : decimal(BigInt(i+1)*scale),
    cashRequired:i===2 ? null : decimal(scale),
  }));
  const plan = allocateInvestigations(rows,5n*scale,mandate,now,null);
  expect(plan.selected).toEqual(["fallback"]);
  expect(plan.best).toBe(scale);
  for (const invalid of rows.slice(1)) {
    expect(invalid.objections.length).toBeGreaterThan(0);
    expect(plan.including.has(invalid)).toBe(false);
    expect(invalid.allocation).toBeUndefined();
  }
});
