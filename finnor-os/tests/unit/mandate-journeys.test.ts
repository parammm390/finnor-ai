import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { compareJourneys, type ActivitySource } from "../../packages/orchestration/src/mandate-journeys";
import { JourneyComparison } from "../../packages/shared-types/src/mission-evidence";

const companyId = randomUUID();
const at = "2025-06-15T00:00:00Z";
function source(rows: unknown[]): ActivitySource {
  return { companyId, content: JSON.stringify(rows), origin: { sourceId: randomUUID(), versionId: randomUUID(),
    contentHash: "a".repeat(64), asOf: at, knownAt: at, expiresAt: null, derivedFrom: [] } };
}

// One register, one software log and a differently ordered downstream export.
function history() {
  const work = [], requests = [], results = [];
  for (const day of [1,2,3]) for (const [lane,route] of ["west","east"].entries()) for (const n of [0,1]) {
    const key = { process: "fit", caseId: [day,route,n].join("-") };
    const time = (h: number) => new Date(Date.UTC(2025,4,day,h+n*4)).toISOString();
    work.push({ ...key, route, startedAt: time(1), finishedAt: time(lane + 2), operatorId: "staff" + n });
    requests.push({ ...key, route, requestedAt: time(0), currency: "GBP", maxContribution: "90" });
    results.push({ ...key, occurredAt: time(4), status: "delivered", currency: "GBP", contribution: lane ? "60" : "80" });
  }
  return { work, requests, results };
}

function compare(h: ReturnType<typeof history>) {
  const sources = [source(h.work), source(h.requests), source(h.results.reverse())];
  const initial = compareJourneys(sources, "GBP", [], 2).journeys;
  expect(initial[0]?.forecast.revision).toBe(3);
  expect(initial[0]?.outcomes).toEqual([]);
  expect(initial[0]?.routes[0].observedContribution).toBeNull();
  const observed = compareJourneys(sources.reverse(), "GBP", initial, 3).journeys[0];
  expect(observed?.forecast).toEqual(initial[0]?.forecast);
  return JourneyComparison.parse(observed);
}

it("detects a reversal on the newest comparable shift while the total is still favorable", () => {
  const h = history();
  for (const row of h.results) if (row.caseId.startsWith("3-west")) row.contribution = "50";
  const d = compare(h);
  expect(d).toMatchObject({ lower: "60", upper: "60", latestBlock: "-20", blocks: 3, choice: "protect_access" });
});

it("bounds unobserved dispositions and distinguishes a recorded zero from silence", () => {
  const h = history();
  h.results = h.results.filter(r => !r.caseId.includes("west"));
  const d = compare(h);
  expect(d).toMatchObject({ lower: "-360", upper: "180", choice: "measure" });
  expect(d.routes[0].observedContribution).toBeNull();
  h.results.push({ ...h.results[0]!, caseId: "1-west-0", contribution: "0", status: "refused" });
  expect(compare(h).routes[0]).toMatchObject({ observedContribution: "0", refused: 1, unresolved: 5 });
});

it("rejects disjoint staffing, unmatched prices, mixed books and conflicting or premature outcomes", () => {
  expect(compare(history()).choice).toBe("test_faster");
  const alone = history();
  alone.work.forEach(t => { if (t.route === "west") t.operatorId = "only"; });
  expect(compare(alone).choice).toBe("measure");
  const mismatch = history();
  mismatch.requests[0]!.maxContribution = "91";
  expect(compare(mismatch)).toMatchObject({ choice: "test_faster", quoteSensitivity: "1", lower: "119", upper: "121" });
  mismatch.requests[0]!.maxContribution = "300";
  expect(compare(mismatch).choice).toBe("recheck");
  const money = history();
  money.results[1]!.currency = "CAD";
  expect(compare(money).choice).toBe("recheck");
  const disputed = history();
  disputed.results.push({ ...disputed.results[1]!, contribution: "89" });
  expect(compare(disputed).choice).toBe("recheck");
  const future = history();
  future.results[0]!.occurredAt = "2025-06-30T10:00:00Z";
  expect(compare(future).choice).toBe("recheck");
});

it("keeps an unobserved company separate, coalesces duplicates and refuses partial overflow", () => {
  const h = history(), jobs = source(h.work), orders = source(h.requests), bank = source(h.results);
  const logs = [jobs,orders,bank];
  const locked = compareJourneys(logs,"GBP",[],1).journeys;
  expect(compareJourneys([jobs,orders,{ ...bank, companyId: randomUUID() }],"GBP",locked,2).journeys[0]?.choice).toBe("measure");
  expect(compareJourneys([...logs,source(h.results)],"GBP",locked,2).journeys[0]?.lower).toBe("120");
  expect(compareJourneys([...logs,source(Array(4096).fill(h.results[0]))],"GBP",locked,2)).toEqual({ limited: true, journeys: [] });
});

it("identifies an intake row whose missing outcome can settle the sign", () => {
  const h = history();
  h.results = h.results.filter(r => r.caseId !== "1-west-0");
  for (const row of h.results) if (row.caseId.includes("west")) row.contribution = "70";
  const observed = compare(h);
  expect(observed).toMatchObject({ lower: "-10", upper: "80", choice: "measure",
    probe: { row: 1, route: "west", ceiling: "90", above: "10" } });
});

it("quarantines mixed exports and identifies the conflicting version", () => {
  const h = history();
  const sources = [source(h.work), source(h.requests), source(h.results)];
  const first = compareJourneys(sources,"GBP",[],0);
  const mixed = source([h.requests[0], h.results[1]]);
  const fresh = compareJourneys([...sources, mixed], "GBP", first.journeys, 1);
  expect(fresh.journeys[0]).toMatchObject({ choice: "recheck", disputed: [mixed.origin.versionId], lower: null });
});

it("withdraws version-bound capacity and estimates while retaining an independent proposal", async () => {
  const { currentRecords } = await import("../../packages/orchestration/src/mandate-research");
  const { MissionProfile } = await import("../../packages/shared-types/src/mandate-v1");
  const { origin } = source([]);
  const evidence = "evidence_source_version:" + origin.versionId;
  const buyer = randomUUID();
  const profile = MissionProfile.parse({ version: 1, root: null,
    basis: { companyId, reportingEntityId: "operating", perimeter: "local", accountingBasis: "accrual", currency: "GBP" },
    capacity: { source: evidence, currency: "GBP", slots: [2,3], backup: null,
      requests: [{ buyer, day: 1, slots: 3, contribution: "15" }],
      test: { buyer, alternateDay: 2, discount: "1", cost: "1", probability: "0.3" } },
    opportunities: [evidence, "Separate record"].map((basis,i) => ({ key: "plan"+i, evidence: basis,
      exposure: "local", lever: "Pricing", contribution: "8", cashRequired: "5", cost: "4" })) });
  const available = { origins: [origin], limited: false, journeys: [], recheckAt: null };
  expect(currentRecords(profile, available)).toEqual(profile);
  const revoked = currentRecords(profile, { ...available, origins: [] });
  expect(revoked?.capacity).toBeUndefined();
  expect(revoked?.opportunities).toEqual([profile.opportunities![1]]);
});

it("catches a staffing reversal even with the same operators and faster service", () => {
  const h = history();
  for (const [i, ticket] of [...h.work].entries()) {
    const first = ticket.operatorId === "staff0";
    const fast = ticket.route === "west";
    const result = h.results[i]!;
    result.contribution = String((first ? 80 : 30) - (fast ? 5 : 0));
    if (first === fast) {
      const caseId = "extra-" + ticket.caseId;
      h.work.push({ ...ticket, caseId });
      h.requests.push({ ...h.requests[i]!, caseId });
      h.results.push({ ...result, caseId });
    }
  }
  // Each day fast totals 175 and slow 140. Both operators lose 5 on fast.
  const decision = compare(h);
  expect(decision).toMatchObject({ lower: "105", upper: "105", choice: "protect_access",
    staffing: { operators: 2, days: 3, worse: 6, better: 0, tied: 0 } });
  expect(JSON.stringify(decision)).not.toContain("staff0");
});
