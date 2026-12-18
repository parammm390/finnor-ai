// L3. A finite single-service mandate. The buyer specifies performance and
// qualification requirements. A supplier describes available capacity. Neither
// supplies a winning answer, a scenario-specific recommendation or a grant.
import { z } from "zod";
import { commonAction } from "./commercial-inquiry";

const name = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
const performance = z.object({
  product: name, destination: name, units: z.int().positive(),
  at: z.iso.datetime({precision: 3}), qualifications: z.array(name).max(32),
});
export const serviceMarket = z.object({
  requirements: z.array(performance.extend({ history: name }).strict()).min(1).max(64),
  capacity: z.array(performance.extend({ id: name, source: name }).strict()).min(1).max(32),
}).strict();

export function servicePolicies(market: z.infer<typeof serviceMarket>, histories: string[], commitment: string, substitutes: Set<string>) {
  const { requirements, capacity } = market;
  if (new Set(capacity.map(c => c.id)).size !== capacity.length ||
      new Set(requirements.map(r => r.history)).size !== requirements.length ||
      requirements.length !== histories.length || requirements.some(r => !histories.includes(r.history))) {
    throw new RangeError("Ambiguous service roster");
  }
  const available = requirements.map(r => ({
    history: r.history,
    moves: capacity.filter(c => c.product === r.product && c.destination === r.destination
      && c.units >= r.units && commitment <= c.at && c.at <= r.at
      && r.qualifications.every(q => c.qualifications.includes(q))).map(c => c.id).sort(),
  })).sort((a,b) => a.history.localeCompare(b.history));
  // A separately priced substitute cannot silently become a free incumbent.
  const rows = available.map(r => ({ ...r, moves: r.moves.filter(id => !substitutes.has(id)) }));
  function branch(group: typeof rows, answer: number) {
    const { move, conflict } = commonAction(group);
    return { answer, members: group.map(r => r.history), fulfilment: move, conflict,
      relief: 0, source: capacity.find(c => c.id === move)?.source ?? null };
  }
  const none = [branch(rows, 0)];
  const full = rows.map((r, i) => branch([r], i));
  // If a two-message policy exists, the two chosen services cover the
  // roster. Assign overlaps to the first. Exhaust all ordered first moves.
  let binary = none;
  if (!none[0]!.fulfilment) {
    for (const id of capacity.map(c => c.id).sort()) {
      const left = rows.filter(r => r.moves.includes(id));
      if (!left.length) continue;
      const right = rows.filter(r => !r.moves.includes(id));
      if (right.length && commonAction(right).move) {
        binary = [branch(left, 0), branch(right, 1)];
        break;
      }
    }
  }
  return { none, binary, full, rows: available };
}
