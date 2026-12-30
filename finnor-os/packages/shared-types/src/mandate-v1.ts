import { z } from "zod";
import { PE_WORLD_ROOT_TYPES } from "./private-equity";

export const Instant = z.string().datetime({ offset: true }).refine(v => !/\.\d{4}/.test(v));
export const Amount = z.string().max(48).regex(/^-?\d+(?:\.\d{1,12})?$/);
export const MoneyRange = z.object({ lower: Amount, upper: Amount }).strict();
const id = z.string().uuid();
const label = z.string().min(1).max(256);
const positive = Amount.refine(v => !v.startsWith("-") && /[1-9]/.test(v));
const nonnegative = Amount.refine(v => !v.startsWith("-"));
export const Root = z.object({ entityType: z.enum(PE_WORLD_ROOT_TYPES), entityId: id }).strict();
export const Period = z.object({ startAt: Instant, endAt: Instant }).strict()
  .refine(p => Date.parse(p.startAt) < Date.parse(p.endAt));
export const EconomicReference = z.object({
  owner: z.string().min(1).max(128), id: z.string().min(1).max(4096), version: label,
  contentDigest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
// S7 keys are content addresses, never Work UUIDs.
export const LedgerRef = EconomicReference.refine(r => r.owner === "S7" && r.version === "s7-economic-record-v2"
  && r.id === "economic-record:" + r.contentDigest);

export const MandateIntent = z.object({
  // Absent on immutable pre-upgrade rows. Verification also checks the original wording.
  requirements: z.object({
    collections: z.boolean(), positive: z.boolean(), incremental: z.boolean(),
    liquidity: z.boolean(), obligations: z.boolean(), unbound: z.boolean(),
  }).strict().optional(),
  metric: z.enum(["incremental_net_profit", "incremental_operating_profit", "unspecified"]),
  target: positive.nullable(), currency: z.string().regex(/^[A-Z]{3}$/).nullable(),
  horizon: z.enum(["rolling_months", "next_fiscal_year", "unspecified"]),
  months: z.number().int().positive().max(120).nullable(),
  multiple: positive.nullable(),
}).strict();

// One outstanding ledger observation across selection, scheduling and settlement.
// Its presence cannot establish delivery, spendability or permission.
export const deliveryProof = "independent reconciliation of deliveries, service release, invoices and clearing";

// An executed direction must identify the actual assigned receivable.
// A proposal, customer name or quoted discount cannot supply this digest.
export const DirectedReceipts = z.array(z.strictObject({
  claim: z.string().regex(/^[a-f0-9]{64}$/), buyer: label, face: positive,
  // A deadline alone permits earlier payment. For a synchronized
  // release the opening and closing instants must both be recorded.
  discount: nonnegative, amount: positive, notBefore: Instant.optional(), by: Instant,
})).min(1).max(32);

const digest = z.string().regex(/^[a-f0-9]{64}$/);
// An indivisible instruction names its full membership in the signed
// duties. Independent terms may specify their own settlement windows.
const release = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("independent") }),
  z.strictObject({ kind: z.literal("atomic"), group: digest, at: Instant,
    agreements: z.array(digest).min(1).max(64) }),
]);

// Optional detail on an already binding obligation. The amount on the
// commitment is cash still to fund. Never authorize a transfer from this.
export const SupplyDuty = z.strictObject({
  agreement: z.string().regex(/^[a-f0-9]{64}$/), beneficiary: label, instrument: label,
  grade: label, units: z.int().positive().max(1_000_000_000), effectiveAt: Instant,
  inspectBy: Instant, serviceUntil: Instant, offset: nonnegative,
  offsetId: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  directed: DirectedReceipts.optional(), release: release.optional(),
}).refine(d => Date.parse(d.effectiveAt) < Date.parse(d.inspectBy) &&
  Date.parse(d.inspectBy) <= Date.parse(d.serviceUntil));

export const OperatingBasis = z.object({
  companyId: id, reportingEntityId: label, perimeter: label, accountingBasis: label,
  reportingEntityRef: EconomicReference.optional(), eligiblePopulationRef: EconomicReference.optional(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  fiscalYears: z.array(Period).min(2).max(30).optional(),
  baseline: z.object({ annualRevenue: positive, comparatorProtocolRef: EconomicReference,
    matchedMetric: z.enum(["incremental_net_profit", "incremental_operating_profit"]),
    withoutProgramme: Amount, period: Period }).strict().optional(),
  incrementalCosts: label.optional(),
  liquidityFloor: nonnegative.optional(), availableCash: nonnegative.optional(),
  commitments: z.array(z.object({ dueAt: Instant, amount: nonnegative, obligation: label, supply: SupplyDuty.optional() }).strict()).max(64).optional(),
  fundingCap: nonnegative.optional(), approvalLimit: nonnegative.optional(),
  reservedDecisions: z.array(label).max(64).optional(),
  ledger: LedgerRef.optional(),
}).strict();

// A scoped owner record in tenant_operating_profiles.business_facts. Neither a
// request parameter nor a grant. Estimates remain estimates after dispatch.
export const MissionActivity = z.enum(["acquisitions","pricing","capacity","procurement","contact","other"]);
export const CapacityFacts = z.object({
  source: label, currency: z.string().regex(/^[A-Z]{3}$/),
  slots: z.array(z.number().int().min(0).max(1_000_000)).min(2).max(7),
  requests: z.array(z.object({ buyer: id, day: z.number().int().min(1), slots: z.number().int().positive().max(1_000_000),
    contribution: positive }).strict()).min(1).max(12),
  backup: z.object({ day: z.number().int().min(1), slots: z.number().int().positive().max(1_000_000),
    useCost: nonnegative }).strict().nullable(),
  test: z.object({ buyer: id, alternateDay: z.number().int().min(1), discount: nonnegative,
    cost: nonnegative, probability: nonnegative }).strict().optional(),
}).strict().refine(x => x.requests.every(r => r.day <= x.slots.length) &&
  new Set(x.requests.map(r => r.buyer)).size === x.requests.length &&
  (!x.backup || x.backup.day <= x.slots.length) && (!x.test ||
    (x.requests.some(r => r.buyer === x.test!.buyer && r.day !== x.test!.alternateDay) &&
      x.test.alternateDay <= x.slots.length && /^(?:0+([.]\d+)?|0*1([.]0+)?)$/.test(x.test.probability))), "Capacity facts require a consistent buyer, calendar and probability");

// References only. Actual amounts, identities and signatures come from
// protected owner readbacks at inspection, including after a correction.
export const ProgrammeReferences = z.object({
  registration: LedgerRef, assessment: LedgerRef,
  sources: z.object({
    bank: EconomicReference, finance: EconomicReference, comparison: EconomicReference.optional(),
    field: z.object({ destination: EconomicReference, allocation: EconomicReference }).strict(),
    economics: z.object({ controller: EconomicReference, treasury: EconomicReference,
      control: EconomicReference, evaluator: EconomicReference }).strict(),
    cashBaseline: EconomicReference, cashAttribution: EconomicReference,
  }).strict(),
}).strict();
export const StatementReferences = z.object({ finance: EconomicReference, witness: EconomicReference }).strict();
export const DutyReferences = StatementReferences.extend({ treasury: EconomicReference.optional() });
export const MissionProfile = z.object({
  version: z.literal(1), root: Root.nullable(), basis: OperatingBasis,
  workInputId: id.optional(),
  capacity: CapacityFacts.optional(),
  // A narrow review of a prior result on one new archive. No supplied
  // program, promotion, effect or grant. Only signed records are eligible.
  deliveryReview: z.strictObject({
    revision: z.int().positive(), methodDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    sourceId: id, sourceVersion: id, recipientId: id, recipientVersion: id, expiresAt: Instant,
  }).optional(),
  programme: ProgrammeReferences.optional(),
  operatingStatement: StatementReferences.optional(),
  distributionStatement: StatementReferences.optional(),
  obligationStatement: DutyReferences.optional(),
  // One physical unit can cover one concurrent post. Qualifications are
  // exact, scoped labels. Quotes already include the cost of use.
  roster: z.array(z.strictObject({
    asset: label.regex(/\S/), qualifiedFor: z.array(label.regex(/\S/)).min(1).max(16), available: z.boolean(),
  })).max(32).optional(),
  opportunities: z.array(z.object({
    activity: MissionActivity.optional(),
    key: label, lever: label, exposure: label, contribution: Amount, cost: nonnegative,
    cashRequired: nonnegative, evidence: label,
    // Source terms only. A resource is indivisible across the quoted window.
    // A required quote must be funded alongside this one. No execution grant.
    qualifications: z.array(label.regex(/\S/)).max(8).optional(),
    resourceKeys: z.array(label.regex(/\S/)).max(16).optional(),
    requires: z.array(label.regex(/\S/)).max(16).optional(),
    expiresAt: Instant.optional(), leadTimeMs: z.number().int().nonnegative().max(315_576_000_000).optional(),
  }).strict().refine(o => !o.leadTimeMs || o.expiresAt, "Lead time needs a quoted expiry")).max(32).optional(),
}).strict().refine(profile => {
  const rows = profile.opportunities ?? [];
  // Leave room for bindings and findings in the existing revision limit.
  return rows.length <= 16 || (new TextEncoder().encode(JSON.stringify(rows)).length <= 32768 &&
    rows.reduce((n, p) => n + (p.requires?.length ?? 0) + (p.resourceKeys?.length ?? 0), 0) <= 256);
}, "Extended comparison exceeds the revision evidence budget");

// The caller supplies facts and native identifiers. Financial outcomes and
// action grants are deliberately absent. Sequence fences edits between ticks.
export const RecordMissionEvidence = z.object({
  command: z.literal("record_evidence"),
  expectedRevision: z.number().int().positive(),
  expectedSequence: z.number().int().nonnegative().max(2147483646),
  profile: MissionProfile.safeExtend({ workInputId: id, root: Root }),
}).strict();
export type EvidenceSubmission = z.infer<typeof RecordMissionEvidence>;

export const MandateV1 = z.object({
  version: z.literal(1), tenantId: id, workId: id, loopId: id, workInputId: id, instructionId: id,
  acceptedBy: id, wording: z.string().min(1).max(10_000), acceptedAt: Instant,
  root: Root.nullable(), intent: MandateIntent,
  reportingCurrency: z.string().regex(/^[A-Z]{3}$/).nullable(),
  period: Period.nullable(), basis: OperatingBasis.nullable(),
  grant: z.object({
    maxSteps: z.number().int().positive(), maxQueries: z.number().int().nonnegative(),
    maxActions: z.number().int().nonnegative(), maxEstimatedCostMicros: z.number().int().nonnegative(),
    controllerDeadline: Instant,
  }).strict(),
}).strict();

export const EconomicConditionV1 = z.object({
  version: z.literal(1), kind: z.literal("independently_attributable"),
  workInputId: id, ledgerVersion: z.literal("s7-field-test-net-profit-v1"),
  intent: MandateIntent,
}).strict();
export type AcceptedMandate = z.infer<typeof MandateV1>;

// A service checkpoint can precede payment. Keep the cash due date even
// when delivery has already been reconciled.
export function deliveryCheckpoints(mandate: AcceptedMandate, unknowns: readonly string[]) {
  return unknowns.includes(deliveryProof) ? (mandate.basis?.commitments ?? []).flatMap(c =>
    c.supply ? [c.supply.inspectBy, c.supply.serviceUntil] : []) : [];
}
export type EconomicCondition = z.infer<typeof EconomicConditionV1>;
export type ReportingBasis = z.infer<typeof OperatingBasis>;
export type MissionRecords = z.infer<typeof MissionProfile>;
export type Intent = z.infer<typeof MandateIntent>;
