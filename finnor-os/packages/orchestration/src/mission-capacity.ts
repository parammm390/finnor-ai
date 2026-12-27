import type { AcceptedMandate, MissionRecords } from "../../shared-types/src/mandate-v1";
import type { CapacityComparison, MissionPolicyState, StrategyProposal } from "../../shared-types/src/mission-ports";
import { fixed, decimal } from "./mandate-intake";
import { restriction } from "./mission-policy";

type Capacity = NonNullable<MissionRecords["capacity"]>;

/** Enumerate indivisible requests, never sell a slot twice. The offer grants
 * a second scheduling option for one buyer. It does not commit that buyer.
 * Keeping the original schedule is feasible after either answer. */
function schedule(facts: Capacity, accepted: boolean, cash: bigint) {
  const load = facts.slots.map(() => 0), buyers: string[] = [];
  let best = { value: 0n, buyers: [] as string[], spend: 0n, backup: false };
  const { backup, requests, test } = facts;
  function visit(i: number, value: bigint, useBackup: boolean) {
    const spend = backup && useBackup ? fixed(backup.useCost) : 0n;
    if (spend > cash) return;
    if (i === requests.length) {
      const net = value - spend;
      if (net > best.value || net === best.value && spend < best.spend)
        best = { value: net, buyers: [...buyers], spend, backup: useBackup };
      return;
    }
    visit(i+1,value,useBackup);
    const r = requests[i]!;
    const days = accepted && r.buyer === test.buyer ? [r.day,test.alternateDay] : [r.day];
    for (const day of days) {
      const n = day - 1, total = load[n]! + r.slots;
      const extra = total > facts.slots[n]!;
      if (extra && (!backup || backup.day !== day || total > facts.slots[n]! + backup.slots)) continue;
      buyers.push(r.buyer);
      load[n] = total;
      visit(i+1, value + fixed(r.contribution) - (day === r.day ? 0n : fixed(test.discount)), useBackup || extra);
      load[n] = total - r.slots;
      buyers.pop();
    }
  }
  visit(0,0n,false);
  return best;
}

export function compareCapacity(facts: Capacity, m: AcceptedMandate, headroom: bigint | null, contact: boolean,
  policy?: MissionPolicyState): CapacityComparison {
  const { test } = facts, unit = fixed("1"), cost = fixed(test.cost), p = fixed(test.probability);
  const cash = headroom ?? 0n;
  const fallback = schedule(facts, false, cash);
  const alternative = schedule(facts, true, cash - cost);
  // If the test would strand the fallback it cannot be purchased.
  const preserved = cash >= cost + fallback.spend;
  const accepted = alternative.value > fallback.value ? alternative : fallback;
  const expected = fallback.value + (accepted.value - fallback.value) * p / unit - cost;
  const improves = expected > fallback.value && preserved;
  const contactAllowed = contact && !restriction("contact", m.basis?.reservedDecisions, policy);
  const hold = !m.period || m.reportingCurrency !== facts.currency || headroom === null || cash < 0n ||
    restriction("capacity", m.basis?.reservedDecisions, policy);
  const choice = hold ? "hold" : improves ? contactAllowed ? "test" : "permission" : fallback.value > 0n ? "act" : "hold";
  const exposure = choice === "test" ? cost + (fallback.spend > accepted.spend ? fallback.spend : accepted.spend) : fallback.spend;
  const rationale = choice === "permission" ? "Request buyer contact permission. Keep the fallback available."
    : choice === "test" ? "The test improves expected contribution after its cost and preserves the fallback."
    : choice === "act" ? preserved ? "The fallback matches or beats testing after its cost." : "Testing would strand the funded fallback."
    : "Check capacity, permitted scope, currency and funding before proceeding.";
  return { version: 1, source: facts.source, choice, fallback: decimal(fallback.value), fallbackBuyers: fallback.buyers,
    usesBackup: fallback.backup, ifAccepted: decimal(accepted.value), acceptedBuyers: accepted.buyers,
    ifRejected: decimal(fallback.value), expected: decimal(expected), testBuyer: test.buyer, exposure: decimal(exposure),
    contactAllowed, rationale };
}

export function capacityProposal(c: CapacityComparison): StrategyProposal {
  return { key: "capacity/schedule", activity: "capacity", lever: "Capacity", source: c.source,
    exposure: "capacity", cashRequired: c.exposure, objections: [], experiment: c.rationale,
    projectedNet: c.choice === "hold" ? null : c.choice === "test" ? c.expected : c.fallback };
}
