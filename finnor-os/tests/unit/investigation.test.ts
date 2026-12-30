import { describe, expect, it } from "vitest";
import { assess, requestSchema, type Exhibit } from "../../packages/private-equity/src/investigation";
import { modelSchema, analyzeModel } from "../../packages/private-equity/src/investigation/model";
import { valueInformation } from "../../packages/private-equity/src/investigation/information";

const base = { name: "Renewed", weightBps: 7000, startYear: 1, churnBps: 0, competitionBps: 0,
  spreadBps: 0, claim: "0", exitCut: "0" };
const model = {
  cohorts: [{ sales: "80", retentionBps: 10000 }, { sales: "20", retentionBps: 10000 }],
  priceBps: 0, priceResponseBps: 0, newSales: "0", grossMarginBps: 5000, fixedCosts: "30",
  workingCapitalBps: 1000, capex: "3", taxBps: 0, ask: "150", cash: "10", minCash: "5",
  debt: "60", interestBps: 1000, maturityYear: 2, maxLeverage: "4", refinanceMultiple: "3",
  exitMultiple: "8", alternativeBps: 0, failureRecoveryBps: 0, budget: "2",
  regimes: [base, { ...base, name: "Claim", weightBps: 3000, claim: "25" }],
  tests: [{ question: "Obtain legal release", cost: "1", positiveBps: [0, 10000] }],
};
const figures = { operatingCash: "-3", netIncome: "9", assets: "200", liabilities: "110",
  currentAssets: "10", currentLiabilities: "50" };
const statement = { yearEnd: "2017-12-31", facts: figures };
const exhibit = (id: string, origin: string, cash = "-3"): Exhibit => ({
  sourceId: id, versionId: "v" + id, asOf: "2018-01-01T00:00:00.000Z", hash: id,
  content: JSON.stringify({ ...statement, origin, currency: "USD", basis: "annual-consolidated", facts: { ...figures, operatingCash: cash } }),
});
const cutoff = "2018-04-01T00:00:00.000Z";

describe("Acquisition investigation", () => {
  it("ties annual facts to a single scope and independently checks the sign of accruals and working capital", () => {
    const r = assess({ mode: "scenario", statement }, [], cutoff);
    expect(r.screen).toMatchObject({ cashGap: "12", wc: "-40" });
    expect(r.decision).toBe("Investigate");
    expect(r.executionAuthorityGranted).toBe(false);
    expect(r.theses).toHaveLength(5);
  });
  it("collapses common origins, suppresses conflicted facts, and redirects the next check", () => {
    const first = exhibit("1", "issuer");
    const copy = exhibit("2", "issuer");
    const report = assess({ mode: "exhibits" }, [first, copy], cutoff);
    expect(report.families).toHaveLength(1);
    const next = assess({ mode: "exhibits", model }, [first, copy, exhibit("3", "bank", "7")], cutoff);
    expect(next.screen?.probability).toBeNull();
    expect(next.decision).toBe("Insufficient evidence");
    expect(next.next).toContain("operatingCash");
    expect(next.graph.find(node => node.id === "conversion")?.status).toBe("conflict");
    expect(next.graph.find(node => node.id === "conversion")?.opposing.length).toBeGreaterThan(0);
  });
  it("fails closed on dates, incompatible periods, malformed currency, labels, probability mass and empty cohorts", () => {
    const a = exhibit("1", "issuer");
    expect(assess({ mode: "exhibits" }, [{ ...a, asOf: "2019-01-01T00:00:00Z" }], cutoff).screen).toBeNull();
    expect(assess({ mode: "exhibits" }, [a, { ...a, content: a.content.replace("2017", "2016") }], cutoff).screen).toBeNull();
    for (const bad of [{ ...statement, outcome: "won" }, { ...statement, currency: "EUR" },
      { ...statement, facts: { assets: "1e500" } }]) {
      expect(requestSchema.safeParse({ mode: "scenario", statement: bad }).success).toBe(false);
    }
    for (const bad of [{ ...model, regimes: [base] }, { ...model, cohorts: [] },
      { ...model, tests: [{ ...model.tests[0], positiveBps: [1] }] }]) expect(modelSchema.safeParse(bad).success).toBe(false);
  });
  it("computes the value of a noisy signal before buying it and never rewards an uninformative signal", () => {
    // +100 or -60 equally likely. Perfect information raises 20 to 50. With 80% accuracy, 20 to 34.
    const tests = [[10000, 0], [8000, 2000], [5000, 5000]].map((positiveBps, i) => ({
      question: String(i), positiveBps, cost: i ? "3" : "20",
    }));
    const ranked = valueInformation([{ weightBps: 5000, npv: "100" }, { weightBps: 5000, npv: "-60" }], tests, "10");
    expect(ranked.map(x => [x.question, x.net, x.eligible])).toEqual([["1", "11", true], ["0", "10", false], ["2", "-3", false]]);
  });
  it("reconstructs exit equity, preserves path breaches, and enumerates the smallest offered stress", () => {
    const r = analyzeModel(modelSchema.parse(model));
    // EBITDA 20, interest 6, capex 3, no incremental working capital. Cash 10 + 3 × 11.
    expect(r.paths[0]).toMatchObject({ exitEquity: "143", npv: "43", failure: null });
    expect(r.paths[1]).toMatchObject({ failure: "Year 1 liquidity", npv: "-100" });
    expect(r.expectedNpv).toBe("0.1");
    expect(r.breakPoint).toMatchObject({ distance: 1, failure: "Year 1 liquidity" });
    expect(r.tests[0]?.net).toBe("29");
    expect(r.decision).toBe("Investigate");
  });
  it("finds a two-channel break even though each isolated shock survives", () => {
    const r = analyzeModel(modelSchema.parse({ ...model, ask: "100",
      regimes: [base, { ...base, name: "Tight", weightBps: 3000, spreadBps: 1833, claim: "6" }] }));
    expect(r.breakPoint).toMatchObject({ distance: 2, failure: "Year 1 liquidity" });
    expect(r.breakPoint?.shocks).toHaveLength(2);
  });
  it("propagates price response to retained and new sales, cash and debt capacity", () => {
    const r = analyzeModel(modelSchema.parse({ ...model, priceBps: 1000, priceResponseBps: 20000, newSales: "10" }));
    expect(r.paths[0]?.years[0]).toMatchObject({ revenue: "96", ebitda: "18", cash: "19.4", capacity: "72" });
  });
});

describe("Adversarial decision reversals (synthetic, separate from filing scores)", () => {
  it.each([
    ["growth funded by slow collection", { sales: "200", priorSales: "90" }, "growth"],
    ["hidden obligations", { disputedClaim: "25" }, "claims"],
    ["a dominant account", { sales: "100", topCustomerSales: "60" }, "customer"],
    ["near-term refinancing", { cash: "3", dueWithinYear: "100" }, "maturity"],
    ["profit without cash", { netIncome: "1000", operatingCash: "-50" }, "quality"],
  ] as const)("flags %s and shows a way to falsify it", (_name, change, id) => {
    const result = assess({ mode: "scenario", statement: { ...statement, facts:{ ...figures, ...change } } }, [], cutoff);
    expect(result.graph.find(n => n.id === id)).toMatchObject({ status: "adverse", falsify: expect.any(String) });
    expect(result.decision).toBe("Investigate");
  });
  it("resists favorable duplicate sources and refuses duplicate JSON members", () => {
    const good = exhibit("a", "vendor", "15");
    const copied = Array.from({length: 8}, (_, i) => exhibit(String(i), "vendor"+i, "15.00"));
    const result = assess({mode:"exhibits"}, [good, ...copied, exhibit("b","ledger","-2")], cutoff);
    expect(result.families).toHaveLength(2);
    expect(result.conflicts).toEqual(["operatingCash"]);
    expect(result.screen?.cashGap).toBeNull();
    const bad = { ...good, content: good.content.replace('"15"', '"-4","operatingCash":"15"') };
    expect(assess({mode:"exhibits"},[bad],cutoff).screen).toBeNull();
  });
  it("holds an apparent winner for missing evidence and rejects a price above every path", () => {
    const clear = { ...model, ask:"80", regimes:[base,{...base,name:"Other",weightBps:3000,claim:"1"}] };
    expect(assess({mode:"scenario",model:clear},[],cutoff).decision).toBe("Insufficient evidence");
    expect(assess({mode:"scenario",model:{...clear,ask:"400"}},[],cutoff).decision).toBe("Reject current terms");
    const complete = { ...figures, operatingCash:"25", currentAssets:"80", sales:"100", priorSales:"80",
      topCustomerSales:"15", disputedClaim:"0", cash:"12", dueWithinYear:"5" };
    const prepared = assess({mode:"scenario",model:clear,statement:{...statement,facts:complete}},[],cutoff);
    expect(prepared.decision).toBe("Review with committee");
    expect(prepared.executionAuthorityGranted).toBe(false);
    expect(assess({mode:"scenario",statement:{...statement,facts:complete}},[],cutoff).decision).toBe("Wait");
  });
  it("prices correlated shocks jointly, reprices risk after a finding and stops unaffordable tests", () => {
    const r = analyzeModel(modelSchema.parse({...model, budget:"0"}));
    expect(r.tests[0]).toMatchObject({eligible:false, ifPositive:{weights:["0","1"],expectedNpv:"-100"},
      ifNegative:{weights:["1","0"],expectedNpv:"43"}});
    expect(r.decision).toBe("Negotiate");
    expect(r.sensitivity).toEqual([{omitted:"claim",npvChange:"143",remainingFailure:null}]);
  });
  it("distinguishes refinance shortfalls from weak operating cash and never assumes refinancing proceeds", () => {
    const r = analyzeModel(modelSchema.parse({...model,refinanceMultiple:"1"}));
    expect(r.paths[0]?.failure).toBe("Year 2 refinancing");
    expect(r.paths[0]?.years[1]).toMatchObject({debt:"20",paydown:"40",cash:"-8"});
  });
  it("reports a covenant breach before a favorable exit and closes its debt bridge at the boundary", () => {
    const breach = analyzeModel(modelSchema.parse({...model,maxLeverage:"2.9999"}));
    const exact = analyzeModel(modelSchema.parse({...model,maxLeverage:"3"}));
    expect(breach.paths[0]).toMatchObject({failure:"Year 1 covenant",exitEquity:"0"});
    expect(exact.paths[0]).toMatchObject({failure:null,exitEquity:"143"});
  });
});
