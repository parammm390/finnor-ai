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
