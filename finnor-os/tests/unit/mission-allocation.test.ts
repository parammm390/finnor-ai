import { settlementDuties } from "../../packages/orchestration/src/mandate-settlement";
import { allocateInvestigations, rankedInvestigations } from "../../packages/orchestration/src/mission-allocation";
import { examineGroup, noticeDue, organizeInvestigations, reviewWindow } from "../../packages/orchestration/src/mission-organization";
import type { MandateRevision } from "../../packages/shared-types/src/mission-ports";
import type { EvidenceCut } from "../../packages/shared-types/src/mission-evidence";
import { describe, expect, it } from "vitest";
import { MissionProfile, type AcceptedMandate, type MissionRecords } from "../../packages/shared-types/src/mandate-v1";
import { fixed } from "../../packages/orchestration/src/mandate-intake";
import { compareCapacity, capacityAlternatives } from "../../packages/orchestration/src/mission-capacity";
import { stressBundle } from "../../packages/orchestration/src/mandate-research";
import { Proposal } from "../../packages/shared-types/src/mission-ports";
import { challengeStrategies, chooseInvestigation, proposeStrategies } from "../../packages/orchestration/src/mandate-strategy";

const now = new Date("2030-01-01T00:00:00Z");
const at = (ms: number) => new Date(+now + ms).toISOString();
const basis = { companyId: "30000000-0000-4000-8000-000000000003", reportingEntityId: "entity",
  perimeter: "company", accountingBasis: "accrual", currency: "USD", reservedDecisions: [],
  availableCash: "17", liquidityFloor: "5", commitments: [{ obligation: "Delivery", amount: "2", dueAt: at(5000) }],
  fundingCap: "11", approvalLimit: "12" };
type Offer = NonNullable<MissionRecords["opportunities"]>[number];
function offer(key: string, net: number, cash: number, other: Partial<Offer> = {}): Offer {
  return { key, exposure: key, lever: "Pricing", contribution: String(net + 1), cost: "1", cashRequired: String(cash),
    evidence: "Dated operating estimate", ...other };
}
function challenge(opportunities: Offer[], instant = now, reservedDecisions: string[] = []) {
  const records = MissionProfile.parse({ version: 1, root: null, basis, opportunities });
  const m = { basis: { ...basis, reservedDecisions }, period: { startAt: at(0), endAt: at(100_000) },
    grant: { controllerDeadline: at(20_000) } } as unknown as AcceptedMandate;
  const plan = challengeStrategies(m, proposeStrategies(records, null), "100", [], undefined, instant);
  const decision = chooseInvestigation("100", plan.proposals, plan.selected, instant);
  return { ...plan, first: decision.kind === "investigate" ? decision.proposal?.key : undefined };
}

describe("priced mandate investigations", () => {
  it("sets the strict improvement for a displaced bundle, including a compulsory loss",()=>{
    const quotes=[offer("active",16,10),offer("candidate",14,6,{requires:["fixture"]}),
      offer("fixture",-1,2),offer("spare",1,2),offer("denied",20,10,{expiresAt:at(-2)})];
    const result=challenge(quotes);
    expect(result.selected).toEqual(["record/active"]);
    const text=result.proposals[1]!.experiment;
    expect(text).toContain("2.000000000001");
    expect(text).toContain("86");
    expect(result.proposals[4]!.experiment).not.toContain("additional net");
    const changed=structuredClone(quotes);
    changed[1]!.contribution="17.000000000001";
    expect(challenge(changed).selected).toEqual(["record/candidate","record/fixture","record/spare"]);
  });
  it("keeps a separately financed investigation open while delivery evidence is due", () => {
    const supply = { agreement: "a".repeat(64), beneficiary: "Shipyard", instrument: "service",
      grade: "A", units: 1, effectiveAt: at(0), inspectBy: at(2000), serviceUntil: at(4000), offset: "0" };
    const records = MissionProfile.parse({ version: 1, root: null,
      basis: { ...basis, commitments: [{ ...basis.commitments[0], supply }] },
      opportunities: [offer("fit", 8, 10), offer("over", 20, 11)] });
    const m = { basis: records.basis, intent: {}, wording: "Earn incremental profit.",
      period: { startAt: at(0), endAt: at(100_000) }, grant: { controllerDeadline: at(20_000) } } as unknown as AcceptedMandate;
    const missing = settlementDuties(m);
    expect(missing).toEqual([expect.stringMatching(/independent reconciliation of deliveries/)]);
    const run = (other: string[]) => challengeStrategies(m, proposeStrategies(records, null), "100",
      [...missing, ...other], undefined, now);
    expect(run([]).selected).toEqual(["record/fit"]);
    expect(run([]).proposals[1]!.objections).toContain("Dated liquidity or funding limit");
    for (const issue of ["resolution of independent finance exceptions", "current permission to inspect finance evidence",
      "resolution of the dated ledger cash floor breach", "current independent finance and obligation statements"]) {
      expect(run([issue]).selected).toEqual([]);
    }
    expect(settlementDuties(m)).toEqual(missing);
  });

  it("protects the value that a substitute cannot recover, even when the cheapest cohort is the largest", () => {
    const rows = [offer("a", 10, 4), offer("b", 8, 6), offer("alt", 9, 4, { exposure: "a" })];
    const result = challenge(rows);
    expect(result.selected).toEqual(["record/a", "record/b"]);
    expect(result.first).toBe("record/b");
    const [a, b] = result.proposals.map(p => Proposal.parse(p).allocation);
    expect(a).toMatchObject({ foregoneNet: "1", alternativeNet: "17" });
    expect(a!.alternative.map(i => result.proposals[i]!.key).sort()).toEqual(["record/alt", "record/b"]);
    expect(b).toMatchObject({ foregoneNet: "8", alternativeNet: "10" });
    expect(challenge(rows.slice(0, 2)).first).toBe("record/a");
    expect(challenge([...rows].reverse()).first).toBe("record/b");
  });

  it("keeps the fallback citation on the right record when an exclusive invoice is interleaved", () => {
    const records = MissionProfile.parse({ version: 1, root: null, basis,
      opportunities: [offer("first", 11, 10), offer("fallback", 9, 10)] });
    const rows = proposeStrategies(records, null);
    rows.splice(1, 0, { ...rows[0]!, key: "volume/test", projectedNet: "2" });
    const plan = challengeStrategies({ basis } as unknown as AcceptedMandate, rows, "100", [], undefined, now);
    expect(plan.selected).toEqual(["record/first"]);
    expect(plan.proposals[0]!.allocation?.alternative.map(i => plan.proposals[i]!.key)).toEqual(["record/fallback"]);
  });

  it("honors an exclusive resource across aliases and drops the affected proposal at its last start", () => {
    const rows = [offer("slow", 16, 4, { expiresAt: at(8000), leadTimeMs: 6000, resourceKeys: [" Line  B "] }),
      offer("fast", 6, 4, { resourceKeys: ["line b"] }), offer("independent", 8, 3)];
    const earlier = challenge(rows, new Date(+now + 1999));
    expect(earlier.selected).toEqual(["record/independent", "record/slow"]);
    expect(earlier.proposals[0]!.allocation).toMatchObject({ latestStartAt: at(2000), foregoneNet: "10" });
    expect(JSON.stringify(earlier.proposals)).not.toContain("Line  B");
    const later = challenge(rows, new Date(+now + 2000));
    expect(later.selected).toEqual(["record/fast", "record/independent"]);
    expect(later.proposals[0]!.objections).toContain("Insufficient time before expiry");
    expect(later.proposals[0]!.allocation).toBeUndefined();
    expect(challenge(rows, new Date(+now + 20_000)).selected).toEqual([]);
  });

  it("moves a smaller loss ahead when its actionable window shrinks", () => {
    const rows = [offer("large", 15, 5), offer("small", 2, 4, { expiresAt: at(10000), leadTimeMs: 2000 })];
    expect(challenge(rows).first).toBe("record/large");
    expect(challenge(rows, new Date(+now + 7000)).first).toBe("record/small");
  });

  it("holds the cost of a required input and cannot bypass a restriction via a dependent sale", () => {
    const rows = [offer("tool", -1, 4, { lever: "Procurement" }), offer("sale", 20, 6, { requires: ["tool"] }),
      offer("alternative", 16, 9)];
    expect(challenge(rows)).toMatchObject({ selected: ["record/sale", "record/tool"], uncovered: "81" });
    expect(challenge(rows, now, ["Procurement"]).selected).toEqual(["record/alternative"]);
    expect(challenge(rows.slice(1)).selected).toEqual(["record/alternative"]);
    expect(challenge([{ ...rows[0]!, cashRequired: "5" }, ...rows.slice(1)]).selected).toEqual(["record/alternative"]);
    expect(challenge(rows.slice(0,1)).selected).toEqual([]);
  });

  it("withdraws every dependent gain while retaining costs in the stress case", () => {
    const rows = [offer("tool", -2, 1), offer("part", 5, 1, { requires: ["tool"] }),
      offer("sale", 12, 3, { requires: ["part"] }), offer("independent", 1, 1)];
    const plan = challenge(rows);
    expect(stressBundle(plan.proposals, plan.selected, "100")).toMatchObject({
      contribution: "16", afterLoss: "-1", remaining: "101",
    });
  });

  it("recomputes the loss on a surviving lead after only its substitute expires", () => {
    const rows = [offer("a", 10, 4), offer("b", 8, 6), offer("alt", 9, 4, { exposure: "a", expiresAt: at(1) })];
    const before = challenge(rows);
    const m = { basis, grant: { controllerDeadline: at(20_000) } } as unknown as AcceptedMandate;
    const after = challengeStrategies(m, before.proposals, "100", [], undefined, new Date(+now + 1));
    expect(after.selected).toEqual(before.selected);
    expect(before.proposals[0]!.allocation?.foregoneNet).toBe("1");
    expect(after.proposals[0]!.allocation?.foregoneNet).toBe("10");
  });

  it("does not fund a duplicated, disguised, or absent resource twice", () => {
    const safe = offer("safe", 4, 2);
    for (const rows of [
      [offer("one", 90, 1, { resourceKeys: ["bay 1", " BAY  1"] })],
      [offer("one", 90, 1, { requires: ["one"] })],
      [offer("one", 90, 1, { requires: ["safe", "safe"] })],
      [offer("one", 90, 1), offer("  ＯＮＥ ", 100, 2)],
    ]) expect(challenge([...rows, safe]).selected).toEqual(["record/safe"]);
    const invalid = { version: 1, root: null, basis, opportunities: [offer("a", 1, 2, { leadTimeMs: 1 })] };
    expect(MissionProfile.safeParse(invalid).success).toBe(false);
  });

  it("does not round marginal gains or write an unrepresentable estimate", () => {
    const marginal = offer("small", 1, 1, { contribution: "1.000000000001" });
    const huge = offer("large", 1, 1, { contribution: "9".repeat(48), cost: "0.001" });
    const result = challenge([marginal, huge]);
    expect(result.selected).toEqual(["record/small"]);
    expect(result.uncovered).toBe("99.999999999999");
    expect(Proposal.parse(result.proposals[1]).projectedNet).toBeNull();
    expect(challenge([{ ...huge, cost: "0" }, { ...huge, key: "second", exposure: "other", cost: "0" }]).selected).toEqual([]);
  });

  it("matches an independent powerset comparison, including the best replacement after losing each member", () => {
    for (let bits = 0; bits < 32; bits++) {
      const right = bits & 1 ? ["Procurement"] : [];
      const rows = [
        offer("t", -1, 2, { lever: "Procurement" }),
        offer("b", 11, bits & 2 ? 9 : 5, { requires: bits & 4 ? ["t"] : [], resourceKeys: ["rig"] }),
        offer("c", 7, 3, { expiresAt: bits & 8 ? at(0) : at(1), resourceKeys: bits & 16 ? ["rig"] : [] }),
        offer("x", 5, 3, { exposure: "c" }),
        offer("y", 6, 4),
      ];
      const value = (set: Offer[]) => set.reduce((n, q) => n + Number(q.contribution) - Number(q.cost), 0);
      const spend = (set: Offer[]) => set.reduce((n, q) => n + Number(q.cashRequired), 0);
      const feasible = rows.reduce<Offer[][]>((sets, row) => [...sets, ...sets.map(set => [...set, row])], [[]])
        .filter(set => {
          const claims = set.flatMap(q => [q.exposure, ...(q.resourceKeys ?? [])]);
          return spend(set) <= 10 && new Set(claims).size === claims.length &&
            set.every(q => !right.includes(q.lever) && (!q.expiresAt || Date.parse(q.expiresAt) > +now) &&
              (!q.requires || q.requires.every(key => set.some(r => r.key === key))));
        }).sort((a,b) => value(b) - value(a) || spend(a) - spend(b) || a.length - b.length);
      const result = challenge(rows, now, right), best = feasible[0]!;
      const selected = rows.filter(row => result.selected.includes("record/" + row.key));
      expect(feasible).toContainEqual(selected);
      expect([value(selected), spend(selected)]).toEqual([value(best), spend(best)]);
      for (const q of selected) {
        const other = feasible.find(set => !set.includes(q))!;
        const proof = result.proposals[rows.indexOf(q)]!.allocation!;
        const alternative = proof.alternative.map(i => rows[i]!);
        expect(alternative).not.toContain(q);
        expect(feasible).toContainEqual([...alternative].sort((a,b) => rows.indexOf(a) - rows.indexOf(b)));
        expect(value(alternative)).toBe(value(other));
        expect(proof.foregoneNet).toBe(String(value(best) - value(other)));
      }
    }
  });
});

describe("capacity without a proposed experiment", () => {
  const mandate = { basis, reportingCurrency: "USD", period: { startAt: at(0), endAt: at(90_000) },
    grant: { controllerDeadline: at(80_000) } } as unknown as AcceptedMandate;
  const first = "40000000-0000-4000-8000-000000000011";
  const second = "40000000-0000-4000-8000-000000000012";
  function orders(slots: number[], backup: number | null = null) {
    return MissionProfile.parse({ version: 1, basis, root: null, capacity: { source: "Order ledger", currency: "USD",
      slots, requests: [{ buyer: first, day: 1, slots: 4, contribution: "30" },
        { buyer: second, day: 1, slots: 3, contribution: "19" }],
      backup: backup === null ? null : { day: 1, slots: 3, useCost: String(backup) } } }).capacity!;
  }
  it("isolates the movable order, retains ties and declines a useless inquiry", () => {
    const cash = fixed("10");
    const found = compareCapacity(orders([4,3]), mandate, cash, true);
    expect(found).toMatchObject({ choice: "act", contactAllowed: false, expected: null, fallback: "30",
      flexibility: { movesCompared: 2, incrementalCeiling: "19", candidates: [{ buyer: second, fromDay: 1, toDay: 2 }] } });
    expect(capacityAlternatives(found).map(p => p.projectedNet)).toEqual(["30"]);
    expect(compareCapacity(orders([4,4]),mandate,cash,false).flexibility?.candidates).toHaveLength(2);
    expect(compareCapacity(orders([7,4]),mandate,cash,false).flexibility).toMatchObject({ incrementalCeiling: "0", candidates: [] });
    const frozen = { ...mandate, basis: { ...mandate.basis!, reservedDecisions: ["Capacity"] } };
    const held = compareCapacity(orders([4,3]), frozen, cash, true);
    expect(held.choice).toBe("hold");
    expect(held.flexibility).toBeUndefined();
  });
  it("retains an inferior schedule that releases the shared capital the rest of the plan needs", () => {
    const quotes = capacityAlternatives(compareCapacity(orders([4,3],8),mandate,fixed("10"),false));
    expect(quotes.map(q => q.projectedNet)).toEqual(["41","30"]);
    const records = MissionProfile.parse({ version: 1, root: null, basis, opportunities: [offer("saving",15,10)] });
    const choice = challengeStrategies(mandate, [...quotes, ...proposeStrategies(records,null)], "100", [], undefined, now);
    expect(choice.selected).toEqual(["capacity/internal", "record/saving"]);
    expect(choice.uncovered).toBe("55");
    expect(choice.proposals[1]?.allocation).toMatchObject({ alternativeNet: "41", foregoneNet: "4" });
  });
});

it("replaces the entire portfolio when an exclusive option wins or becomes the runner-up", () => {
  const records = MissionProfile.parse({ version: 1, root: null, basis,
    opportunities: [offer("a", 10, 3), offer("b", 9, 3)] });
  const m = { basis, grant: { controllerDeadline: at(20_000) } } as unknown as AcceptedMandate;
  const rows = proposeStrategies(records, null);
  const change = { ...rows[0]!, key: "contrast/retool", projectedNet: "18", expiresAt: at(10), leadTimeMs: 5 };
  const solve = (time: Date) => challengeStrategies(m, [...rows, change], "100", [], undefined, time);
  const ordinary = solve(now);
  expect(ordinary.proposals[0]!.allocation).toMatchObject({ foregoneNet: "1", alternativeNet: "18", alternative: [rows.length] });
  change.projectedNet = "22";
  const alternative = solve(now);
  expect(alternative.selected).toEqual([change.key]);
  expect(alternative.proposals.at(-1)!.allocation).toMatchObject({
    foregoneNet: "3", alternativeNet: "19", alternative: [0, 1], latestStartAt: at(5),
  });
  expect(solve(new Date(at(5))).selected).toEqual(ordinary.selected);
});

describe("staffing a constrained review", () => {
  const mandate = { basis, period: { startAt: at(0), endAt: at(100_000) },
    grant: { controllerDeadline: at(20_000) } } as unknown as AcceptedMandate;
  const run = (rows: Offer[], roster: MissionRecords["roster"] = [], cut?: EvidenceCut) => {
    const records = MissionProfile.parse({ version: 1, root: null, basis, opportunities: rows, roster });
    return challengeStrategies(mandate, proposeStrategies(records, null), "100", [], undefined, now, cut);
  };

  it("keeps the last expiring option beyond the old hold and reprices the joint input", () => {
    const rows = [offer("standalone", 95, 10), ...Array.from({ length: 29 }, (_, i) => offer("old" + i, 1, 5)),
      offer("right", 60, 5), offer("left", 55, 5, { expiresAt: at(3000), leadTimeMs: 1000 })];
    expect(challenge(rows).selected).toEqual(["record/left", "record/right"]);
    expect(challenge(rows).first).toBe("record/left");
    expect(challenge(rows, new Date(+now + 2000)).selected).toEqual(["record/standalone"]);
    rows.at(-1)!.requires = ["old0"];
    expect(challenge(rows.reverse()).selected).toEqual(["record/standalone"]);
    expect(challenge(Array.from({ length: 32 }, (_, i) => offer("free" + i, 1, 0))).selected).toHaveLength(32);
  });

  it("prices a whole-book rival after either route is withdrawn, including when it wins", () => {
    for (const net of [91, 130]) {
      const rows = proposeStrategies({ version: 1, root: null, basis,
        opportunities: [offer("a", 55, 5), offer("b", 60, 5)] } as MissionRecords, null);
      rows.splice(1, 0, { ...rows[0]!, source: "Invoice", key: "volume/test", projectedNet: String(net) });
      const result = challengeStrategies(mandate, rows, "300", [], undefined, now);
      if (net === 91) {
        expect(result.proposals[0]!.allocation).toMatchObject({ foregoneNet: "24", alternative: [1], alternativeNet: "91" });
        expect(result.proposals[2]!.allocation).toMatchObject({ foregoneNet: "24", alternative: [1], alternativeNet: "91" });
      } else {
        expect(result.proposals[1]!.allocation).toMatchObject({ foregoneNet: "15", alternative: [0, 2], alternativeNet: "115" });
        expect(result.proposals[0]!.allocation).toBeUndefined();
      }
    }
  });

  it("withdraws a derived replacement with its parent and spends attention where independence is missing", () => {
    const id = (n: number) => "00000000-0000-4000-8000-" + n.toString().padStart(12, "0");
    const evidence = (n: number) => "evidence_source_version:" + id(n);
    const origin = (n: number, derivedFrom: string[] = []) => ({ sourceId: id(n + 10), versionId: id(n),
      contentHash: String(n).repeat(64), asOf: at(-200), knownAt: at(-100), expiresAt: null, derivedFrom });
    const rows = [offer("core", 50, 5, { evidence: evidence(1) }), offer("other", 25, 5, { evidence: "Dispatch" }),
      offer("copy", 49, 5, { exposure: "core", evidence: evidence(2) })];
    const cut = { origins: [origin(1,[id(3)]), origin(2,[id(4)]), origin(3), origin(4,[id(3)])],
      limited: false, recheckAt: null, journeys: [] };
    const result = run(rows, [], cut);
    expect(result.proposals[0]!.allocation).toMatchObject({ foregoneNet: "1", commonLoss: "50", sharedEstimates: 2 });
    expect(rankedInvestigations(result.proposals,result.selected,now)[0]?.key).toBe("record/core");
    const revision = { ...result, mandate, measures: { gap: "100" }, unknowns: [], fieldEvidence: cut,
      generation: 1, ownerId: id(7), evidenceDigest: "b".repeat(64), readId: id(8) } as unknown as MandateRevision;
    const group = organizeInvestigations(revision, limits, 2, now)!.groups[0]!;
    expect(examineGroup(revision, group, now)).toMatchObject({ exposedNet: "50", substitute: [1], substituteNet: "25" });
    const independent = run(rows, [], { ...cut, origins: [origin(1), origin(2)] });
    expect(rankedInvestigations(independent.proposals, independent.selected, now)[0]?.key).toBe("record/other");
  });

  const limits = { maxSteps: 20, stepCount: 3, maxParallelNodes: 3, maxNodeAttempts: 6, nodeAttemptCount: 1,
    maxEstimatedCostMicros: 5000, reservedEstimatedCostMicros: 700 };
  it("proves a contested shortage, keeps it hypothetical and withdraws the check when a real unit arrives", () => {
    const rows = [offer("solo", 95, 10), offer("east", 55, 4, { qualifications: ["cut"], expiresAt: at(8000), leadTimeMs: 2000 }),
      offer("west", 60, 5, { qualifications: ["press"] })];
    const cross = { asset: "bay 1", qualifiedFor: ["cut", "press"], available: true };
    const spare = { asset: "bay 2", qualifiedFor: ["other"], available: true };
    const result = run(rows,[cross,spare]);
    expect(result.selected).toEqual(["record/solo"]);
    const r = { ...result, mandate, measures: { gap: "100" }, unknowns: [], readId: "r", evidenceDigest: "d",
      next: { kind: "review", dueAt: at(4000) }, observedAt: at(100), generation: 1 } as unknown as MandateRevision;
    const org = organizeInvestigations(r,limits,1,now)!;
    expect(org.mode).toBe("delegated");
    const g = org.groups[0]!;
    Object.assign(g,examineGroup(r,g,now),{ status: "checked" });
    expect(g.vacancy).toMatchObject({ plan: [1,2], qualified: 1, net: "115", toTie: "20", freeCash: "1", startBy: at(6000) });
    r.organization = org;
    expect(reviewWindow(r,now)).toBe(+now + 4000);
    expect(noticeDue(r,new Date(+now + 4000))).toBe(true);
    const qualified = { ...spare, qualifiedFor: ["cut"] };
    const restored = run(rows,[cross,qualified]);
    expect(restored.selected).toEqual(["record/east","record/west"]);
    expect(restored.proposals.slice(1,3).map(p => p.allocation?.placement)).toEqual([[1],[0]]);
    expect(organizeInvestigations({ ...r, ...restored },limits,2,now)).toMatchObject({ mode: "pooled" });
    expect(run(rows,[cross,{ ...qualified, asset: "ＢＡＹ  1" }]).selected).toEqual(["record/solo"]);
    expect(run(rows,[cross,{ ...qualified, available: false }]).selected).toEqual(["record/solo"]);
    expect(run([rows[0]!,{ ...rows[1]!, resourceKeys: [" BAY  2 "] },rows[2]!],[cross,qualified]).selected).toEqual(["record/solo"]);
    const fixedPost = offer("fixed", 190, 3, { resourceKeys: [" BAY 2 "] });
    expect(run([rows[0]!, fixedPost], [cross, { ...qualified, available: false }]).selected).toEqual(["record/solo"]);
    expect(run([rows[0]!, fixedPost], [cross, qualified]).selected).toEqual(["record/fixed"]);
    const denied = { ...r, proposals: r.proposals.map(p => p.key === "record/west" ? { ...p, objections: ["Restricted"] } : p) };
    expect(examineGroup(denied, g, now).vacancy).toBeUndefined();
    expect(organizeInvestigations(r, { ...limits, nodeAttemptCount: 6 }, 2, now)?.mode).toBe("pooled");
  });

  // A scarce qualification can make the highest cash yield the wrong first commitment.
  // Regression property
  it("rebuilds the displaced plan when low outlay fills all qualified shifts", () => {
    const roster = Array.from({ length: 5 }, (_, i) =>
      ({ asset: "station-" + i, qualifiedFor: ["finish"], available: true }));
    const rows = Array.from({ length: 32 }, (_, i) =>
      offer("order-" + i, i < 27 ? 6 : 10, i < 27 ? 1 : 2, { qualifications: ["finish"] }));
    const plan = run(rows, roster);
    // Five stations put an independent ceiling of 50 on this instance.
    // After any one premium job leaves, four plus one small job can earn 46.
    expect(plan.selected).toEqual(rows.slice(27).map(row => "record/" + row.key));
    for (const job of plan.proposals.slice(27,32)) {
      const proof = Proposal.parse(job).allocation!;
      expect(proof.alternativeNet).toBe("46");
      expect(proof.alternative).toHaveLength(5);
      expect(proof.alternative).not.toContain(plan.proposals.indexOf(job));
    }
    expect(run(rows, roster.slice(1)).selected).toHaveLength(4);
  });

  // Regression property
  it("investigates one missing post even when the entire funded book is empty", () => {
    const offerSet = [offer("press", 72, 8, { qualifications: ["register"], expiresAt: at(8000), leadTimeMs: 2000 })];
    const request = (rows: Offer[]) => ({ ...run(rows), mandate, measures: { gap: "100" }, unknowns: [], readId: "r",
      evidenceDigest: "d", next: { kind: "review", dueAt: at(4000) }, observedAt: at(100), generation: 1 }) as unknown as MandateRevision;
    const r = request(offerSet);
    expect(r.selected).toEqual([]);
    const org = organizeInvestigations(r, limits, 1, now)!;
    expect(org).toMatchObject({ mode: "delegated", groups: [{ keys: [], latestStartAt: at(6000), testStaffing: true }] });
    const g = org.groups[0]!;
    Object.assign(g, examineGroup(r, g, now), { status: "checked" });
    expect(g.vacancy).toMatchObject({ net: "72", freeCash: "2", toTie: "72", qualified: 0, plan: [0] });
    r.organization = org;
    expect(reviewWindow(r, now)).toBe(+now + 4000);
    expect(r.selected).toEqual([]);
    for (const change of [{ cashRequired: "11" }, { qualifications: ["register", "check"] },
      { requires: ["absent"] }, { contribution: "0" }]) {
      expect(organizeInvestigations(request([{ ...offerSet[0]!, ...change }]), limits, 1, now)).toBeUndefined();
    }
  });

  it("bounds an interrupted search and preserves feasible alternatives without asserting optimality", () => {
    const rows = [offer("a", 70, 6), offer("b", 55, 5), offer("c", 55, 5), offer("d", 1, 4)];
    const plan = run(rows);
    const checked = plan.proposals.map(p => ({ ...p, objections: [...p.objections] }));
    const bounded = allocateInvestigations(checked,fixed("10"),mandate,now,"130",undefined,0);
    expect(bounded.limited).toBe(true);
    expect(bounded.selected).toEqual(["record/a","record/d"]);
    const proof = checked[0]!.allocation!;
    expect(proof).toMatchObject({ ceiling: "114", alternativeCeiling: "114", alternativeNet: "55" });
    expect(fixed(proof.ceiling!)).toBeGreaterThanOrEqual(fixed("110"));
    expect(plan.selected).toEqual(["record/b","record/c"]);
    expect(chooseInvestigation("130",checked,bounded.selected,now).kind).toBe("investigate");
  });
});

it("prices a job policy against the complete alternative without stacking it on its own jobs", () => {
  const m = { basis, period: { startAt: at(0), endAt: at(100_000) },
    grant: { controllerDeadline: at(20_000) } } as unknown as AcceptedMandate;
  for (const net of [10, 12]) {
    const plan = challenge([offer("first", 6, 2), offer("second", 5, 2), offer("policy", net, 1)]);
    const rows = plan.proposals.map(p => ({ ...p, objections: [], key: p.key === "record/policy" ? "contrast/route" : p.key }));
    const chosen = allocateInvestigations(rows, fixed("10"), m, now, "100");
    expect(chosen.selected.sort()).toEqual(net === 12 ? ["contrast/route"] : ["record/first", "record/second"]);
    expect(chosen.best).toBe(fixed(String(Math.max(11, net))));
  }
});
