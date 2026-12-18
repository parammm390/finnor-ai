// L9. Stable public measurement IDs. The corresponding original scope,
// clock endpoints and protected strata must be frozen by the registrar.
import assert from "node:assert/strict";

const definitions = [
  [["standbyYield", "obligations"], ["materialEventP95"]],
  [["mandates"], ["failure", "restartP95"]],
  [["staffYield"], ["commitP95", "openP95", "blocked"]],
  [["citedAnswers"], ["failure", "answerP95"]],
  [["savedDocuments"], ["peakMemory", "readbackP95"]],
  [["freshCommits"], ["repeatCpu"]],
  [["rightsChanges"], ["authorizationP95"]],
  [["proofs"], ["proofCpu", "ledgerP95"]],
  [["settlements"], ["destinationP95", "exposure"]],
  [
    ["closures", "computeYield"],
    ["cost", "resultP95"],
  ],
  [["changes"], ["recoveryP95", "productionP95", "verdictP95"]],
  [
    ["sourcingYield", "scenarios", "improvements"],
    ["briefP95", "voteP95", "loss"],
  ],
  [["feasibleDecisions"], ["loss", "reservationP95"]],
  [["profit", "cash", "receipts"], ["financeP95"]],
  [["installationYield", "sustainedSites"], ["firstLiveP95"]],
  [["capacity"], ["cost", "journeyP95", "failure"]],
];
export const measures = definitions.flatMap(([high, low], i) => {
  const capability = i === 15 ? "PROGRAMME" : "C" + String(i + 1).padStart(2, "0");
  return [high, low].flatMap((names, d) =>
    names.map((metric, j) => ({
      id: capability + "-" + (d ? "L" : "H") + (j + 1),
      capability,
      metric,
      higher: d === 0,
    })),
  );
});
assert.equal(new Set(measures.map((m) => m.id)).size, 54);

export const costCategories = [
  "fleet",
  "idle",
  "preparation",
  "storage",
  "network",
  "providers",
  "labor",
  "review",
  "installation",
  "support",
  "maintenance",
  "recovery",
  "deferred",
  "discarded",
  "verification",
  "capital",
];
export const floors = [
  "quality",
  "ordinary",
  "p99",
  "privacy",
  "accessibility",
  "fairness",
  "archives",
  "rollback",
  "trust",
  "freshness",
  "rights",
  "noDuplicate",
  "finance",
  "harm",
  "recovery",
  "absoluteLimits",
];
const nonnegative = (x) => {
  assert(Number.isSafeInteger(x) && x >= 0);
  return x;
};
const positive = (x) => {
  assert(nonnegative(x) > 0);
  return x;
};
const sum = (xs) => xs.reduce((a, b) => nonnegative(a + nonnegative(b)), 0);
const exactKeys = (items, expected) => assert.deepEqual(Object.keys(items).sort(), [...expected].sort());
const quantile = (xs, p) =>
  p > 1 ? Infinity : p <= 0 ? 0 : [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * p) - 1];

// One observation per original unit. Charge every row including censored
// offers and credit the original unit once even after correction.
export function reconstruct(unit, observation, meter, finance) {
  const { start, deadline, weight, severity } = unit;
  positive(weight);
  positive(severity);
  assert(positive(deadline) > nonnegative(start));
  for (const source of [observation, meter, finance]) assert.equal(source.id, unit.id);
  exactKeys(meter.cost, costCategories);
  const cost = sum(Object.values(meter.cost));
  const { status, at, receipt } = observation;
  assert(["accepted", "refused", "failed", "unfinished", "paused", "reversed", "denied"].includes(status));
  if (at !== null) assert(nonnegative(at) >= start);
  if (status === "accepted") assert(receipt && at !== null && observation.localReadback);
  const accepted = status === "accepted" && at <= deadline && !finance.reversed;
  assert(typeof finance.reversed === "boolean");
  const elapsed = accepted ? at - start : Infinity;
  const settled = finance.reconciled === true && finance.tailComplete === true;
  return {
    id: unit.id,
    site: unit.site,
    cluster: unit.cluster,
    accepted,
    elapsed,
    weight,
    cost,
    unit,
    failed: accepted ? 0 : severity,
    observation,
    finance,
    settled,
    meter,
  };
}

function contribution(m, rows) {
  const credit = rows.filter((r) => r.accepted);
  // Count indivisible outcomes once. Only the standby numerator uses
  // registered durations. Severity is independently frozen per offer.
  const quantity = m.metric === "standbyYield" ? sum(credit.map((r) => r.weight)) : credit.length;
  const metered = (name) => sum(rows.map((r) => r.meter[name]));
  const counted = credit.length;
  switch (m.metric) {
    case "installationYield":
      return [counted * 3600000, metered("installationMs")];
    case "sustainedSites":
      return [credit.filter((r) => r.observation.sustained).length, 1];
    case "cost":
      return [sum(rows.map((r) => r.cost)), counted];
    case "standbyYield":
      return [quantity, sum(rows.map((r) => r.cost))];
    case "computeYield":
      return [quantity * 3600000, metered("provisionedMs")];
    case "sourcingYield":
    case "staffYield":
      return [quantity * 3600000, metered("personMs")];
    case "failure":
      return [sum(rows.map((r) => r.failed)), rows.length];
    case "blocked":
      return [metered("blockedMs"), counted];
    case "repeatCpu":
    case "proofCpu":
      return [metered("cpuMicros"), 1];
    case "peakMemory": {
      // Synchronous fleet samples, never a sum of per-process peaks.
      const samples = rows.flatMap((r) => r.meter.residentSamples);
      assert(samples.length > 0);
      const idle = nonnegative(rows[0].unit.idle);
      assert(rows.every((r) => r.meter.matchedIdle === idle && r.unit.idle === idle));
      return [samples.reduce((max, x) => Math.max(max, nonnegative(x) - idle), 0), 1];
    }
    case "loss":
      return [metered("loss"), 1];
    case "exposure":
      return [metered("wrongExposure"), 1];
    default:
      assert(m.higher);
      return [quantity, 1];
  }
}

// Bounded independent site-period clusters. All units within a cluster can
// be dependent. Bonferroni covers both arms, all contrasts, tails and loads.
// Fixed equal cluster sizes allow a bound at the population quantile and at
// its left limit by applying Hoeffding to the within-cluster CDF fractions.
export function estimate(m, clusters, limits, family) {
  assert(!["profit", "cash"].includes(m.metric), "Money requires the consolidated perimeter");
  const n = clusters.length;
  assert(n > 0 && clusters[0].length > 0 && clusters.every((c) => c.length === clusters[0].length));
  const eps = Math.sqrt(Math.log(positive(family) / 0.05) / (2 * n));
  if (m.metric.endsWith("P95")) {
    const times = clusters.flatMap((c) =>
      c.map((r) => {
        if (["PROGRAMME", "C15"].includes(m.capability)) return r.elapsed;
        const clock = r.unit.clocks[m.id];
        assert(positive(clock.deadline) > nonnegative(clock.start));
        if (!r.accepted) return Infinity;
        const end = nonnegative(r.observation.milestones[m.id]);
        assert(end >= clock.start && end <= r.observation.at);
        return end <= clock.deadline ? end - clock.start : Infinity;
      }),
    );
    return {
      estimate: quantile(times, 0.95),
      lower: quantile(times, 0.95 - eps),
      upper: quantile(times, 0.95 + eps),
      p99: quantile(times, 0.99),
      acceptedOnlyP95: times.some(Number.isFinite) ? quantile(times.filter(Number.isFinite), 0.95) : null,
      acceptedOnlyN: times.filter(Number.isFinite).length,
      censored: times.filter((t) => !Number.isFinite(t)).length,
    };
  }
  const terms = clusters.map((rows) => contribution(m, rows));
  // A constant denominator is possible for a fixed book. Accepted counts
  // and realized costs are random, even if the observations all agree.
  const variableDivisor = [
    "installationYield",
    "cost",
    "standbyYield",
    "computeYield",
    "sourcingYield",
    "staffYield",
    "blocked",
  ].includes(m.metric);
  assert(limits.length === 2);
  const [[floor, ceiling], [minimum, maximum]] = limits;
  assert(floor < ceiling);
  assert(floor === 0);
  if (variableDivisor) assert(minimum === 0 && maximum > 0);
  if (!variableDivisor) {
    const fixed = m.metric === "failure" ? clusters[0].length : 1;
    assert(minimum <= fixed && maximum >= fixed);
    limits = [limits[0], [fixed, fixed]];
  }
  const size = clusters[0].length;
  if (m.metric === "installationYield") assert(ceiling >= size * 3600000);
  if (m.metric === "sustainedSites") assert(ceiling >= size);
  if (m.metric === "cost" || m.metric === "blocked") assert(maximum >= size);
  if (m.metric === "failure")
    assert(clusters.every((rows) => sum(rows.map((r) => r.unit.severity)) <= ceiling));
  if (
    m.higher &&
    !["profit", "cash", "installationYield", "computeYield", "staffYield", "sourcingYield"].includes(m.metric)
  ) {
    for (const rows of clusters)
      assert(ceiling >= (m.metric === "standbyYield" ? sum(rows.map((r) => r.weight)) : size));
  }
  if (["computeYield", "staffYield", "sourcingYield"].includes(m.metric)) assert(ceiling >= size * 3600000);
  const intervals = limits.map(([lo, hi], i) => {
    assert(Number.isSafeInteger(lo) && Number.isSafeInteger(hi) && lo <= hi);
    assert(lo >= 0);
    let total = 0;
    for (const pair of terms) {
      const x = pair[i];
      assert(Number.isSafeInteger(x) && lo <= x && x <= hi, "Outside registered range");
      total += x;
      assert(Number.isSafeInteger(total));
    }
    const mean = total / n;
    return [mean, Math.max(lo, mean - eps * (hi - lo)), Math.min(hi, mean + eps * (hi - lo))];
  });
  assert.equal(intervals.length, 2);
  const [[x, l, u], [y, a, b]] = intervals;
  if (a <= 0) return { estimate: y > 0 ? x / y : null, lower: null, upper: null };
  return { estimate: x / y, lower: l / (l < 0 ? a : b), upper: u / (u < 0 ? b : a) };
}

export function decide(m, candidate, reference) {
  if (
    ![candidate.lower, candidate.upper, reference.lower, reference.upper].every(Number.isFinite) ||
    reference.lower <= 0 ||
    reference.estimate <= 0
  )
    return "UNSCORED";
  const pass = m.higher ? candidate.lower >= 100 * reference.upper : 100 * candidate.upper <= reference.lower;
  if (pass) return "MET";
  return (
    m.higher ? candidate.estimate >= 100 * reference.estimate : 100 * candidate.estimate <= reference.estimate
  )
    ? "INCONCLUSIVE"
    : "FAILED";
}

export function exactDollars(value) {
  assert(Number.isSafeInteger(value) || typeof value === "string" && /^(?:0|-?[1-9][0-9]{0,37})$/.test(value), "Invalid exact USD");
  return BigInt(value);
}

export function firmYear(m, rows, expected) {
  assert(["profit", "cash"].includes(m.metric));
  if (!expected.length || rows.length !== expected.length
      || new Set(expected).size !== expected.length
      || new Set(rows.map(r => r.id)).size !== expected.length
      || rows.some(r => !r.settled || r.finance.disputed || !expected.includes(r.id))) return null;
  return rows.reduce((total, r) => total + exactDollars(r.finance[m.metric]), 0n).toString();
}

export function decideFirmYear(m, candidate, reference) {
  if (candidate === null || reference === null) return "UNSCORED";
  const value = BigInt(candidate), base = BigInt(reference);
  if (base <= 0n || (m.metric === "profit" && base < 1_000_000_000_000n)) return "UNSCORED";
  return value >= 100n * base && (m.metric !== "profit" || value >= 100_000_000_000_000n) ? "MET" : "FAILED";
}
