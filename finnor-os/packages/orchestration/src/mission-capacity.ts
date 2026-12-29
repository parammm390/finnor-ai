import type { AcceptedMandate, MissionRecords } from "../../shared-types/src/mandate-v1";
import type { CapacityComparison, MissionPolicyState, StrategyProposal } from "../../shared-types/src/mission-ports";
import { fixed, decimal } from "./mandate-intake";
import { restriction } from "./mission-policy";
import type { CapacityDecision, CapacityFacts, MissionDecisionReceipt, MissionRecall } from "@finnor/memory";

/** Evaluate two indivisible orders in minor units. Information has option
 * value only when the split improves on the surviving fallback. Compare
 * exact expected values before rounding for display. Ties avoid a test. */
export function assessCapacity(f: CapacityFacts): CapacityDecision {
  const { firstContributionMinor: a, secondContributionMinor: b, quote, acceptanceBps, testCostMinor } = f;
  const shortfall = f.firstSlots + f.secondSlots - f.dayOneSlots;
  let immediate: CapacityDecision["immediate"] = a >= b ? "first" : "second";
  let now = Math.max(a, b);
  if (shortfall <= 0) {
    immediate = "both";
    now = a + b;
  } else if (quote.status === "available" && quote.slots >= shortfall && a + b - quote.priceMinor > now) {
    immediate = "both_with_backup";
    now = a + b - quote.priceMinor;
  }
  const split = f.secondSlots <= f.dayTwoSlots ? a + b - f.dayTwoDiscountMinor : 0;
  const rate = BigInt(acceptanceBps);
  const units = 10_000n;
  const delta = rate * BigInt(Math.max(0, split - now)) - units * BigInt(testCostMinor);
  const testWins = delta > 0n;
  const recommendation = testWins ? (f.mayProposeTest ? "test" : "request_permission") : "act";
  const advantageMinor = Number(testWins ? delta : -delta) / Number(units);
  const testExpectedMinor = Number(BigInt(now) * units + delta) / Number(units);
  // At this fallback value the expected improvement just pays for the
  // test. Integer division gives the largest acceptable quote in cents.
  const priceLimit = rate > 0n && split > 0
    ? a + b - split + Number(BigInt(testCostMinor) * units / rate) : null;
  const canFlipByPrice = shortfall > 0 && priceLimit !== null && priceLimit < Math.min(a, b);
  let reversal = "Reassess if the second-day capacity, discount, test cost or acceptance evidence changes.";
  if (canFlipByPrice) {
    reversal = testWins
      ? `A reviewed quote for at least ${shortfall} slots at or below ${usd.format(priceLimit / 100)} makes acting preferable or tied.`
      : `Withdrawal or a price of ${usd.format((priceLimit + 1) / 100)} or more makes the test preferable.`;
  }
  if (recommendation === "request_permission") {
    reversal = "A current grant covering the exact buyer inquiry and test cost would restore the test proposal.";
  }
  const dueAt = quote.status === "available" && Date.parse(quote.expiresAt) < Date.parse(f.dueAt)
    ? quote.expiresAt : f.dueAt;
  return {
    kind: "projected_contribution", calculationVersion: 1, backupPriceLimitMinor: canFlipByPrice ? priceLimit : null,
    currency: f.currency, recommendation, immediate,
    strongestRejected: testWins ? "act" : "test", immediateMinor: now, testExpectedMinor, advantageMinor,
    reason: recommendation === "request_permission"
      ? "Testing has the higher expected contribution. The inquiry lacks current permission."
      : testWins
        ? "The fallback survives. Expected improvement from a discounted second day exceeds the test cost."
        : "The extra value of learning whether the second day works does not exceed the test cost.",
    reversal,
    nextDuty: recommendation === "request_permission"
      ? "Preserve the fallback and obtain permission for the buyer inquiry and its cost before any outreach."
      : recommendation === "test"
        ? "Preserve the fallback. Verify liquidity and obtain required approvals before testing day-two acceptance."
        : "Verify the selected slots, obligations, liquidity and required approvals before commitment.",
    dueAt, verifiedCash: null, verifiedIncrementalProfit: null, executionAuthorityGranted: false,
  };
}

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 4 });
function describe({ decision: d }: MissionDecisionReceipt) {
  return `Acting projects ${usd.format(d.immediateMinor / 100)}. Testing projects ${usd.format(d.testExpectedMinor / 100)} after cost. ${d.reason}`;
}

/** An explanation for the authorized reader only. Avoid describing stale
 * decisions as current, even during the interval before a new plan exists. */
export function explainCapacity(receipts: MissionDecisionReceipt[], historical: boolean): MissionRecall["explanation"] {
  const [current, previous] = receipts;
  if (!current) return;
  const changes: string[] = [];
  if (previous) {
    const before = previous.facts, now = current.facts;
    if (now.quote.status === "withdrawn" && before.quote.status === "available") {
      changes.push(`The backup at ${usd.format(before.quote.priceMinor / 100)} was withdrawn.`);
    } else if (now.quote.status === "available" && before.quote.status === "withdrawn") {
      changes.push(`Backup returned at ${usd.format(now.quote.priceMinor / 100)}.`);
    } else if (now.quote.status === "available" && before.quote.status === "available") {
      if (now.quote.priceMinor !== before.quote.priceMinor) changes.push(
        `Backup changed from ${usd.format(before.quote.priceMinor / 100)} to ${usd.format(now.quote.priceMinor / 100)}.`);
      if (now.quote.slots !== before.quote.slots) changes.push(`Backup changed from ${before.quote.slots} to ${now.quote.slots} slots.`);
    }
    if (before.mayProposeTest !== now.mayProposeTest) changes.push(now.mayProposeTest
      ? "The buyer inquiry is eligible for review again." : "Permission for the buyer inquiry is no longer available.");
    if (before.demandSource.versionId !== now.demandSource.versionId) changes.push("The reviewed order terms changed.");
  }
  return { ...(previous ? { previous: describe(previous) } : {}), ...(changes.length ? { change: changes.join(" ") } : {}),
    assessment: describe(current), reversal: current.decision.reversal, nextDuty: current.decision.nextDuty,
    dueAt: current.decision.dueAt, asKnownAt: current.decidedAt, historical };
}

type Capacity = NonNullable<MissionRecords["capacity"]>;

/** Enumerate indivisible requests, never sell a slot twice. The offer grants
 * a second scheduling option for one buyer. It does not commit that buyer.
 * Keeping the original schedule is feasible after either answer. */
function schedule(facts: Capacity, accepted: boolean, cash: bigint) {
  const load = facts.slots.map(() => 0), buyers: string[] = [];
  let best = { value: 0n, buyers: [] as string[], spend: 0n, backup: false };
  const { backup, requests, test } = facts;
  const backupCost = backup ? fixed(backup.useCost) : 0n;
  const contributions = requests.map(r => fixed(r.contribution));
  function visit(i: number, value: bigint, useBackup: boolean) {
    const spend = useBackup ? backupCost : 0n;
    if (spend > cash) return;
    if (i === requests.length) {
      const net = value - spend;
      if (net > best.value || net === best.value && spend < best.spend)
        best = { value: net, buyers: [...buyers], spend, backup: useBackup };
      return;
    }
    visit(i+1,value,useBackup);
    const r = requests[i]!;
    const days = accepted && test && r.buyer === test.buyer ? [r.day,test.alternateDay] : [r.day];
    for (const day of days) {
      const n = day - 1, total = load[n]! + r.slots;
      const extra = total > facts.slots[n]!;
      if (extra && (!backup || backup.day !== day || total > facts.slots[n]! + backup.slots)) continue;
      buyers.push(r.buyer);
      load[n] = total;
      visit(i+1, value + contributions[i]! - (day === r.day ? 0n : fixed(test!.discount)), useBackup || extra);
      load[n] = total - r.slots;
      buyers.pop();
    }
  }
  visit(0,0n,false);
  return best;
}

// No proposed test or response model is required. Relax one promise at
// a time in a copy of the order book, then re-solve the entire schedule.
// This is an opportunity ceiling before concessions. Tied witnesses all
// survive. No changed promise can enter the executable fallback.
function discoverFlexibility(facts: Capacity, fallback: ReturnType<typeof schedule>, cash: bigint) {
  let ceiling = 0n, movesCompared = 0;
  const candidates: NonNullable<CapacityComparison["flexibility"]>["candidates"] = [];
  for (const order of facts.requests) {
    for (let day = 1; day <= facts.slots.length; day++) {
      if (day === order.day) continue;
      movesCompared++;
      const requests = facts.requests.map(r => r === order ? { ...r, day } : r);
      const gain = schedule({ ...facts, requests }, false, cash).value - fallback.value;
      if (gain <= 0n || gain < ceiling) continue;
      if (gain > ceiling) candidates.length = 0;
      ceiling = gain;
      candidates.push({ buyer: order.buyer, fromDay: order.day, toDay: day });
    }
  }
  return { candidates, movesCompared, incrementalCeiling: decimal(ceiling) };
}

export function explainFlexibility(f: NonNullable<CapacityComparison["flexibility"]>) {
  const first = f.candidates[0];
  return first ? "Check whether order timing can move from day " + first.fromDay + " to day " + first.toDay +
    ". Maximum extra contribution before concessions " + f.incrementalCeiling +
    (f.candidates.length > 1 ? " across " + f.candidates.length + " tied alternatives" : "") +
    ". Verify terms, authority and costs. No acceptance probability is known."
    : "None of the " + f.movesCompared + " single date changes improves the funded schedule even before concessions.";
}

export function compareCapacity(facts: Capacity, m: AcceptedMandate, headroom: bigint | null, contact: boolean,
  policy?: MissionPolicyState): CapacityComparison {
  const { test } = facts;
  const cash = headroom ?? 0n;
  const fallback = schedule(facts, false, cash);
  const hold = !m.period || m.reportingCurrency !== facts.currency || headroom === null || cash < 0n ||
    restriction("capacity", m.basis?.reservedDecisions, policy);
  if (!test) {
    const flexibility = hold ? undefined : discoverFlexibility(facts, fallback, cash);
    // A locally superior overflow quote can destroy value if it consumes
    // the money a different activity needs. Submit both exclusive options.
    const own = !hold && fallback.spend > 0n ? schedule(facts, false, 0n) : null;
    const internal = own && own.value > 0n ? { contribution: decimal(own.value), buyers: own.buyers,
      flexibility: discoverFlexibility(facts, own, 0n) } : undefined;
    return { version: 1, source: facts.source, choice: hold || fallback.value <= 0n ? "hold" : "act",
      fallback: decimal(fallback.value), fallbackBuyers: fallback.buyers, usesBackup: fallback.backup,
      ifRejected: decimal(fallback.value), ifAccepted: decimal(fallback.value), acceptedBuyers: fallback.buyers,
      exposure: decimal(fallback.spend), contactAllowed: false, expected: null, flexibility, internal,
      rationale: flexibility ? explainFlexibility(flexibility) : "Check current capacity rights, funds and currency." };
  }
  const unit = fixed("1"), cost = fixed(test.cost), p = fixed(test.probability);
  const alternative = schedule(facts, true, cash - cost);
  // If the test would strand the fallback it cannot be purchased.
  const preserved = cash >= cost + fallback.spend;
  const accepted = alternative.value > fallback.value ? alternative : fallback;
  const expected = fallback.value + (accepted.value - fallback.value) * p / unit - cost;
  const improves = expected > fallback.value && preserved;
  const contactAllowed = contact && !restriction("contact", m.basis?.reservedDecisions, policy);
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

export function capacityAlternatives(c: CapacityComparison): StrategyProposal[] {
  const proposal = capacityProposal(c);
  if (!c.internal || c.choice === "hold") return [proposal];
  return [proposal, { ...proposal, key: "capacity/internal", lever: "Internal capacity",
    projectedNet: c.internal.contribution, cashRequired: "0", experiment: explainFlexibility(c.internal.flexibility) }];
}
