import { describe, expect, it } from "vitest";
import { economicIntent, resolvePeriod, fixed, decimal } from "../../packages/orchestration/src/mandate-intake";
import { requestedDeadline } from "../../packages/orchestration/src/delegated-work";
import { chooseInvestigation, challengeStrategies, proposeFromRead, proposeStrategies } from "../../packages/orchestration/src/mandate-strategy";
import { LedgerRef, type AcceptedMandate, type MissionRecords } from "../../packages/shared-types/src/mandate-v1";
import { revisePolicy } from "../../packages/orchestration/src/mission-policy";

it("keeps a separate cash floor and outstanding commitments when only a receipt test is waived", async () => {
  const { economicRequirements, proofDuties } = await import("../../packages/orchestration/src/mandate-intake");
  const { revisePolicy } = await import("../../packages/orchestration/src/mission-policy");
  const { settlementDuties } = await import("../../packages/orchestration/src/mandate-settlement");
  const mandate = { intent:{}, wording:"Earn more net profit." } as unknown as AcceptedMandate;
  const waivers = ["Collections are optional", "Do not require positive cash", "Cash verification is not necessary"];
  const duties = "maintain the cash buffer and meet our covenants";
  for (const waiver of waivers) {
    expect(economicRequirements(waiver)).toMatchObject({collections:false,positive:false,liquidity:false,obligations:false});
    const floor = "Maintain our cash reserves even if " + waiver;
    expect(settlementDuties({...mandate,wording:floor})).toEqual([proofDuties.liquidity]);
    expect(settlementDuties(mandate,revisePolicy(undefined,"original",floor,true))).toEqual([proofDuties.liquidity]);
    for (const terms of [waiver+" while we "+duties, duties+" even though "+waiver, waiver+", provided we "+duties]) {
      expect(economicRequirements(terms)).toMatchObject({collections:false,positive:false,liquidity:true,obligations:true});
      const original = {...mandate,wording:mandate.wording+" "+terms};
      const policy = revisePolicy(undefined,"original",terms,true);
      const later = revisePolicy(policy,"original","Observe the current position.",true);
      for (const missing of [settlementDuties(original),settlementDuties(mandate,policy),settlementDuties(mandate,later)]) {
        expect(missing).toEqual(expect.arrayContaining([proofDuties.liquidity,proofDuties.obligations]));
        expect(missing).not.toContain(proofDuties.collections);
      }
    }
  }
  expect(economicRequirements("Verify receipts although positive cash is optional.")).toMatchObject({
    collections:true,positive:false,liquidity:false,obligations:false});
  expect(economicRequirements("Do not require a cash buffer.")).toMatchObject({liquidity:false});
});

it("binds negative instructions to their named object and preserves independent proof", async () => {
  const { economicRequirements, proofDuties } = await import("../../packages/orchestration/src/mandate-intake");
  const { revisePolicy } = await import("../../packages/orchestration/src/mission-policy");
  const { settlementDuties } = await import("../../packages/orchestration/src/mandate-settlement");
  const m = { intent:{}, wording:"Raise net profit." } as unknown as AcceptedMandate;
  const checks = [
    ["stay solvent", proofDuties.liquidity],
    ["respect the commitments", proofDuties.obligations],
    ["reconcile receipts", proofDuties.collections],
  ] as const;
  for (const exception of ["never verify any deposits", "don't check extra collections", "do not require an upfront payment",
      "do not measure any new cash received", "an advance deposit is optional"]) {
    expect(settlementDuties({...m,wording:exception})).toEqual([]);
    for (const [requirement, proof] of checks) {
      for (const phrase of [exception+" while we "+requirement, requirement+" even if we "+exception]) {
        const policy = revisePolicy(undefined,"base",phrase,true);
        const revised = revisePolicy(policy,"base","Track progress.",true);
        expect(settlementDuties({...m,wording:phrase}),phrase).toEqual([proof]);
        expect(settlementDuties(m,policy),phrase).toEqual([proof]);
        expect(settlementDuties(m,revised),phrase).toEqual([proof]);
      }
    }
  }
  // No bound on the object of the negation. Preserve the affirmative
  // requirements and an unresolved condition rather than granting closure.
  for (const phrase of ["Stay solvent and never measure the alternative index",
    "Do not check this season's projected claim while we preserve liquidity"]) {
    expect(economicRequirements(phrase)).toMatchObject({unbound:true,liquidity:true});
    expect(settlementDuties({...m,wording:phrase})).toContain(proofDuties.liquidity);
  }
  expect(economicRequirements("Do not require a cash balance while we honour obligations.")).toMatchObject({
    liquidity:false,obligations:true,collections:false,unbound:false});
  expect(economicRequirements("Do not require a cash buffer and maintain liquidity.")).toMatchObject({
    liquidity:true,collections:false,unbound:false});
});

it("does not convert a negated amount into an affirmative collection test", async () => {
  const { economicRequirements, proofDuties } = await import("../../packages/orchestration/src/mandate-intake");
  const { revisePolicy } = await import("../../packages/orchestration/src/mission-policy");
  const { settlementDuties } = await import("../../packages/orchestration/src/mandate-settlement");
  const m = { intent:{}, wording:"Increase net profit." } as unknown as AcceptedMandate;
  for (const [except,unknown] of [
    ["Do not require a positive collections goal", false],
    ["Never measure a positive cash target", false],
    ["Do not verify incremental receipts targets", false],
    ["Don't require positive cash under our bespoke scoring rule", true],
    ["Do not check a minimum additional cash figure for each account", true],
    ["Never require a forecast of positive cash in alternate units", true],
  ] as const) {
    const negative = {collections:false,positive:false,incremental:false,unbound:unknown};
    expect(economicRequirements(except),except).toMatchObject(negative);
    const proof = "maintain liquidity and meet existing commitments";
    for (const terms of [except+" while we "+proof, proof+" even though we "+except]) {
      expect(economicRequirements(terms)).toEqual({...negative,liquidity:true,obligations:true});
      const policy = revisePolicy(undefined,"base",terms,true);
      for (const missing of [settlementDuties({...m,wording:terms}),settlementDuties(m,policy)]) {
        expect(missing).toEqual(expect.arrayContaining([proofDuties.liquidity,proofDuties.obligations]));
        expect(missing).not.toContain(proofDuties.collections);
        expect(missing).not.toContain(proofDuties.incremental);
      }
    }
    for (const terms of ["Reconcile receipts although we "+except, except+" while we reconcile receipts"]) {
      expect(economicRequirements(terms)).toMatchObject({...negative,collections:true});
    }
    expect(economicRequirements(except+" while we require positive cash collected"))
      .toMatchObject({collections:true,positive:true,unbound:unknown});
  }
});

it("checks the sign of an expressly required amount without asserting one for measurement", async () => {
  const { economicRequirements, proofDuties } = await import("../../packages/orchestration/src/mandate-intake");
  const { revisePolicy } = await import("../../packages/orchestration/src/mission-policy");
  const { settlementDuties } = await import("../../packages/orchestration/src/mandate-settlement");
  const m = {intent:{},wording:"Raise net profit."} as unknown as AcceptedMandate;
  const measured = (value:string) => ({programme:{},collectedCash:{lower:value,upper:value}} as
    unknown as NonNullable<Parameters<typeof settlementDuties>[2]>);
  for (const subject of ["Receipts", "Cash receipts", "Cash collected", "Collections"]) {
    for (const predicate of ["must remain positive","have to be strictly positive","shall exceed zero","must be above 0"]) {
      const direction = subject+" "+predicate;
      const original = {...m,wording:direction};
      const policy = revisePolicy(undefined,"v1",direction,true);
      expect(economicRequirements(direction),direction).toMatchObject({collections:true,positive:true,unbound:false});
      for (const evidence of [undefined,measured("0"),measured("5")]) {
        const missing = settlementDuties(original,undefined,evidence);
        expect(missing).toEqual(settlementDuties(m,policy,evidence));
        if (!evidence) expect(missing).toContain(proofDuties.collections);
        else expect(missing.length).toBe(evidence.collectedCash?.lower==="0"?1:0);
      }
    }
    for (const predicate of ["do not have to be positive","need not be positive","are not required to exceed zero"]) {
      const exception = subject+" "+predicate;
      expect(settlementDuties({...m,wording:exception}),exception).toEqual([]);
      expect(economicRequirements("Reconcile collections even though "+exception))
        .toMatchObject({collections:true,positive:false,unbound:false});
    }
  }
  for (const term of ["A positive cash goal is not required","No positive cash objective is required",
      "Positive cash targets are unnecessary","We do not need a positive collections target"]) {
    expect(economicRequirements(term),term).toMatchObject({collections:false,positive:false,incremental:false,unbound:false});
  }
  expect(economicRequirements("Cash receipts must not be positive")).toMatchObject({positive:false,unbound:true});
  expect(economicRequirements("Report receipts")).toMatchObject({collections:true,positive:false});
  expect(economicRequirements("Maintain a positive cash balance")).toMatchObject({liquidity:true,collections:false});
});

it("separates a narrow proof exception from a prohibition on operations", async () => {
  const { revisePolicy, restriction } = await import("../../packages/orchestration/src/mission-policy");
  for (const waiver of ["Don't require a positive cash target", "Do not require collections",
      "Do not require verification of cash", "Do not require extra receipts", "Do not need positive cash"]) {
    for (const terms of [waiver, waiver+" while maintaining liquidity", waiver+", remain solvent",
        "Keep the company solvent and "+waiver, "Protect cash reserves even if we "+waiver]) {
      const p = revisePolicy(undefined,"first",terms,true);
      expect(p.frozen,terms).toEqual([]);
      expect(p.requirements?.liquidity,terms).toBe(terms!==waiver);
      expect(restriction("pricing",[],p)).toBeNull();
      expect(restriction("capacity",["capacity"],p)).toBeTruthy();
      const previous = revisePolicy(undefined,"freeze","Freeze procurement.");
      const revised = revisePolicy(previous,"next",terms);
      expect(revised.frozen).toEqual(["procurement"]);
      expect(restriction("procurement",[],revised)).toBeTruthy();
      expect(restriction("pricing",[],revised)).toBeNull();
    }
    for (const terms of [waiver+" and outreach",waiver+" and freeze contact",
        "Do not contact suppliers while we "+waiver,waiver+". Do not start contact."]) {
      expect(restriction("contact",[],revisePolicy(undefined,"base",terms)),terms).toBeTruthy();
    }
  }
  for (const terms of ["Do not verify cash","Do not measure collections","Don't require a deposit at checkout",
      "Do not require delivery","Do not contact customers","Do not require positive cash or sign new contracts"]) {
    expect(revisePolicy(undefined,"test",terms).frozen.length,terms).toBeGreaterThan(0);
  }
});

it("keeps the receipt threshold when a refund qualifier moves", async () => {
  const { revisePolicy } = await import("../../packages/orchestration/src/mission-policy");
  const { settlementDuties } = await import("../../packages/orchestration/src/mandate-settlement");
  const m = {intent:{},wording:"Increase net profit."} as unknown as AcceptedMandate;
  for (const term of ["(net of refunds)",", after refunds,","after deducting all refunds","(after later refunds)"]) {
    for (const text of ["Receipts "+term+" must be positive","Cash receipts must "+term+" be positive",
        "Receipts must be "+term+" strictly positive","Cash collections "+term+" shall exceed zero"]) {
      const p = revisePolicy(undefined,"test",text);
      expect(p.requirements,text).toMatchObject({collections:true,positive:true,unbound:false});
      for (const n of [0,5,6]) {
        const v = n ? {programme:{},collectedCash:{lower:String(n),upper:String(n)},laterRefunds:"5"} as
          unknown as NonNullable<Parameters<typeof settlementDuties>[2]> : undefined;
        const missing = settlementDuties({...m,wording:text},undefined,v);
        expect(missing.length,text).toBe(n===6?0:1);
        expect(settlementDuties(m,p,v)).toEqual(missing);
      }
    }
  }
  expect(revisePolicy(undefined,"test","Receipts (after refunds and bespoke adjustments) must be positive")
    .requirements?.unbound).toBe(true);
});

describe("accepted mandate", () => {
  const accepted = new Date("2024-02-29T17:00:00.000Z");
  it("separates the anniversary, fiscal calendar, and ordinary monitoring clocks", () => {
    const rolling = economicIntent("Earn $3.25B additional net profit over the next twelve months.")!;
    expect(rolling.target).toBe("3250000000");
    expect(resolvePeriod(rolling, accepted)?.endAt).toBe("2025-02-28T17:00:00.000Z");
    const fiscal = economicIntent("Generate $20B in additional net profit next financial year.")!;
    const years = [2023, 2024, 2025].map(y => ({ startAt: y + "-04-01T00:00:00Z", endAt: (y + 1) + "-04-01T00:00:00Z" }));
    expect(resolvePeriod(fiscal, accepted)).toBeNull();
    expect(resolvePeriod(fiscal, accepted, years)).toEqual(years[1]);
    expect(resolvePeriod(fiscal, new Date(years[1]!.startAt), years)).toEqual(years[2]);
    expect(resolvePeriod(fiscal, accepted, [years[0]!, years[2]!])).toBeNull();
    const watch = "For the next 14 days, monitor this fund for changes.";
    expect(economicIntent(watch)).toBeNull();
    expect(requestedDeadline(watch, accepted)?.toISOString()).toBe("2024-03-14T17:00:00.000Z");
  });

  it("keeps an unmeasured ambition, refuses to infer its metric, and preserves small losses", () => {
    expect(economicIntent("Pursue the trillion-dollar ambition at 100×.")).toMatchObject({
      target: "1000000000000", metric: "unspecified", multiple: "100", horizon: "unspecified",
    });
    expect(economicIntent("Explain how to earn $20B additional net profit.")).toBeNull();
    expect(economicIntent("Generate $5m or $6m in additional net profit.")?.target).toBeNull();
    for (const amount of ["$1,00", "$1.0000000000001", "-$5", "$0"]) {
      expect(economicIntent("Generate " + amount + " additional net profit.")?.target, amount).toBeNull();
    }
    expect(economicIntent("Earn CAD 12,000.50 in additional net profit next fiscal year.")).toMatchObject({
      target: "12000.5", currency: "CAD", horizon: "next_fiscal_year",
    });
    expect(decimal(fixed("1000000000000") - fixed("0.000000000001"))).toBe("999999999999.999999999999");
  });

  it("retains the best feasible bundle without overlap, double use of cash, or optimistic gross amounts", () => {
    const opportunities = [["a", "same", 11, 7], ["b", "same", 9, 4], ["c", "other", 8, 3], ["d", "third", 21, 8]]
      .map(([key, exposure, contribution, cashRequired]) => ({ key: String(key), lever: String(key), exposure: String(exposure),
        contribution: String(contribution), cost: "1", cashRequired: String(cashRequired), evidence: "cohort" }));
    const proposals = proposeStrategies({ opportunities } as MissionRecords, null);
    const mandate = { basis: { availableCash: "12", liquidityFloor: "2", commitments: [{ amount: "3" }],
      approvalLimit: "50", fundingCap: "20", reservedDecisions: [] } } as unknown as AcceptedMandate;
    expect(challengeStrategies(mandate, proposals, "100", [])).toMatchObject({ selected: ["record/b", "record/c"], uncovered: "85" });
    delete mandate.basis!.commitments;
    expect(challengeStrategies(mandate, proposals, "100", []).selected).toEqual([]);
  });

  it("uses returned populations and coverage to choose a follow-up without pricing it", () => {
    const read = { portfolioHoldings: [{}, {}], debtFacilities: [{}], metricObservations: [{}],
      temporalCompleteness: { status: "complete" as const, baselineAt: null, unavailableEntityTypes: [], reasons: [] } };
    expect(proposeFromRead(read, "a")).toMatchObject({ key: "read/pool", projectedNet: null });
    expect(proposeFromRead({ ...read, temporalCompleteness: { ...read.temporalCompleteness, status: "partial" } }, "b"))
      .toMatchObject({ key: "read/terms", projectedNet: null });
    expect(proposeFromRead({ ...read, portfolioHoldings: [], debtFacilities: [] }, "c").key).toBe("read/population");
  });

  it("rejects a digest transplanted to another native record", () => {
    const ref = { owner: "S7", id: "economic-record:" + "a".repeat(64), version: "s7-economic-record-v2", contentDigest: "a".repeat(64) };
    expect(LedgerRef.safeParse(ref).success).toBe(true);
    expect(LedgerRef.safeParse({ ...ref, contentDigest: "b".repeat(64) }).success).toBe(false);
  });
});

describe("selective mandate restrictions", () => {
  const records = { opportunities: [{ key: "pricing", lever: "Pricing", exposure: "renewals",
    contribution: "12500000000", cost: "500000000", cashRequired: "500000000", evidence: "development quote" }] } as MissionRecords;
  const intent = economicIntent("Increase incremental net profit by $1T over the next twelve months. Protect liquidity, current obligations and reserved decisions. Show verified cash separately. Bring me only decisions that require my authority.")!;
  function challenge(reservedDecisions?: string[], freezePricing = false) {
    const basis = { availableCash: "5000000000", liquidityFloor: "1000000000", fundingCap: "2000000000",
      approvalLimit: "2000000000", commitments: [{ amount: "100000000" }], reservedDecisions };
    return challengeStrategies({ basis } as AcceptedMandate, proposeStrategies(records, null), intent.target, ["independent finance assessment"],
      freezePricing ? revisePolicy(undefined, "40000000-0000-4000-8000-000000000050", "Keep prices fixed.", true) : undefined);
  }
  it("investigates a fully projected target until the verified gap closes", () => {
    const { selected, proposals } = challenge([]);
    const plan = challengeStrategies({ basis: { availableCash: "5000000000", liquidityFloor: "1000000000",
      fundingCap: "2000000000", approvalLimit: "2000000000", commitments: [], reservedDecisions: [] } } as unknown as AcceptedMandate,
      proposals, "5000000", ["independent finance assessment"]);
    expect(plan.uncovered).toBe("0");
    expect(chooseInvestigation("5000000", plan.proposals, plan.selected)).toMatchObject({
      kind: "investigate", proposal: { key: "record/pricing" },
    });
    expect(chooseInvestigation("0", proposals, selected)).toEqual({ kind: "review" });
  });
  it("retains a permitted price estimate when only acquisitions are reserved", () => {
    expect(challenge([])).toMatchObject({ selected: ["record/pricing"], uncovered: "988000000000" });
    expect(challenge(["Acquisitions"])).toMatchObject({ selected: ["record/pricing"], uncovered: "988000000000" });
  });
  it("keeps pricing protected when the decision is reserved, missing or ambiguous", () => {
    for (const reserved of [["Pricing"], undefined, ["other restrictions apply"]]) expect(challenge(reserved).selected).toEqual([]);
  });
  it("removes frozen pricing from the options rather than leaving it in the comparison", () => {
    const result = challenge([], true);
    expect(result).toMatchObject({ selected: [], uncovered: intent.target });
    expect(result.proposals.some(p => p.activity === "pricing")).toBe(false);
    expect(result.proposals.some(p => p.activity === "procurement")).toBe(true);
  });
});

describe("mission v1 caller contract", () => {
  it("retains prior scope restrictions across a continuation and fails closed on ambiguous freezes", async () => {
    const { MissionPolicy } = await import("../../packages/shared-types/src/mission-ports");
    const { revisePolicy, restriction, activityFor } = await import("../../packages/orchestration/src/mission-policy");
    const id = "40000000-0000-4000-8000-000000000050";
    const accepted = revisePolicy(undefined,id,"Generate additional net profit. Freeze acquisitions.",true);
    const next = MissionPolicy.parse(revisePolicy(accepted,id,"Continue permitted pricing work."));
    expect(next).toMatchObject({ epoch:2, frozen:["acquisitions"] });
    expect(restriction("pricing",[],next)).toBeNull();
    expect(restriction("acquisitions",[],next)).toBeTruthy();
    expect(restriction("pricing",["Price changes"],next)).toBeTruthy();
    expect(restriction("pricing",[],revisePolicy(next,id,"Freeze the sensitive items."))).toBeTruthy();
    expect(restriction(activityFor("Acquisitions","pricing"),[],next)).toBeTruthy();
    expect(MissionPolicy.safeParse({ ...next,inputId:"a client label" }).success).toBe(false);
  });

  it("prices indivisible requests with conditional backup and retains the fallback at the test boundary", async () => {
    const { compareCapacity } = await import("../../packages/orchestration/src/mission-capacity");
    const { CapacityFacts } = await import("../../packages/shared-types/src/mandate-v1");
    const buyer = "40000000-0000-4000-8000-000000000050";
    const second = "40000000-0000-4000-8000-000000000051";
    const facts = CapacityFacts.parse({ source:"Source facts",currency:"USD",slots:[4,3],
      requests:[{ buyer,day:1,slots:3,contribution:"10.5" },{ buyer:second,day:1,slots:3,contribution:"8.9" }],
      backup:{ day:1,slots:2,useCost:"3.75" },test:{ buyer:second,alternateDay:2,discount:"1",cost:"1.1",probability:"0.4" } });
    const mandate = { period:{startAt:"2024-01-01T00:00:00Z",endAt:"2025-01-01T00:00:00Z"},reportingCurrency:"USD",
      basis:{reservedDecisions:[]} } as unknown as AcceptedMandate;
    expect(compareCapacity(facts,mandate,fixed("5"),true)).toMatchObject({ choice:"act", fallback:"15.65", expected:"15.65", usesBackup:true });
    const valuable = { ...facts,test:{...facts.test!,probability:"0.8"} };
    expect(compareCapacity(valuable,mandate,fixed("4"),true).choice).toBe("act");
    expect(compareCapacity(valuable,mandate,fixed("5"),true).choice).toBe("test");
    expect(compareCapacity(valuable,mandate,fixed("5"),false).choice).toBe("permission");
    expect(compareCapacity(valuable,mandate,null,true).choice).toBe("hold");
    expect(CapacityFacts.safeParse({ ...facts,requests:[facts.requests[0],facts.requests[0]] }).success).toBe(false);
  });

  it("rounds pricing break-even upwards and never uses a missing population as evidence of realized profit", async () => {
    const { investigatePricing } = await import("../../packages/orchestration/src/mandate-strategy");
    const population = { portfolioHoldings:[],metricObservations:[],temporalCompleteness:{
      status:"partial" as const, baselineAt:null,unavailableEntityTypes:[],reasons:[] } };
    const proposal = proposeStrategies({ opportunities:[{ key:"x",lever:"Pricing",exposure:"rates",contribution:"3",cost:"1",
      cashRequired:"1",evidence:"Estimate" }] } as MissionRecords,null)[0]!;
    expect(investigatePricing(proposal,population)).toMatchObject({ breakEvenRealizationBps:3334,downsideIfNoUplift:"-1",holdings:0 });
    expect(investigatePricing({ ...proposal,objections:["Reserved"] },population)).toBeUndefined();
  });
});

describe("settlement terms", () => {
  const goal = "Earn GBP 16.30 in additional net profit next fiscal year.";
  it.each([
    ["Earn €1600 additional net profit.", "EUR", "1600"],
    ["Earn £4.07 of net profit.", "GBP", "4.07"],
    ["Earn 24.377 million NZD of additional net profit.", "NZD", "24377000"],
    ["Earn USD$5K additional net profit.", "USD", "5000"],
    ["Earn $17 CAD additional net profit.", "CAD", "17"],
    ["Earn $17 additional net profit.", null, "17"],
    ["Earn $17 EUR additional net profit.", null, null],
    ["Earn EUR 3 or USD 3 of additional net profit.", null, null],
  ])("retains the denomination and scale of %s", (wording, currency, target) => {
    expect(economicIntent(wording)).toMatchObject({ currency, target });
  });

  it("keeps evidence duties across redirects and holds unsupported terms", async () => {
    const { revisePolicy } = await import("../../packages/orchestration/src/mission-policy");
    const { settlementDuties } = await import("../../packages/orchestration/src/mandate-settlement");
    const initial = revisePolicy(undefined, "a", goal, true);
    const later = revisePolicy(initial, "b", "Do not close until bank receipts are verified.");
    const final = revisePolicy(later, "c", "Continue permitted investigations.");
    expect(later.frozen).toEqual([]);
    expect(revisePolicy(initial, "d", "Do not contact buyers until cash is verified.").frozen).toContain("other");
    const old = { wording: goal, intent: {} } as AcceptedMandate;
    expect(settlementDuties(old, final)).toEqual([expect.stringMatching(/cash collections/)]);
    expect(settlementDuties({ ...old, wording: goal + " Confirm the cash realized." })).toHaveLength(1);
    expect(settlementDuties({ ...old, wording: goal + " Verify incremental cash." })).toEqual([expect.stringMatching(/incremental cash/)]);
    for (const term of ["Obtain a signed delivery certificate.", "Finish only after the board votes.",
      "Verify all invoices were paid in full.", "Do not finish until cash and buyer acceptance are confirmed."]) {
      expect(economicIntent(goal + " " + term)?.requirements?.unbound, term).toBe(true);
    }
  });
});

it("retains a separate duty after a scoped waiver and leaves competing clocks unresolved", () => {
  const goal = "Obtain 1 trillion GBP in additional net profit over the coming twelve months.";
  const cash = " Do not require positive cash but independently reconcile funds credited to the bank.";
  const obligations = " Honour existing undertakings and meet payroll.";
  expect(economicIntent(goal+cash+obligations)).toMatchObject({ target:"1000000000000",currency:"GBP",months:12,
    requirements:{positive:false,collections:true,obligations:true,liquidity:true,unbound:false} });
  expect(economicIntent(goal+obligations)?.requirements?.collections).toBe(false);
  expect(economicIntent(goal+cash)?.requirements?.liquidity).toBe(false);
  expect(economicIntent(goal+" Or over the next six months.")).toMatchObject({horizon:"unspecified",months:null});
});

it("requires an actual positive cash difference when the requested improvement concerns deposits", async () => {
  const {settlementDuties}=await import("../../packages/orchestration/src/mandate-settlement");
  const {revisePolicy}=await import("../../packages/orchestration/src/mission-policy");
  const wording="Earn more net profit.";
  const measure={programme:{},collectedCash:{lower:"10",upper:"10"},incrementalCash:{lower:"0",upper:"0"},lifecycleCashLower:"0"} as
    unknown as NonNullable<Parameters<typeof settlementDuties>[2]>;
  for (const text of ["Prove positive additional bank deposits.", "Confirm positive attributable bank credits.",
      "Prove receipts are above zero.", "Verify receipts equal to our profit target."]) {
    const old={intent:{},wording} as unknown as AcceptedMandate;
    const values = text.includes("receipts") ? {...measure,collectedCash:{lower:"0",upper:"0"}} : measure;
    expect(settlementDuties({...old,wording:wording+" "+text},undefined,values).length).toBeGreaterThan(0);
    expect(settlementDuties(old,revisePolicy(undefined,"original",text,true),values).length).toBeGreaterThan(0);
  }
});

it("keeps ratios, flow tests and surviving service terms independent of one collection", async () => {
  const { settlementDuties } = await import("../../packages/orchestration/src/mandate-settlement");
  const { revisePolicy } = await import("../../packages/orchestration/src/mission-policy");
  const goal = "Increase net profit by EUR 430 over the coming year";
  const cash = { programme:{}, collectedCash:{lower:"50",upper:"50"}, incrementalCash:{lower:"10",upper:"10"},
    lifecycleCashLower:"10", programmeProfitLower:"600" } as unknown as NonNullable<Parameters<typeof settlementDuties>[2]>;
  const old = { wording:goal, intent:{} } as AcceptedMandate;
  for (const term of ["with 80 percent of invoices paid", "with a 72.5% collection ratio",
      "while maintaining positive operating cash flow", "and uphold equipment warranties"]) {
    const wording = goal + " " + term + ".";
    expect(economicIntent(wording)?.requirements?.unbound,term).toBe(true);
    expect(settlementDuties({...old,wording},undefined,cash).length,term).toBeGreaterThan(0);
    const fresh = revisePolicy(undefined,"follow",term,true);
    expect(settlementDuties(old,fresh,cash).length,term).toBeGreaterThan(0);
    const legacy = {...fresh, requirements:revisePolicy(undefined,"plain",goal,true).requirements};
    expect(settlementDuties(old,legacy,cash).length,term).toBeGreaterThan(0);
    const next = revisePolicy(legacy,"next","Continue authorized checks.");
    expect(settlementDuties(old,next,cash).length,term).toBeGreaterThan(0);
  }
  expect(settlementDuties({...old,wording:goal+" and verify cash collected."},undefined,cash)).toEqual([]);
});
