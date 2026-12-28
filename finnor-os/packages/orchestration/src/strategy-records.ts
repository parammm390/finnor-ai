import { epistemicHash } from "../../epistemic-runtime/src/source-precedence";
import { z } from "zod";
import type { KeyObject } from "node:crypto";
import type { AllocationSnapshot } from "../../private-equity/src/allocation-store";
import type { EconomicMandate } from "@finnor/shared-types";
import type { HeadroomModel } from "../../epistemic-runtime/src/field-programme";
import type { NegotiationSource } from "./strategy-trade";
import type { GrowthSource } from "./strategy-venture";

const key = z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/);
const text = z.string().trim().min(1).max(1024);
const money = z.string().regex(/^(?:0|[1-9][0-9]{0,25})$/);
const positive = money.refine(x => BigInt(x) > 0n);
const instant = z.iso.datetime({ precision: 3 });
const period = z.int().min(0).max(23);
const count = z.int().positive().max(1_000_000);
const distinct = (xs: string[]) => new Set(xs).size === xs.length;
const goal = z.strictObject({
  wording: z.string().min(1).max(8000), metric: z.literal("INCREMENTAL_NET_PROFIT"),
  currency: z.literal("USD"), targetMinor: positive,
  root: z.strictObject({ entityType: text, entityId: z.uuid() }),
  horizon: z.strictObject({ startAt: instant, periods: z.int().min(1).max(24), periodMs: z.int().positive().max(31536000000) }),
  untilExclusive: instant, periodBasis: z.enum(["rolling", "fiscal", "explicit"]),
  source: text, baselineRef: text, baselineNetMinor: z.string().regex(/^(?:0|-?[1-9][0-9]{0,25})$/),
  comparatorRef: text, incrementalCostPolicy: text, matchedBenchmarkMinor: positive.nullable(),
  openingMinor: money, heldMinor: money, liquidityFloorMinor: money, approvalLimitMinor: money, lossLimitMinor: money,
  commitments: z.array(z.strictObject({ id: key, at: instant, amountMinor: money })).max(1024),
  reservedDecisions: z.array(key).max(128),
}).refine(g => Date.parse(g.horizon.startAt) + g.horizon.periods * g.horizon.periodMs === Date.parse(g.untilExclusive)
  && distinct(g.commitments.map(c => c.id)), "Inconsistent reporting horizon or duplicate obligation");

const observed = z.strictObject({ id: key, business: key, source: text, workflow: text, validUntil: instant });
const need = observed.extend({
  missingInput: key, economicUnit: key, incidents: count, unitBenefitMinor: money, payer: text,
});
export const strategyMethod = observed.extend({
  kind: z.enum(["existing", "operating-redesign", "growth", "technology", "acquisition", "partnership",
    "byproduct", "contract", "new-venture"]),
  output: key, units: count, mechanism: text, displacedParty: text, failure: text, liability: text,
  rights: z.array(key).min(1).max(16), requires: z.array(key).max(16),
  earliest: period, latest: period, duration: z.int().min(1).max(24), receiptDelay: z.int().nonnegative().max(365),
  setupMinor: money, unitCostMinor: money, financingAndTaxMinor: money, liabilityMinor: money, opportunityCostMinor: money,
  resources: z.array(z.strictObject({ id: text, unit: text, amount: positive, timing: z.enum(["start", "each-period"]) })).min(1).max(16),
}).refine(m => m.earliest <= m.latest && distinct(m.resources.map(r => r.id)) && distinct(m.requires) && distinct(m.rights));

// A fact describes what is missing, available or observed. No selected
// allocation, combination, forecast result or permission can enter here.
const event = z.strictObject({
  id:key, source:text, validUntil:instant,
});
const quant = z.int().min(0).max(1000000);
const probability = z.int().min(0).max(10000);
const range = z.int().min(1).max(24);
const field = z.strictObject({
  calendar:z.strictObject({startAt:instant,periodMs:z.int().positive().max(31536000000),periods:range}),
  aliases:z.array(z.strictObject({name:key,resource:key})).max(64),
  limits:z.array(z.strictObject({resource:key,available:z.array(quant).max(24)})).max(16),
  demands:z.array(event.extend({
    payer:text, beneficiary:text, loss:key, problem:text, input:key, units:count, periods:range,
    earliest:period, by:range, valueMinor:positive, receiptDelay:period,
    basis:z.enum(["order","internal-loss","rejected-work","workaround","unmet-outcome"]),
    evidence:text, independent:z.boolean(), consent:z.enum(["present","absent","unknown"]),
  })).max(64),
  activities:z.array(event.extend({
    input:key.nullable(), output:key, asset:key, unit:key, perUnit:count, right:key,
    origin:z.enum(["current","idle","waste","right","workaround","method","license","acquisition","research"]),
    process:text, rival:text, failure:text, liability:text, displaced:text,
    falsifier:z.strictObject({test:text,costMinor:money,right:key,
      maximumMs:z.int().positive().max(86400000).optional()}).optional(),
    // A source lot can be non-rival. Downstream delivery is always charged per order.
    reuse:z.strictObject({maxUses:z.int().min(2).max(64),right:key,evidence:text}).optional(),
    deliveryMinor:money, supportMinor:money, displacedMinor:money, exposureMinor:money, restMinor:money,
  })).max(64),
  capacity:z.array(event.extend({
    asset:key, extra:z.array(quant).max(24), feeIfUsedMinor:money, state:z.enum(["available","conditional"]),
  })).max(1),
  amendments:z.array(event.extend({
    demand:key, earliest:period, by:range, concessionMinor:money,
    state:z.enum(["conditional","testable"]),
  })).max(1),
  inquiries:z.array(event.extend({
    amendment:key, kind:z.enum(["paid-test","binding-choice"]), costMinor:money,
    // A poll rate alone never substitutes for the probability that the
    // amendment becomes executable. Each channel has its own evidence.
    contractBps:probability.nullable(), surveyBps:probability.nullable(), assumption:text,
  })).max(8),
  uncertainty:event.extend({
    evidence:text,
    // One observed joint distribution. No independent-probability assumption.
    states:z.array(z.strictObject({bps:z.int().min(1).max(10000),failed:z.array(key).max(8)})).min(1).max(16),
  }).optional(),
  jointExposure:z.strictObject({realizationBps:probability,avoidableMinor:money}).nullable(),
}).superRefine((f,c)=>{
  const bad=(message:string)=>c.addIssue({code:"custom",message});
  if(!distinct([...f.activities,...f.demands,...f.inquiries,...f.amendments,...f.capacity].map(x=>x.id))
    || !distinct(f.aliases.map(a=>a.name)) || !distinct(f.limits.map(l=>l.resource))) bad("Non-unique field identities");
  if(f.activities.some(a=>a.reuse && (a.input!==null || a.origin==="research")))
    bad("Only a verified source activity may supply a reusable lot");
  if(f.uncertainty){
    const scenarios=f.uncertainty.states, ids=new Set(f.activities.map(a=>a.id));
    if(f.amendments.length || f.capacity.some(c=>c.state!=="available") || f.jointExposure
      || scenarios.reduce((v,s)=>v+s.bps,0)!==10000
      || scenarios.some(s=>!distinct(s.failed)||s.failed.some(id=>!ids.has(id)))
      || !distinct(scenarios.map(s=>JSON.stringify([...s.failed].sort())))
      || new Set(scenarios.flatMap(s=>s.failed)).size>8)
      bad("A complete bounded joint distribution over the current operating terms is required");
  }
  if(f.limits.some(l=>l.available.length!==f.calendar.periods) || f.capacity.some(l=>l.extra.length!==f.calendar.periods)
    || [...f.demands,...f.amendments].some(d=>d.by>f.calendar.periods || d.earliest>=d.by)
    || f.amendments.some(a=>!f.demands.some(d=>d.id===a.demand))
    || f.inquiries.some(i=>!f.amendments.some(a=>a.id===i.amendment && a.state==="testable"))) bad("Unbound calendar or outcome");
});
export type StrategyField=z.infer<typeof field>;

export const strategyBook = z.strictObject({
  goal, field:field.optional(),
  needs: z.array(need).max(512),
  methods: z.array(strategyMethod).max(512),
  experiments: z.array(z.strictObject({
    id: key, test: key, source: text, validUntil: instant, maximumMs: z.int().min(0).max(86_400_000),
    costUnits: z.int().positive(), kind: z.enum(["verify-input", "expand-universe"]),
  })).max(128),
}).refine(b=>!b.field || (!b.needs.length && !b.methods.length
  && Date.parse(b.field.calendar.startAt)>=Date.parse(b.goal.horizon.startAt)
  && Date.parse(b.field.calendar.startAt)+b.field.calendar.periods*b.field.calendar.periodMs<=Date.parse(b.goal.untilExclusive)),
  "A field uses one complete population inside the economic horizon").refine(b => [b.needs, b.methods, b.experiments].every(rows => distinct(rows.map(r => r.id))),
  "Duplicate strategy source identity");
export type StrategyBook = z.infer<typeof strategyBook>;
export type StrategyGoal = StrategyBook["goal"];
export type StrategyMethod = StrategyBook["methods"][number];
export type StrategyNeed = StrategyBook["needs"][number];
export type StrategyFact = { id: string; source: string; observedAt: string; validUntil: string; passed: boolean };

/** Only the server supplies this cut. The source document cannot grant the
 * right to join data, authenticate a ceiling, or certify a prerequisite. */
export type StrategyContext = {
  tenantId: string; principalId: string; workId: string; workInputId: string; rightsRevision: string;
  now: number; maxNodes: number; signal?: AbortSignal; deadlineMs?: number; allocation: AllocationSnapshot;
  canRead: (business: string, source: string) => boolean;
  canCombine: (provider: string, beneficiary: string, output: string) => boolean;
  hasRight: (business: string, right: string) => boolean;
  evidence: (test: string, optionId: string) => StrategyFact | null;
  // Resolved by the server. A source field never grants contact or closes an option.
  lineage?: {policyEpoch:string; mandateRevision:string; budgetParent:string|null; evidenceVersions:string[]};
  market?: GrowthSource;
  negotiation?: NegotiationSource;
  revenueMandate?: EconomicMandate;
  ceiling?: { model: HeadroomModel; validUntil: string; signature: string; verifier: KeyObject };
};

export function strategyScope(ctx: StrategyContext) {
  const { tenantId, principalId, workId, workInputId, rightsRevision } = ctx;
  return { tenantId, principalId, workId, workInputId, rightsRevision };
}

export function resolveStrategyBook(raw: unknown, ctx: StrategyContext) {
  const parsed = strategyBook.safeParse(raw);
  if (!parsed.success) return { status: "hold" as const, authorityGranted: false as const,
    missing: [...new Set(parsed.error.issues.map(i => i.path.join(".") || "inconsistent-records"))] };
  const { goal } = parsed.data;
  if (Object.values(strategyScope(ctx)).some(s => typeof s !== "string" || !s.trim()) || !Number.isSafeInteger(ctx.now)
    || !Number.isSafeInteger(ctx.maxNodes) || ctx.maxNodes < 0 || ctx.now >= Date.parse(goal.untilExclusive)
    || ![goal.source, goal.baselineRef, goal.comparatorRef].every(s => ctx.canRead(goal.root.entityId, s))) {
    return { status: "hold" as const, authorityGranted: false as const, missing: ["current-authorized-mandate"] };
  }
  return { status: "ready" as const, book: parsed.data };
}

/** The pre-evaluation branch intent commits to the original decision. V5
 * owns the later evaluation identity and replaces its own dispatch key. */
export function assignmentCapacityKey(revision:string,generation:number,deadlineAt:string) {
  if(!/^[a-f0-9]{64}$/.test(revision) || !Number.isSafeInteger(generation) || generation<1
    || !Number.isFinite(Date.parse(deadlineAt)))
    throw Error("INCOMPLETE_ORIGINAL_ASSIGNMENT");
  return "strategy-"+epistemicHash({revision,generation,deadlineAt});
}
