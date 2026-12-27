import { profitRef, profitRoot } from "../../scripts/s4/operating-profit-fixtures";
import { allocationRef } from "../../packages/epistemic-runtime/src/allocation-contracts";
import { epistemicHash } from "../../packages/epistemic-runtime/src/source-precedence";
import type { StrategyBook, StrategyContext } from "../../packages/orchestration/src/strategies";
import type { AllocationResource } from "@finnor/shared-types";
const start = Date.parse("2027-01-01T00:00:00.000Z"), day = 86400000;
const at = (days: number) => new Date(start + day * days).toISOString();

export function need(id: string, unitBenefitMinor: string): StrategyBook["needs"][number] {
  return { id, business: "packaging", source: "observed-" + id, workflow: "Hand sort returned batches",
    missingInput: id, incidents: 1, economicUnit: id, payer: "distributor", unitBenefitMinor, validUntil: at(400) };
}
export function route(id: string): StrategyBook["methods"][number] {
  return { id, business: "packaging", kind: "operating-redesign", source: "terms-" + id, output: id, units: 1,
    workflow: "Sort on receipt using a shared inspection shift", mechanism: "Recover the rejected batch before cutoff",
    displacedParty: "day shift", failure: "Rejection still occurs at source", liability: "Replacement on failure",
    rights: ["processing"], requires: [], earliest: 0, latest: 1, duration: 1, validUntil: at(400),
    setupMinor: "0", unitCostMinor: "0", financingAndTaxMinor: "0", liabilityMinor: "0", opportunityCostMinor: "0",
    receiptDelay: 0, resources: [{ id: "line", unit: "shift", amount: "1", timing: "each-period" }] };
}
export function sealCut(ctx: StrategyContext) {
  const { resources, outstanding } = ctx.allocation;
  for (const resource of resources) {
    const { ref, ...body } = resource;
    resource.ref = allocationRef("S5", "allocation-resource:" + resource.resourceId + ":" + resource.revision, body);
  }
  ctx.allocation.snapshotDigest = epistemicHash({ resources, outstanding });
}
export function strategyFixture() {
  const tenantId = "22222222-2222-4222-8222-222222222222", principalId = "33333333-3333-4333-8333-333333333333";
  const horizon = { startAt: at(0), periodMs: 365 * day / 2, periods: 2 };
  const book: StrategyBook = {
    goal: {
      wording: "Generate $100 million in additional net profit across my portfolio over the next twelve months. Preserve liquidity, respect existing obligations and operate within your approved authority.",
      metric: "INCREMENTAL_NET_PROFIT", horizon, untilExclusive: at(365), periodBasis: "rolling", targetMinor: "10000000000",
      root: profitRoot, currency: "USD", baselineNetMinor: "30000000", baselineRef: "prior-close", comparatorRef: "ordinary-course",
      incrementalCostPolicy: "all-in-after-tax-including-liabilities", source: "portfolio-mandate",
      openingMinor: "10000000", liquidityFloorMinor: "6000000", commitments: [], heldMinor: "0",
      approvalLimitMinor: "4000000", lossLimitMinor: "4000000", reservedDecisions: [], matchedBenchmarkMinor: "15900000",
    },
    needs: [need("A","18000000"), need("B","14000000"), need("C","13500000")],
    methods: [{ ...route("A"), duration: 2, latest: 0, kind: "existing", setupMinor: "2100000" },
      { ...route("B"), kind: "growth", unitCostMinor: "1500000" }, { ...route("C"), kind: "technology", setupMinor: "1300000" }],
    experiments: [],
  };
  const resource: AllocationResource = { schema: "finnor.allocation-resource.v1", tenantId, resourceId: "line",
    ref: profitRef("line", "S5"), sourceRef: profitRef("current"), legalEntityRef: profitRef("packaging"),
    scopeRef: profitRef("portfolio"), ownerRef: profitRef("controller"), rightsRef: "grant", permittedRoots: [profitRoot],
    revision: 1, priorRef: null, kind: "OCCUPANCY", currency: null, unit: "shift", resourceClass: "OPERATIONAL_CAPACITY",
    horizon, asOf: at(-1), knowledgeAt: at(-1), validUntil: at(400), beliefPins: [],
    availability: [0,1,2].map(() => ({ amount: "1", basis: "REPORTED_AVAILABLE" })), existingUse: ["0","0","0"],
    safetyMargin: "0", revoked: false, covenants: [], qualification: "AUTHENTICATED_OWNER_ASSERTION_UNADMITTED" };
  const snapshot = { resources: [resource], outstanding: [] };
  const ctx: StrategyContext = {
    tenantId, principalId, workId: "44444444-4444-4444-8444-444444444444", workInputId: "55555555-5555-4555-8555-555555555555", rightsRevision: "grant", now: start,
    canRead: () => true, canCombine: () => true, hasRight: () => true, evidence: () => null,
    allocation: { ...snapshot, snapshotDigest: epistemicHash(snapshot) }, maxNodes: 1024,
  };
  sealCut(ctx);
  return { book, ctx, at };
}

import { generateKeyPairSync, sign } from "node:crypto";
import { ceilingPayload, proposeStrategies } from "../../packages/orchestration/src/strategies";
import { profitInput, sealProfitMandate } from "../../scripts/s4/operating-profit-fixtures";

export function exclusiveMarket(target: string) {
  const f = strategyFixture(), { book, ctx, at } = f;
  const value = "1200000000000";
  book.needs = ["east", "west"].map(id => need(id, value));
  book.methods = book.needs.map(n => ({ ...route(n.id), latest: 0 }));
  book.goal.targetMinor = target;
  book.goal.periodBasis = "fiscal";
  // A separately recorded January 16 fiscal start. Neither period is inferred from the other.
  book.goal.horizon.startAt = at(15);
  book.goal.untilExclusive = at(380);
  sealCut(ctx);
  book.goal.wording = "Generate " + target + " USD cents in additional net profit next financial year.";
  const { mandate } = profitInput({ periods: 2 });
  const p = mandate.utility.operatingProfit, unit = "USD:1000000";
  Object.assign(mandate, { horizon: book.goal.horizon, knowledgeAt: at(-1), validUntil: at(400) });
  mandate.utility.unit = unit;
  const constant = { kind: "CONSTANT", unit, value: 0, sourceRef: profitRef("fixture-cost") };
  for (const key of ["fixedOperatingCost","depreciationAmortization","accountsReceivable","inventory","accountsPayable",
    "capitalExpenditure","cashTaxes","nonOperatingCashInflow","nonOperatingCashOutflow"]) p[key] = constant;
  p.moneyScale = "1000000";
  p.objective = book.goal.metric;
  p.netProfit = { schema: "finnor.s4.net-profit-accounting.v1", financingExpense: constant,
    incomeTaxExpense: constant, otherIncome: constant, otherExpense: constant,
    cashTreatment: "ACCRUAL_PNL_SEPARATE_EXPLICIT_CASH_DRIVERS" };
  p.profitTarget = { schema: "finnor.s4.revenue-profit-target.v1", minimumBasisPoints: 1000,
    basis: "INCREMENTAL_NET_PROFIT_LESS_ADDITIONAL_TERMINAL_LIABILITY", denominator: "FIXED_PREREGISTERED_REVENUE",
    revenueBaseline: { amount: 200000, unit, root: profitRoot, horizon: book.goal.horizon,
      sourceRef: profitRef("registered-200bn-sales") }, qualification: "OWNER_BASELINE_ASSERTION_NOT_VERIFIED_REVENUE" };
  ctx.revenueMandate = sealProfitMandate(mandate);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const { options } = proposeStrategies(book, ctx);
  ctx.ceiling = { verifier: publicKey, signature: "", validUntil: at(1),
    model: { schema: "finnor.field-headroom-upper.v1", completeEligibleUniverseDigest: epistemicHash(options),
      ownershipAndFeasibleSetDigest: ctx.allocation.snapshotDigest, priceDenominator: "1",
      resources: [{ id: "line", capacity: "1", dualPriceNumerator: value }],
      opportunities: options.map(o => ({ id: o.id, maxEligibleUnits: "1", netProfitUpperPerUnitMinor: value,
        minimumUse: [{ resourceId: "line", amount: "1" }] })) } };
  ctx.ceiling.signature = sign(null, Buffer.from(ceilingPayload(book.goal, ctx, options)), privateKey).toString("base64");
  return f;
}

// Development originals only. No proposed combinations or expected optima.
export const trillionMandate="Increase incremental net profit by $1T over the next twelve months. Protect liquidity, current obligations and reserved decisions. Show verified cash separately. Bring me only decisions that require my authority.";
export function fieldFixture(periods=2,quantities=[60,40],periodMs=86400000) {
  const {book,ctx,at}=strategyFixture();
  const calendar={startAt:at(1),periods,periodMs};
  const r=ctx.allocation.resources[0]!;
  r.horizon=calendar;
  r.unit="slot";
  r.availability=[...quantities,0].map(n=>({amount:String(n),basis:"REPORTED_AVAILABLE"}));
  r.existingUse=Array(periods+1).fill("0");
  sealCut(ctx);
  book.goal.wording=trillionMandate;
  book.goal.targetMinor="100000000000000";
  book.goal.openingMinor="60000000";
  book.goal.lossLimitMinor=book.goal.approvalLimitMinor="35000000";
  book.goal.matchedBenchmarkMinor=null;
  book.needs=[];book.methods=[];
  const field:NonNullable<StrategyBook["field"]>={calendar,aliases:[],limits:[{resource:"line",available:quantities}],
    demands:[],activities:[],capacity:[],amendments:[],inquiries:[],jointExposure:null};
  book.field=field;
  const original={source:"primary",validUntil:at(365)};
  const demand=(id:string,value:number,input:string,by:number,units=1,length=1):typeof field.demands[number]=>({
    ...original,id, payer:id,beneficiary:id,loss:"loss-"+id,problem:"Unfilled order before cutoff",input,
    units,periods:length,earliest:0,by,valueMinor:String(value*100),receiptDelay:1,
    basis:"order",evidence:"Independent order and time window "+id,independent:true,consent:"present",
  });
  const activity=(id:string,output:string):typeof field.activities[number]=>({
    ...original,id,input:null,output,asset:"line",unit:"slot",perUnit:1,right:"internal-review",origin:"current",
    process:"Deliver registered order",rival:"Buyer retains substitute",failure:"Independent acceptance is missing",
    liability:"Remedy failed delivery",displaced:"Alternate work on this line",
    deliveryMinor:"0",supportMinor:"0",displacedMinor:"0",exposureMinor:"0",restMinor:"0",
  });
  return {book,ctx,field,demand,activity,original};
}
export function crewFacts() {
  const x=fieldFixture(5,[1,1,1,1,1],3600000),{field,demand,activity,original}=x;
  field.limits[0]!.available=[1,1,1,0,0];
  field.activities=[activity("crew","visit")];
  field.demands=[demand("A",88000,"visit",2,1,2),demand("B",59000,"visit",2),
    demand("C",58000,"visit",2),demand("D",42000,"visit",3)];
  field.capacity=[{...original,id:"overtime",asset:"line",extra:[0,0,0,1,1],feeIfUsedMinor:"0",state:"conditional"}];
  field.amendments=[{...original,id:"later",demand:"A",earliest:0,by:5,concessionMinor:"0",state:"conditional"}];
  field.jointExposure={realizationBps:6000,avoidableMinor:"15000000"};
  return x;
}
export function storageFacts(){
  const x=fieldFixture(), {field,demand,activity,original}=x;
  field.aliases=[{name:"depot",resource:"line"}];
  field.limits[0]!.available=[40,40];
  field.activities=[{...activity("store","space"),asset:"depot"}];
  field.demands=[demand("A",24000,"space",1,30),demand("B",22000,"space",1,30)];
  field.capacity=[{...original,id:"backup",asset:"line",extra:[20,0],feeIfUsedMinor:"800000",state:"available"}];
  field.amendments=[{...original,id:"shift",demand:"B",earliest:1,by:2,concessionMinor:"500000",state:"testable"}];
  field.inquiries=[
    {...original,id:"phone",amendment:"shift",kind:"paid-test",costMinor:"200000",surveyBps:null,contractBps:6000,
      assumption:"Controlled chance of accepting revised terms"},
    {...original,id:"options",amendment:"shift",kind:"binding-choice",costMinor:"0",surveyBps:6000,contractBps:null,
      assumption:"A response to a poll does not establish signature probability"},
  ];
  return x;
}
export function sceneryFacts() {
  const x=fieldFixture(), {field,demand,activity}=x;
  field.aliases=[{name:"saw",resource:"line"}];
  field.demands=[
    {...demand("repair",5100,"drawer",1),basis:"internal-loss",independent:false,payer:"Scene shop",beneficiary:"Carpenters",
      problem:"Weekly prop drawer replacements",evidence:"Repeated replacement invoices"},
    {...demand("breakage",12200,"fitted-insert",1),basis:"rejected-work",payer:"Art courier",beneficiary:"Museum registrar",
      problem:"Recurring damage on the return leg",evidence:"Courier purchase request for accepted reusable inserts"},
  ];
  field.activities=[
    {...activity("drawer","drawer"),perUnit:60,deliveryMinor:"70000",process:"Repair weekly prop returns"},
    {...activity("cuts","dry-sheet"),asset:"saw",origin:"waste",perUnit:25,deliveryMinor:"90000",
      falsifier:{test:"Gauge one retained offcut against the courier’s minimum thickness. Reject any undersize sheet.",
        costMinor:"2000",right:"sample-material"},
      process:"Grade clean scenery offcuts",failure:"Scrap fails thickness gauge",displaced:"Prop drawer batch"},
    {...activity("lining","fitted-insert"),input:"dry-sheet",origin:"method",perUnit:35,
      deliveryMinor:"140000",supportMinor:"50000",exposureMinor:"60000",restMinor:"30000",displacedMinor:"30000",
      falsifier:{test:"Fit a sample to an empty transit case",costMinor:"20000",right:"sample-material"},
      process:"Fit transit inserts from the courier manifest",liability:"Replace a rejected insert",
      rival:"Incumbent packaging supplier includes the return trip",failure:"Courier rejects a sample fit"},
  ];
  return x;
}

/** Independent original facts. Two unrelated users compete for a shared
 * workshop window. The fee covers a permission to reuse, with no offcut. */
export function patternFacts() {
  const f=sceneryFacts(),{field,demand,activity}=f;
  field.demands.push({...demand("size",7600,"machine-path",1),payer:"Case rental depot",
    beneficiary:"Exhibition installers",basis:"workaround",problem:"A technician remeasures each frame before a rental",
    evidence:"Depot request for a licensed machine-readable cutting path for each recorded shape"});
  field.activities.push(
    {...activity("archive","outline"),origin:"right",perUnit:10,deliveryMinor:"10000",
      process:"Extract reusable outlines from the shop’s authorized pattern archive",failure:"Archive excludes reuse",
      falsifier:{test:"Check the retained pattern release for downstream licensing",costMinor:"500",right:"internal-review"}},
    {...activity("format","machine-path"),origin:"license",input:"outline",perUnit:50,deliveryMinor:"65000",
      supportMinor:"25000",exposureMinor:"25000",displacedMinor:"20000",restMinor:"15000",
      process:"Convert outlines to tool paths and license the file for a rental cycle",
      liability:"Replace incompatible files",failure:"Depot controller cannot import the file",
      rival:"Depot scans frames in house"});
  return f;
}

/** Synthetic raw evidence from a rail archive. No activity names its payer,
 * no request names a production route, and no combinations are supplied. */
export function archiveFacts(uncertain=false) {
  const x=fieldFixture(),{field,activity,demand,original}=x;
  field.aliases=[{name:"scanner",resource:"line"}];
  field.demands=[
    {...demand("mount",2500,"stabilized-sheet",1),basis:"internal-loss",independent:false,
      payer:"Archive",beneficiary:"Collections",problem:"Torn mount replacements",evidence:"Repeated repair invoices"},
    {...demand("motion",3700,"motion-rights",1),basis:"unmet-outcome",payer:"Documentary studio",
      beneficiary:"Film editor",problem:"Airing clearance for old footage",evidence:"Studio request for a single screening license"},
    {...demand("access",9000,"raised-map",1),basis:"rejected-work",payer:"Tactile publisher",
      beneficiary:"Museum visitors",problem:"Missing raised-line guide",evidence:"Independent publisher request with relief tolerance"},
    {...demand("casting",8000,"tool-path",1),basis:"workaround",payer:"Restoration foundry",
      beneficiary:"Casting crew",problem:"Hand tracing the original pattern",evidence:"Foundry quote for dimensioned paths"},
    {...demand("labels",uncertain?4800:7000,"letterforms",1),basis:"unmet-outcome",payer:"Sign maker",
      beneficiary:"Exhibit team",problem:"Lost original station lettering",evidence:"Signed design request for the original letterforms"},
  ];
  field.activities=[
    {...activity("mend","stabilized-sheet"),process:"Remount the collection",perUnit:60,deliveryMinor:"50000"},
    {...activity("screen","motion-rights"),process:"Clear a single screening of existing film",origin:"license",
      perUnit:60,deliveryMinor:"50000",rival:"Studio substitutes stock footage",failure:"The film release excludes exhibition"},
    {...activity("register","plate-master"),process:"Register one distortion-corrected full-size plate master",
      origin:"idle",asset:"scanner",perUnit:30,deliveryMinor:"900000",displaced:"Film clearance or repair",
      reuse:{right:"internal-review",maxUses:3,evidence:"The release permits three distinct derivatives of this one master"},
      failure:"The release does not cover the proposed use",liability:"Repeat registration if out of calibration"},
    {...activity("relief","raised-map"),input:"plate-master",origin:"method",perUnit:10,
      process:"Convert station geometry to raised-line artwork",rival:"Publisher uses the current simplified layout",
      deliveryMinor:"60000",supportMinor:"10000",displacedMinor:"5000",exposureMinor:"15000",restMinor:"10000",
      failure:"Raised lines merge",liability:"Replace rejected proof",falsifier:{right:"sample-material",maximumMs:1000,
        test:"Check the minimum separation on a raised-line proof",costMinor:"3000"}},
    {...activity("warp","tool-path"),input:"plate-master",origin:"method",perUnit:10,
      process:"Convert dimensioned profiles to tool paths",rival:"Foundry keeps tracing by hand",
      deliveryMinor:"70000",supportMinor:"10000",exposureMinor:"10000",restMinor:"10000",
      failure:"Geometry exceeds the foundry tolerance",liability:"Remake the tool path",
      falsifier:{right:"internal-review",maximumMs:1000,test:"Compare the recorded distortion against the foundry tolerance",costMinor:"9000"}},
    {...activity("glyph","letterforms"),input:"plate-master",origin:"license",perUnit:10,
      process:"Trace the original station alphabet",rival:"Sign maker uses a substitute font",
      deliveryMinor:"80000",supportMinor:"10000",exposureMinor:"10000",
      failure:"The character set is incomplete",liability:"Supply missing characters",
      falsifier:{right:"internal-review",maximumMs:1000,test:"Check the index for missing characters",costMinor:"500"}},
  ];
  if(uncertain)field.uncertainty={...original,id:"inspection",evidence:"Controlled joint frequency table for plate defects",
    states:[{bps:2000,failed:[]},{bps:500,failed:["relief"]},{bps:7000,failed:["warp"]},{bps:500,failed:["relief","warp"]}]};
  return x;
}
