import { cmp, sub, round } from "@finnor/underwriting";
import { reconcile, type Exhibit, type RequestInput, type Reconciled } from "./evidence";
import { analyzeModel } from "./model";
import { hypotheses, screen } from "./screen";
export { requestSchema, type Exhibit } from "./evidence";

type Analysis = ReturnType<typeof analyzeModel>;
type Thesis = { name: string; argument: string; reverse: string };

// Each lens sees only the frozen facts and computed paths, never another
// argument or the proposed decision. No count of favorable lenses is used.
const lenses: ((r: Reconciled, a: Analysis | null) => Thesis)[] = [
  (r, a) => {
    const path = a?.paths.find(p => p.name === a.best);
    return { name: "Upside", argument: path ? path.name + " produces USD " + round(path.npv, 4) + " versus alternative in present value." :
      r.facts.operatingCash ? "Test whether USD " + r.facts.operatingCash + " of operating cash understates normalized collections." :
      "The upside requires durable collections and customer retention.",
      reverse: "Disprove with post-period refunds, cancellations and missed renewals on the same cohorts." };
  },
  (r, a) => {
    const path = a?.paths.find(p => p.name === a.worst);
    return { name: "Downside", argument: path ? path.name + " produces USD " + round(path.npv, 4) + " versus alternative. " +
      (path.failure ?? "No modeled breach.") : r.revisions[0] ? "The recorded revenue revision is USD " + r.revisions[0].change + ". Test the renewal base." :
      "A customer loss or collection delay could coincide with a debt maturity.",
      reverse: "Require customer confirmations, a cash bridge and binding lender capacity through the stressed date." };
  },
  r => {
    const { netIncome, operatingCash } = r.facts;
    const gap = netIncome && operatingCash ? sub(netIncome, operatingCash) : null;
    return { name: "Misstatement test", argument: (gap ? "Profit less cash is USD " + gap + ". " : "") +
      "If price or compensation depends on earnings, test for early recognition, deferred costs and undisclosed obligations. Intent is unknown.",
      reverse: "Match cutoff entries to independent bank receipts, delivery acceptance, credit notes and counsel replies." };
  },
  r => ({ name: "Alternative explanation", argument: r.conflicts.length || r.revisions.length ?
    "A change of scope, accounting basis or reporting period could explain the difference." :
    "Seasonal inventory or receivables investment could depress cash without impairing the franchise.",
    reverse: "Obtain the like-for-like bridge and look for reversal after one complete collection cycle." }),
  (_r, a) => ({ name: "Other use of capital", argument: a ?
    "The supplied alternative compounds USD " + a.openingEquity + " to USD " + a.alternativeProceeds + " in three years." :
    "Keep capital available until a duration-matched alternative and the full entry cheque are known.",
    reverse: "Verify availability, duration, fees and risk on the competing deployment and compare net proceeds." }),
];

export function assess(input: RequestInput, exhibits: Exhibit[], cutoff: string, signal?: AbortSignal) {
  const r = reconcile(input, exhibits, cutoff);
  const metrics = screen(r.facts);
  // Calibration used annual cash flows released in 2017 Q1. Never put
  // this diagnostic in a reconstruction from before that training cut.
  if (!r.yearEnd || r.yearEnd < "2017-12-31" || cutoff < "2017-04-01") metrics.probability = null;
  const graph = hypotheses(r, metrics);
  const model = input.model ? analyzeModel(input.model, signal) : null;
  const theses = lenses.map(lens => lens(r, model));
  const risk = ["maturity","claims","conversion","liquidity","customer","quality","growth"]
    .map(id => graph.find(n => n.id === id)!).find(n => n.status === "adverse");
  if (model) {
    const bad = model.paths.filter(p => p.failure || cmp(p.npv, "0") < 0);
    graph.push({ id: "entry", claim: "Capital survives all modeled paths and earns the alternative return",
      dependsOn: ["quality","maturity","customer","claims","growth"],
      status: model.breakPoint ? "adverse" : "supported",
      supporting: model.paths.filter(p => !bad.includes(p)).map(p => p.name),
      opposing: [...bad.map(p => p.name), ...(model.breakPoint ? [model.breakPoint.failure] : [])],
      materiality: "Worst negative NPV in USD " + model.downside, uncertainty: "Conditional on supplied joint regimes and recovery.",
      falsify: "Rebuild the first binding cash, covenant or return constraint from executed terms." });
  }
  let decision = model?.decision ?? "Insufficient evidence";
  let next = model?.next ?? "Supply annual cash flow, earnings, the balance sheet and priced entry assumptions.";
  if (r.conflicts.length || r.gaps.length) {
    decision = "Insufficient evidence";
    next = r.conflicts.length ? "Reconcile " + r.conflicts.join(", ") + " to the signed primary source before relying on the model." : r.gaps[0]!;
  } else if (risk && (!model || decision === "Review with committee")) {
    decision = "Investigate";
    next = risk.falsify;
  } else if (!model && r.evidence.length) {
    decision = "Wait";
    next = "Wait for a binding term sheet, cohort bridge, cash forecast and matched alternative.";
  }
  const linked = graph.map(node => ({
    ...node, unresolved: node.dependsOn.filter(id => graph.find(n => n.id === id)?.status !== "supported"),
  }));
  const entry = linked.find(node => node.id === "entry");
  if (decision === "Review with committee" && entry?.unresolved.length) {
    decision = "Insufficient evidence";
    next = graph.find(node => node.id === entry.unresolved[0])!.falsify;
  }
  const positive = decision === "Review with committee" || decision === "Negotiate";
  const counter = theses[positive ? 1 : 0]!;
  const breakPoint = model?.breakPoint;
  const reverse = r.conflicts.length || r.gaps.length ? next :
    decision === "Insufficient evidence" && entry?.unresolved.length ?
      "Clear the open dependencies (" + entry.unresolved.join(", ") + ") and verify the price and downside limits." :
    model ? (model.priceLimit === null ? "Restore a viable, non-breached path." :
      "Recheck the expected-value boundary at USD " + round(model.priceLimit, 4) + " entry EV, holding debt fixed.") +
      " " + (breakPoint ? "Require a remedy for " + breakPoint.failure + " in " + breakPoint.state + "." :
        "Reopen on any cash, leverage or alternative-return breach.") + (risk ? " " + risk.falsify : "") :
      risk?.falsify ?? next;
  return { cutoff, basis: input.mode, executionAuthorityGranted: false as const,
    ...r, screen: r.evidence.length ? metrics : null, graph: linked, theses, model, decision, next,
    counterargument: decision === "Investigate" && model?.tests[0]?.eligible ?
      "If the signal is unreliable, the test may waste USD " + model.tests[0].cost +
      " and delay the decision. " + counter.argument : counter.argument, reverse,
    limitations: [
      "Screening only. Source identity and arithmetic do not establish economic truth or independent review.",
      "Cash risk is an experimental public-company estimate of next-year negative operating cash, trained on 361 earlier US filing pairs. It does not estimate buyout loss.",
      ...(model ? ["All scenarios, weights, signal reliability and response assumptions are supplied. No causal effect is inferred.",
        "Annual three-year model. Constant margin, tax on positive EBITDA less interest, no depreciation, fees, FX or intra-year liquidity. Any breach locks the stated terminal recovery.",
        "The first break minimizes summed fractions of each supplied stress at 0%, 50% and 100% within one regime. Plausibility requires review. Tests are priced one at a time."] : []),
    ],
  };
}
