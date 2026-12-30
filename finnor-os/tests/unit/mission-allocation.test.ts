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
