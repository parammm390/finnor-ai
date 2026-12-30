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

// Regression property
it("recovers the route difference from a complete daily control without inventing customer outcomes", () => {
  const h = history();
  const days = [1,2,3].map(day => ({
    intakeDay: "2025-05-0" + day, process: "fit", currency: "GBP", totalContribution: "320",
    caseIds: [...h.requests.filter(x => x.caseId.startsWith(day + "-")).map(x => x.caseId), "skip" + day, "late" + day],
  }));
  for (const day of [1,2,3]) {
    for (const [i, route] of ["west","east"].entries()) {
      h.requests.push({ ...h.requests[(day-1)*4]!, route, caseId: (i ? "late" : "skip") + day });
      if (i) h.results.push({ ...h.results[(day-1)*4]!, caseId: "late" + day, contribution: "30" });
    }
  }
  const run = (rows: unknown[], both = false) => {
    const sources = [source(h.work), source(h.requests), source(h.results.filter(r => !both || !r.caseId.startsWith("late"))), source(rows)];
    const first = compareJourneys(sources,"GBP",[],1);
    return JourneyComparison.parse(compareJourneys(sources.reverse(),"GBP",first.journeys,2).journeys[0]);
  };
  const closed = run(days);
  // Known west 160, east 150. Unallocated 10 must sit on west.
  expect(closed).toMatchObject({ lower: "60", upper: "60", choice: "test_faster" });
  expect(closed.routes[0]).toMatchObject({ observedContribution: "480", unresolved: 3, refused: 0 });
  const outside=source([...h.requests.map(r=>({ref:r.caseId,stamp:r.requestedAt})),{ref:"omitted",stamp:at}]);
  const wider=[source(h.work),source(h.requests),source(h.results),source(days),outside];
  const pre=compareJourneys(wider,"GBP",[],1).journeys;
  expect(compareJourneys(wider,"GBP",pre,2).journeys[0]).toMatchObject({
    choice:"measure",perimeter:{status:"unavailable",frames:[outside.origin.versionId]}});
  expect(run(days,true)).toMatchObject({ lower: "0", upper: "240", choice: "measure" });
  expect(run(days.map(d => ({ ...d, totalContribution: "309.999999999999" }))).choice).toBe("recheck");
  expect(run(days.map(d => ({ ...d, caseIds: [...d.caseIds.slice(1), "substitute"] }))).choice).toBe("recheck");
});

function skewed() {
  const h = history();
  for (const [i, job] of [...h.work].entries()) {
    if ((job.operatorId === "staff0") !== (job.route === "west")) continue;
    const caseId = "other-" + job.caseId;
    h.work.push({ ...job, caseId });
    h.requests.push({ ...h.requests[i]!, caseId });
    h.results.push({ ...h.results[i]!, caseId });
  }
  return h;
}

// Regression property
it("withholds a route advantage when the same staff select very different shares of each queue", () => {
  const d = compare(skewed());
  expect(d.staffing?.better).toBe(6);
  expect(d.lower).toBe("180");
  expect(d.choice).toBe("measure");
});

it("bounds every assignment at the decision threshold including ties and outward rounding", async () => {
  const { pairedTail } = await import("../../packages/orchestration/src/mandate-split");
  const enumeration = (v: bigint[]) => {
    let total = 0, counts = 0, signs = 0;
    for (let k=0; k<2**v.length; k++) {
      const subset = v.filter((_,i) => k & (1<<i));
      counts += Number(subset.reduce((s,x) => s+x,0n) <= 0n);
      signs += Number(subset.reduce((s,x) => s+Math.sign(Number(x)),0) <= 0);
      total++;
    }
    return Math.min(1, 2*counts/(total*0.9), 20*signs/total);
  };
  for (let i=0; i<24; i++) {
    const small = Array.from({ length: 10 }, (_,k) => BigInt((k*k+i*7)%13 - i%6));
    const large = small.map((x,j) => x*10n**24n+BigInt(j));
    const exact = enumeration(small), rounded = pairedTail(large);
    expect(pairedTail(small).passes).toBe(exact <= .01);
    expect(Number(pairedTail(small).display)).toBeCloseTo(exact,5);
    expect(Number(rounded.display)+1e-12).toBeGreaterThanOrEqual(enumeration(large));
    if (rounded.passes) expect(enumeration(large)).toBeLessThanOrEqual(.01);
  }
  expect(pairedTail([...Array(31).fill(4n),-90n]).passes).toBe(true);
  expect(pairedTail(Array(64).fill(0n)).passes).toBe(false);
});

it("binds blind pairs before routing and refuses a late, altered or replacement witness", () => {
  const h = skewed();
  const raw = [source(h.work),source(h.requests),source(h.results)];
  const time = (day: number) => new Date(Date.UTC(2025,6,day)).toISOString();
  const observed = (rows: unknown[],day: number): ActivitySource => {
    const s = source(rows);
    return { ...s, versionNumber: 1, committedAt: time(day), origin: { ...s.origin, asOf: time(day), knownAt: time(day) } };
  };
  const incoming = Array.from({length: 20},(_,i) => ({ process: "fit", caseId: "cust"+i, queuedAt: time(1),
    operatorId: i<10 ? "one" : "two", maxContribution: "100", currency: "GBP" }));
  const q = observed(incoming,2), history = [...raw,q];
  const first = compareJourneys(history,"GBP",[],1).journeys;
  const ctx = { workId: randomUUID(), locks: new Map(), now: time(3), until: time(12) };
  expect(compareJourneys(history,"GBP",first,2,ctx).journeys[0]?.split?.plan).toBeUndefined();
  const pre = compareJourneys(history,"GBP",first,2,{ ...ctx, draw: () => true }).journeys;
  const plan = pre[0]!.split!.plan!;
  expect(plan.pairs.flat().sort((a,b) => a-b)).toEqual(incoming.map((_,i) => i+1));
  const assigned = plan.pairs.flatMap(pair => pair.map((n,j) => ({ process: "fit", caseId: incoming[n-1]!.caseId,
    assignedAt: time(5), assignedRoute: j ? "east" : "west" })));
  const ends = assigned.map(({ caseId, process, assignedRoute },i) => ({ caseId, process, closedAt: time(7),
    servedRoute: i === 0 ? "east" : assignedRoute, currency: "GBP", status: "delivered", contribution: i%2 ? "50" : "90" }));
  const dispatch = observed(assigned,6), paid = observed(ends,8);
  const lock = { revision: 3, committedAt: time(4), dispatch: dispatch.origin.versionId, result: paid.origin.versionId };
  const check = (more: ActivitySource[], now = time(10)) => {
    const run = compareJourneys([...more,...raw],"GBP",pre,3,{ ...ctx, now,
      locks: new Map([[companyId+"/fit",lock]]), draw: () => { throw new Error("Redraw"); } });
    return JourneyComparison.parse(run.journeys[0]);
  };
  expect(check([paid,dispatch,q])).toMatchObject({ choice: "test_faster", split: { plan,
    result: { crossovers: 1, lower: "400", upper: "400" } } });
  const changed = (s: ActivitySource, rows: unknown[]) => ({ ...s, content: JSON.stringify(rows) });
  for (const candidate of [
    [q,dispatch], [q,paid], [dispatch,paid], [], [q,dispatch,paid,paid], [q,dispatch,observed(ends,8)],
    [q,dispatch,{ ...paid,committedAt: time(6) }], [q,{ ...dispatch, committedAt: time(3) },paid],
    [q,dispatch,{ ...paid,versionNumber: 2 }], [q,dispatch,{ ...paid,companyId: randomUUID() }],
    [q,dispatch,{ ...paid,origin: { ...paid.origin, expiresAt: time(10) } }],
    [q,dispatch,{ ...paid,origin: { ...paid.origin, derivedFrom: [dispatch.origin.versionId] } }],
    [q,changed(dispatch,assigned.slice(1)),paid],
    [q,changed(dispatch,assigned.map(x => ({ ...x,assignedAt: time(4) }))),paid],
    [q,changed(dispatch,assigned.map(x => ({ ...x,assignedRoute: "east" }))),paid],
    [q,dispatch,changed(paid,ends.map(x => ({ ...x,closedAt: time(6) })))],
    [q,dispatch,changed(paid,ends.map(x => ({ ...x,servedRoute: "east" })))],
    [q,dispatch,changed(paid,[...ends,ends[0]])], [q,dispatch,changed(paid,ends.map(x => ({ ...x,currency: "JPY" })))],
  ]) expect(check(candidate).choice).toBe("measure");
  expect(check([q,dispatch,paid],time(12)).split?.result).toBeUndefined();
  expect(check([q,dispatch,paid],time(7)).split?.result).toBeUndefined();
  // New source content after an observed choice would require a new version.
  // These are alternate first receipts against the same frozen assignment.
  const refusals = ends.map((x,i) => i%2 ? x : { ...x, status: "refused", contribution: "0", servedRoute: null });
  expect(check([q,dispatch,changed(paid,refusals)])).toMatchObject({ choice: "protect_access",
    split: { result: { lower: "-500", refused: [10,0] } } });
  expect(JSON.stringify(pre)).not.toContain("cust0");
  const prior = structuredClone(pre);
  prior[0]!.split!.plan!.rule = "Use a different test";
  expect(compareJourneys([...history,dispatch,paid],"GBP",prior,3,{ ...ctx, now: time(10),
    locks: new Map([[companyId+"/fit",lock]]) }).journeys[0]?.choice).toBe("measure");
});

// Regression property
it("keeps an unresolved day's pivotal receipt when an unrelated day closes", () => {
  const h = history();
  const requests = h.requests.map(r => ({ ...r, maxContribution: "150" }));
  const missing = "2-west-0";
  const receipts = h.results.filter(r => r.caseId !== missing);
  for (const r of receipts) if (r.caseId === "2-east-0") r.contribution = "125";
  const intake = source(requests);
  const base = [source(h.work), intake, source(receipts)];
  const lock = compareJourneys(base,"GBP",[],1).journeys;
  const before = compareJourneys(base,"GBP",lock,2).journeys[0]!;
  expect(before).toMatchObject({ lower: "-25", upper: "125", probe: {
    above: "25", row: requests.findIndex(r => r.caseId === missing)+1, versionId: intake.origin.versionId } });
  const close = source([{ intakeDay: "2025-05-01", process: "fit", currency: "GBP", totalContribution: "280",
    caseIds: requests.slice(0,4).map(r => r.caseId) }]);
  expect(compareJourneys([...base,close],"GBP",lock,2).journeys[0]?.probe).toEqual(before.probe);
});

it("uses the residual twice when one receipt also fixes the opposite lane", () => {
  const h = history();
  const base = [source(h.work),source(h.requests),source(h.results.filter(r=>!r.caseId.startsWith("3-") || r.caseId.endsWith("1"))),
    source([{intakeDay:"2025-05-03",process:"fit",currency:"GBP",totalContribution:"230",caseIds:h.requests.slice(8).map(r=>r.caseId)}])];
  const decision = compareJourneys(base,"GBP",compareJourneys(base,"GBP",[],1).journeys,2).journeys[0]!;
  // Earned 80 over the first two days plus 20 on the known pair.
  // With a residual of 90 even a zero on fast leaves a gain of 10.
  expect(decision.lower).toBe("10");
  expect(decision.probe).toBeUndefined();
  const rows = h.results.filter(r=>!r.caseId.startsWith("3-") || r.caseId.endsWith("1"));
  rows[0]!.contribution = "50";
  base[2] = source(rows);
  const fresh = compareJourneys(base,"GBP",compareJourneys(base,"GBP",[],1).journeys,2).journeys[0]!;
  expect(fresh).toMatchObject({ lower:"-20", upper:"160", probe: { route:"west", above:"10", ceiling:"90" } });
});

it("does not let one shared worker validate a gain generated by lane-specific staff", () => {
  const h = history();
  for (const [i,ticket] of h.work.entries()) {
    const shared = ticket.operatorId === "staff0";
    if (!shared) ticket.operatorId = ticket.route + "Only";
    h.results[i]!.contribution = ticket.route === "west" ? shared ? "61" : "90" : shared ? "60" : "1";
  }
  expect(compare(h)).toMatchObject({ choice: "measure", lower: "270", staffing: { operators: 1, better: 3 } });
});

it("distinguishes staff coverage from differences already charged to the quoted mix", () => {
  const h = history();
  for (const r of h.requests) if (r.route === "west" && r.caseId.endsWith("-1")) r.maxContribution = "92";
  expect(compare(h)).toMatchObject({ choice: "test_faster", lower: "114", quoteSensitivity: "6" });
});

it("challenges unmatched shifts even with two other operators on both routes", () => {
  const h = history();
  for (const [i, r] of [...h.work].entries()) if (r.caseId.endsWith("-1")) {
    const caseId = "lone-" + r.caseId;
    h.work.push({ ...r, caseId, operatorId: r.route + "Only" });
    h.requests.push({ ...h.requests[i]!, caseId });
    h.results.push({ ...h.results[i]!, caseId, contribution: r.route === "west" ? "90" : "0" });
  }
  expect(compare(h)).toMatchObject({ choice: "measure", staffing: { operators: 2 }, lower: "390" });
});

// Regression property
it("requires the intake population to survive a narrower comparison", () => {
  const h = history();
  const log = source(h.work), intake = source(h.requests), end = source(h.results);
  const extra = h.requests.slice(0,4).map(r => ({ ...r, caseId: "late-" + r.caseId }));
  const lost = extra.map(r => ({ process: r.process, caseId: r.caseId, occurredAt: at, currency: "GBP",
    status: r.route === "west" ? "refused" : "delivered", contribution: r.route === "west" ? "0" : "90" }));
  const register = source(extra), witness = source(lost);
  const core = [log, intake, end], full = [...core, register, witness];
  const first = compareJourneys(core,"GBP",[],1).journeys;
  const original = compareJourneys(core,"GBP",first,2).journeys;
  expect(original[0]?.choice).toBe("test_faster");
  const observed = compareJourneys(full,"GBP",original,3).journeys;
  expect(observed[0]?.choice).toBe("protect_access");
  const now = compareJourneys(core,"GBP",observed,4).journeys;
  expect(now[0]).toMatchObject({ choice: "measure", lower: null, upper: null });
  expect(JSON.stringify(now)).not.toContain(register.origin.versionId);
  expect(JSON.stringify(now)).not.toContain(witness.origin.versionId);
  expect(compareJourneys(full,"GBP",now,5).journeys[0]?.choice).toBe("protect_access");
});

// Regression property
it("detects replaced requests even when both lanes keep the same headcount", () => {
  const h = history();
  const log = source(h.work);
  const extra = h.requests.slice(0,4).map(r => ({ ...r, caseId: "lost-" + r.caseId }));
  const lost = extra.map(r => ({ process: r.process, caseId: r.caseId, occurredAt: at, currency: "GBP",
    status: r.route === "west" ? "refused" : "delivered", contribution: r.route === "west" ? "0" : "90" }));
  const register = source([...h.requests, ...extra]), witness = source([...h.results, ...lost]);
  const full = [log,register,witness];
  const open = compareJourneys(full,"GBP",[],1).journeys;
  const original = compareJourneys(full,"GBP",open,2).journeys;
  expect(original[0]).toMatchObject({ choice: "protect_access", upper: "-60" });
  function renew(s: ActivitySource, rows: unknown[]) {
    return { ...s, content: JSON.stringify(rows), origin: { ...s.origin, versionId: randomUUID() } };
  }
  const replacements = extra.map(r => ({ ...r, caseId: "new-" + r.caseId }));
  const booked = lost.map(r => ({ ...r, caseId: "new-" + r.caseId, status: "delivered", contribution: "40" }));
  const changed = [log,renew(register,[...h.requests,...replacements]),renew(witness,[...h.results,...booked])];
  expect(compareJourneys(changed,"GBP",original,3).journeys[0]).toMatchObject({ choice: "measure", lower: null, upper: null });
  const reordered = [log,renew(register,[...extra,...h.requests].reverse()),witness];
  expect(compareJourneys(reordered,"GBP",original,3).journeys[0]).toMatchObject({ choice: "protect_access", upper: "-60" });
  const enlarged = [log,renew(register,[...h.requests,...extra,...replacements.map(r => ({ ...r, requestedAt: "2025-05-04T00:00:00Z" }))]),
    renew(witness,[...h.results,...lost,...booked])];
  expect(compareJourneys(enlarged,"GBP",original,3).journeys[0]?.upper).toBe("-60");
});

function admissionStudy() {
  const h=history(), initial=[source(h.work),source(h.requests),source(h.results)];
  const rows=h.requests.map((r,i)=>({batch:r.caseId,group:r.route==="west"?"p":"q",claim:"tag-"+i,
    date:new Date(Date.parse(r.requestedAt)-1000).toISOString(),cap_gbp:"90"}));
  // Move the independent scan to the preceding minute on the same day.
  for (const [i,r] of h.requests.entries()) {
    r.requestedAt=new Date(Date.parse(r.requestedAt)+60000).toISOString();
    rows[i]!.date=new Date(Date.parse(r.requestedAt)-60000).toISOString();
  }
  initial[1]=source(h.requests);
  const other=rows.map(r=>({...r,batch:"other-"+r.batch,claim:"out-"+r.claim,cap_gbp:"50"}));
  const entries=source([...rows,...other]);
  const books=(up:boolean)=>[...rows.map((r,i)=>({number:r.claim,net_gbp:h.results[i]!.contribution})),
    ...other.map(r=>({number:r.claim,net_gbp:up||r.group==="q"?"50":"0"}))];
  const read={step:randomUUID(),reservedMicros:123};
  const settings={workId:randomUUID(),now:at,until:"2025-06-25T00:00:00Z",locks:new Map(),inspect:()=>read};
  const core=[...initial,entries];
  const opening=compareJourneys(core,"GBP",[],1).journeys;
  const waiting=compareJourneys(core,"GBP",opening,2,settings).journeys;
  return {initial,opening,entries,other,rows,books,core,waiting,settings};
}

it("learns an upstream partition, commits a reversal threshold and prices a different register only on a funded step", () => {
  const {core,books,opening,waiting,settings}=admissionStudy();
  const pre=waiting[0]!;
  expect(pre).toMatchObject({choice:"measure",lower:"120",perimeter:{outside:[6,6],matched:12,holdout:4,revision:3,
    lower:"-180",upper:"420",status:"seek"}});
  expect(pre.perimeter?.question).toContain("120");
  for (const up of [false,true]) {
    const sourceBook=source(books(up).reverse());
    const view=[sourceBook,...core];
    const observe=(rev:number,prev:typeof waiting,ctx?:typeof settings) =>
      JourneyComparison.parse(compareJourneys(view,"GBP",prev,rev,ctx).journeys[0]);
    expect(observe(2,opening,settings).perimeter?.read).toBeUndefined();
    expect(observe(3,waiting).choice).toBe("measure");
    const inspected=observe(3,waiting,settings);
    expect(inspected).toMatchObject({choice:up?"test_faster":"protect_access",perimeter:{
      lower:up?"120":"-180",upper:up?"120":"-180",read:settings.inspect(),witnesses:[sourceBook.origin.versionId]}});
    expect(observe(4,[inspected])).toEqual(inspected);
    const removed=compareJourneys(core,"GBP",[inspected],5).journeys[0]!;
    expect(removed).toMatchObject({choice:"measure",perimeter:{status:"seek",lower:"-180"}});
    expect(JSON.stringify(removed)).not.toContain(sourceBook.origin.versionId);
    expect(JSON.stringify(inspected)).not.toContain("out-tag");
  }
});

it("charges no measurement for an invariant decision and refuses a conflicting or out-of-scope calibration", () => {
  const {initial,entries,books,rows,other,core,opening,waiting,settings}=admissionStudy();
  const noCharge={...settings,inspect:()=>{throw Error("Unnecessary measurement");}};
  const small=source([...rows,...other.map(r=>({...r,cap_gbp:"1"}))]);
  expect(compareJourneys([...initial,small],"GBP",opening,2,noCharge).journeys[0]).toMatchObject({
    choice:"test_faster",perimeter:{status:"robust",lower:"114"}});
  const changed=source([...rows,...other.map(r=>({...r,group:r.group==="p"?"q":"p"}))]);
  expect(compareJourneys([...core,changed],"GBP",waiting,3,noCharge).journeys[0]?.choice).toBe("measure");
  const only=source(books(true));
  for (const book of [{...only,companyId:randomUUID()},{...only,origin:{...only.origin,derivedFrom:[entries.origin.versionId]}}]) {
    expect(compareJourneys([...core,book],"GBP",waiting,3,noCharge).journeys[0]?.choice).toBe("measure");
  }
  const altered=books(true); altered[2]!.net_gbp="17";
  for (const more of [[source(altered)],[only,source(altered)],[only,source(books(false))]]) {
    expect(compareJourneys([...core,...more],"GBP",waiting,3,settings).journeys[0]).toMatchObject({
      choice:"measure",perimeter:{status:"inconclusive"}});
  }
});

it("names the most informative physical handoff when a perfect proxy could invert the unregistered group", () => {
  const {core,rows,other,waiting,settings,books}=admissionStudy();
  const book=books(false);
  for (const [i,x] of other.entries()) book[rows.length+i]!.net_gbp=x.group==="p"?"50":"0";
  const sources=[...core,source(book)];
  const measured=compareJourneys(sources,"GBP",waiting,3,settings).journeys;
  expect(measured[0]).toMatchObject({choice:"measure",perimeter:{status:"inconclusive",lower:"420",
    sensitivity:{lower:"-180",upper:"420",anchored:0,followUp:{row:13,tightensBy:"100"}}}});
  const scans=[...rows,...other].map(x=>({token:x.claim,at:x.date,station:x.group==="p"?"west":"east"}));
  const test=(n:number) => {
    const direct=source(scans.slice(0,rows.length+n));
    const view=[...sources,direct];
    const pre=compareJourneys(view,"GBP",measured,4).journeys;
    return JourneyComparison.parse(compareJourneys(view,"GBP",pre,5,settings).journeys[0]);
  };
  expect(test(1).perimeter?.sensitivity?.lower).toBe("-80");
  const restored=test(other.length);
  expect(restored).toMatchObject({choice:"test_faster",perimeter:{status:"confirmed",sensitivity:{
    lower:"420",upper:"420",anchored:12}}});
  expect(compareJourneys(sources,"GBP",[restored],6).journeys[0]?.choice).toBe("measure");
  for (const x of scans.slice(rows.length)) x.station=x.station==="west"?"east":"west";
  expect(test(other.length)).toMatchObject({choice:"measure",perimeter:{status:"ambiguous"}});
});

it("will not silently forget the checkpoint when the holdout changes, remaining arrivals lose a code or a cap is false",()=>{
  const {initial,opening,rows,other}=admissionStudy();
  const all=[...rows,...other];
  for (const [where,update] of [[10,{group:"unknown"}],[13,{group:"unknown"}],[1,{cap_gbp:"1"}]] as const) {
    const changed=source(all.map((x,i)=>i===where?{...x,...update}:x));
    expect(compareJourneys([...initial,changed],"GBP",opening,2).journeys[0]).toMatchObject({
      choice:"measure",perimeter:{status:"ambiguous",frames:[changed.origin.versionId]}});
  }
});

it("keeps a damaged earlier register visible and refuses wrong measures and premature closes",()=>{
  const {initial,opening,rows,other,core,books,settings,waiting}=admissionStudy();
  for (const bad of [null,"yesterday",undefined]) {
    const broken=source([...rows,...other.map((x,i)=>i?x:{...x,date:bad})]);
    expect(compareJourneys([...initial,broken],"GBP",opening,2).journeys[0]).toMatchObject({
      choice:"measure",perimeter:{status:"ambiguous"}});
  }
  for (const corrupt of [
    [...rows,...other,rows[0]], [...rows,...other,other[1]],
    [{...rows[0],extra:"ignored"},...rows.slice(1),...other],
    [{...rows[0],date:at},...rows.slice(1),...other],
  ]) {
    expect(compareJourneys([...initial,source(corrupt)],"GBP",opening,2).journeys[0]?.choice).toBe("measure");
  }
  const tax=source(books(true).map(({number,net_gbp})=>({number,tax_gbp:net_gbp})));
  const denied={...settings,inspect:()=>{throw Error("A different measure cannot settle the question");}};
  expect(compareJourneys([...core,tax],"GBP",waiting,3,denied).journeys[0]?.choice).toBe("measure");
  const late=source([...rows,...other.map((r,i)=>!i?{...r,date:"2025-05-03T23:01:00Z"}:r)]);
  // Move the paired row too, preserving the daily balance.
  const moved=JSON.parse(late.content);
  moved[14].date="2025-05-03T23:02:00Z";
  const list=[...initial,source(moved)];
  const close=source(books(true));
  close.origin.asOf="2025-05-03T22:00:00Z";
  const plan=compareJourneys(list,"GBP",opening,2).journeys;
  expect(compareJourneys([...list,close],"GBP",plan,3,settings).journeys[0]).toMatchObject({
    choice:"measure",perimeter:{status:"inconclusive"}});
  list.at(-1)!.origin.asOf="2025-05-01T00:00:00Z";
  expect(compareJourneys(list,"GBP",opening,2).journeys[0]?.choice).toBe("measure");
});

it("recovers the sign from two intersecting closing books, rejects cycles and counts every member once",()=>{
  const {core,rows,other,opening,settings}=admissionStudy();
  const stations=source([...rows,...other].map(x=>({port:x.group==="p"?"west":"east",time:x.date,scan:x.claim})));
  const prefix=[...core,stations];
  const pre=compareJourneys(prefix,"GBP",opening,2).journeys;
  const read=(...extra:ActivitySource[])=>JourneyComparison.parse(compareJourneys([...prefix,...extra],"GBP",pre,3,settings).journeys[0]);
  const ledger=(index:number,up:boolean,cycle=false)=>[0,4,8].flatMap(offset=>{
    const labels=other.slice(offset,offset+4).map(x=>x.claim);
    return [
      {bag:rows.slice(offset,offset+4).map(x=>x.claim),net_gbp:"280"},
      {bag:cycle?[labels[0],labels[2+index]]:[labels[index]],net_gbp:cycle?"40":up?"35":"10"},
      {bag:cycle?[labels[1],labels[3-index]]:labels.filter((_,k)=>k!==index),net_gbp:cycle?"40":up?"85":"90"},
    ];
  });
  for (const up of [false,true]) {
    const a=source(ledger(0,up)),b=source(ledger(1,up).reverse());
    for (const one of [a,b]) expect(read(one).choice).toBe("measure");
    const both=read(b,a);
    expect(both).toMatchObject({choice:up?"test_faster":"protect_access",perimeter:{
      batches:{intersections:9},lower:up?"180":"-60",upper:up?"180":"-60"}});
    const stale=compareJourneys([...prefix,a],"GBP",[both],4).journeys[0]!;
    expect(stale.choice).toBe("measure");
    expect(JSON.stringify(stale)).not.toContain(b.origin.versionId);
    const invalid=ledger(1,up);
    invalid[1]!.bag.push(invalid[2]!.bag[0]!);
    expect(read(a,source(invalid)).choice).toBe("measure");
    const changed=ledger(1,up);
    changed[2]!.net_gbp="99";
    expect(read(a,source(changed)).choice).toBe("measure");
  }
  const first=ledger(0,true,true),second=ledger(1,true,true);
  expect(read(source(first),source(second)).perimeter?.subtotals).toHaveLength(3);
  const small=[first,second].map(book=>source(book.map((x,i)=>i%3?{...x,net_gbp:"6"}:x)));
  const stable=read(...small);
  expect(stable).toMatchObject({choice:"test_faster",perimeter:{status:"robust",lower:"84",upper:"156"}});
  expect(stable.perimeter?.subtotals).toBeUndefined();
  // Each partition alone admits an adverse 75 per day. The two
  // together force at least 25 onto the faster route each day.
  const unequal=(book:typeof first,swap=false)=>source(book.map((x,i)=>i%3
    ? {...x,net_gbp:(i%3===1)!==swap?"25":"50"} : x));
  for (const one of [unequal(first),unequal(second)]) expect(read(one).choice).toBe("measure");
  const together=read(unequal(first),unequal(second));
  expect(together).toMatchObject({choice:"test_faster",perimeter:{status:"robust",lower:"45",upper:"345"}});
  expect(together.perimeter?.subtotals).toBeUndefined();
  const opposite=read(unequal(first),unequal(second,true));
  expect(opposite).toMatchObject({choice:"measure",perimeter:{lower:"-105",upper:"195"}});
  expect(opposite.perimeter?.subtotals).toHaveLength(3);
  second[1]!.net_gbp="41";
  const mismatch=read(source(first),source(second));
  expect(mismatch.perimeter?.status).toBe("inconclusive");
  expect(mismatch.perimeter?.subtotals).toBeUndefined();
  // Equal totals can still require more than one intersection can hold.
  for (const book of [first,second]) {
    book[1]!.net_gbp="100";
    book[2]!.net_gbp="0";
  }
  const impossible=read(source(first),source(second));
  expect(impossible.choice).toBe("measure");
  expect(impossible.perimeter?.subtotals).toBeUndefined();
  for (const book of [first,second]) for (const [i,row] of book.entries()) if (i%3) row.net_gbp="0";
  const forced=read(source(first),source(second));
  expect(forced.perimeter).toMatchObject({status:"confirmed",lower:"120",upper:"120"});
  expect(forced.perimeter?.subtotals).toBeUndefined();
});

it("keeps discovery separate from validation on incomplete upstream and physical registers",()=>{
  const {initial,rows,other,core,opening,books,settings,waiting}=admissionStudy();
  const list=[...rows,...other];
  for (const data of [list.slice(1),list.slice(-13),list.filter((_,i)=>i%2===0),
      list.map((r,i)=>i%2===0?{...r,date:null}:r)]) {
    const broken=source(data);
    const caught=compareJourneys([...initial,broken],"GBP",opening,2).journeys;
    expect(caught[0]).toMatchObject({choice:"measure",perimeter:{status:"ambiguous"}});
    expect(compareJourneys(initial,"GBP",caught,3).journeys[0]?.choice).toBe("measure");
  }
  const unrelated=source(other.map(r=>({...r,batch:"new-"+r.batch})));
  expect(compareJourneys([...initial,unrelated],"GBP",opening,2).journeys[0]?.choice).toBe("test_faster");
  const station=list.map(x=>({port:x.group==="p"?"west":"east",time:x.date,scan:x.claim}));
  for (const changes of [
    [{...station[12],memo:"info",port:"east"},...station.slice(0,12)],
    [...station.slice(0,12),{...station[12],time:"2025-05-01T23:59:59Z"}],
    [station[13]],
  ]) {
    const view=[...core,source(books(true)),source(changes)];
    expect(compareJourneys(view,"GBP",waiting,3,settings).journeys[0]).toMatchObject({choice:"measure",perimeter:{status:"ambiguous"}});
  }
});

it("checks the meaning of every amount before pricing an individual or grouped close",()=>{
  const {core,books,waiting,settings}=admissionStudy();
  const valid=books(true).map(x=>({...x,measure:"operating contribution",currency:"GBP"}));
  const approved=compareJourneys([...core,source(valid)],"GBP",waiting,3,settings).journeys;
  expect(approved[0]?.choice).toBe("test_faster");
  const typed=valid.map(({number,net_gbp,measure})=>({number,amount_gbp:net_gbp,measure}));
  expect(compareJourneys([...core,source(typed)],"GBP",waiting,3,settings).journeys[0]?.choice).toBe("test_faster");
  const denied={...settings,inspect:()=>{throw Error("No price for an incompatible measure");}};
  for (const change of [{measure:"inventory_deposit"},{measure:null},{metric:"forecast"},{currency:"EUR"},{other:"gross"}]) {
    const disputed=valid.map((r,i)=>i===valid.length-1?{...r,...change}:r);
    for (const group of [false,true]) {
      const t=source(disputed.map(({number,...x})=>({...x,number:group?[number]:number})));
      const next=compareJourneys([...core,t],"GBP",approved,4,denied).journeys[0]!;
      expect(next.choice).toBe("measure");
      expect(next.perimeter?.read).toBeUndefined();
    }
  }
  const conflict=source(valid.map(x=>({...x,measure:"inventory_deposit"})));
  expect(compareJourneys([...core,source(valid),conflict],"GBP",approved,4,denied).journeys[0]).toMatchObject({
    choice:"measure",perimeter:{status:"inconclusive"}});
});

it("keeps a service-window contradiction visible even when the original assignment is unanimous",()=>{
  const {core,books,opening,rows,other,settings}=admissionStudy();
  const scans=[...rows,...other].map(x=>({token:x.claim,at:x.date,door:x.group==="p"?"west":"east"}));
  const actual=scans.map(x=>({...x,at:new Date(Date.parse(x.at)+3600000).toISOString()}));
  const early=[...core,source(scans),source(books(true))];
  const view=[...early,source(actual)];
  const planned=compareJourneys(view,"GBP",opening,2).journeys;
  const ok=compareJourneys(view,"GBP",planned,3,settings).journeys;
  expect(ok[0]).toMatchObject({choice:"test_faster",perimeter:{service:true,read:settings.inspect()}});
  expect(compareJourneys(early,"GBP",ok,4,settings).journeys[0]?.choice).toBe("measure");
  for (const changed of [actual.slice(0,-1),actual.map((r,i)=>i===rows.length?{...r,door:"east"}:r),
    actual.map((r,i)=>i===rows.length?{...r,at:at}:r)]) {
    const disputed=compareJourneys([...early,source(changed)],"GBP",ok,4,settings).journeys[0];
    expect(disputed?.choice).toBe("measure");
    expect(disputed?.perimeter?.read).toBeUndefined();
  }
});

it("separates the only unresolved side of each batch using checkpoint positions",()=>{
  const {core,opening,rows,other,settings}=admissionStudy();
  const scans=[...rows,...other].map(x=>({token:x.claim,at:x.date,door:x.group==="p"?"west":"east"}));
  const book=[0,4,8].flatMap(offset=>[
    {items:rows.slice(offset,offset+4).map(r=>r.claim),contribution_gbp:"280"},
    {items:other.slice(offset,offset+1).map(r=>r.claim),contribution_gbp:"20"},
    {items:other.slice(offset+1,offset+4).map(r=>r.claim),contribution_gbp:"80"}]);
  const view=[...core,source(scans),source(book)];
  const pre=compareJourneys(view,"GBP",opening,2).journeys;
  const ask=compareJourneys(view,"GBP",pre,3,settings).journeys;
  const request=JourneyComparison.parse(ask[0]).perimeter!.splits!;
  expect(request).toEqual([3,6,9].map((batch,i)=>({batch,positions:[14+4*i]})));
  for (const value of [0,40]) {
    const second=book.flatMap((r,i)=>{
      const split=request.find(p=>p.batch===i+1);
      if (!split) return [r];
      const members=split.positions.map(n=>[...rows,...other][n-1]!.claim);
      return [{items:members,contribution_gbp:String(value)},
        {items:r.items.filter(x=>!members.includes(x)),contribution_gbp:String(80-value)}];
    });
    const answer=compareJourneys([...view,source(second)],"GBP",ask,4,settings).journeys[0];
    expect(answer).toMatchObject({choice:value?"test_faster":"protect_access",perimeter:{lower:value?"180":"-60"}});
  }
});

it("joins quoted delimited arrivals and catches an omitted off-queue loss", () => {
  const h = history();
  for (const route of ["west", "east"]) {
    const key = { process: "fit", caseId: "extra-" + route };
    h.requests.push({ ...key, route, requestedAt: "2025-05-02T00:00:00Z", currency: "GBP", maxContribution: "200" });
    h.results.push({ ...key, occurredAt: "2025-05-02T20:00:00Z", currency: "GBP",
      status: route === "east" ? "delivered" : "cancelled", contribution: route === "east" ? "200" : "0" });
  }
  const register = source([]);
  register.content = ["Case ID,Process,Route,Requested at,Currency,Max contribution,Note",
    ...h.requests.map(r => [r.caseId, r.process, r.route, r.requestedAt, r.currency, r.maxContribution,
      '"repeat, ""hold"""'].join(","))].join("\r\n");
  const books = [source(h.work), register, source(h.results)];
  const plan = compareJourneys(books, "GBP", [], 1).journeys;
  const observed = compareJourneys(books, "GBP", plan, 2).journeys[0]!;
  expect(observed.routes.map(r => [r.arrivals, r.missingTickets])).toEqual([[7, 1], [7, 1]]);
  expect(observed).toMatchObject({ lower: "-80", upper: "-80", choice: "protect_access" });
});

it("withholds the trial when a closing export descends from the intake register", () => {
  const h = history();
  const register = source(h.requests), results = source(h.results);
  results.origin.derivedFrom = [register.origin.versionId];
  const books = [source(h.work), register, results];
  const plan = compareJourneys(books, "GBP", [], 1).journeys;
  const observed = compareJourneys(books, "GBP", plan, 2).journeys[0]!;
  expect(observed.outcomes).toEqual([]);
  expect(observed.choice).toBe("measure");
  expect(observed.routes[0].observedContribution).toBeNull();
});

it("will not fund or reuse a closing ledger affiliated with the intake frame or a service witness", () => {
  const {core,books,waiting,entries,initial,settings}=admissionStudy();
  const ledger=source(books(true));
  const inspected=compareJourneys([...core,ledger],"GBP",waiting,3,settings).journeys;
  expect(inspected[0]?.choice).toBe("test_faster");
  for (const origin of [entries,initial[0]!]) {
    const family = randomUUID();
    const linked = [...core,ledger].map(s=>s===origin || s===ledger ? {...s,families:[family]} : s);
    const d = compareJourneys(linked,"GBP",inspected,4,{...settings,inspect:()=>{throw Error("Unnecessary read");}}).journeys[0]!;
    expect(d.perimeter).toMatchObject({status:"inconclusive",witnesses:[ledger.origin.versionId]});
    expect(d.choice).not.toBe("test_faster");
    expect(d.perimeter?.read).toBeUndefined();
  }
});
