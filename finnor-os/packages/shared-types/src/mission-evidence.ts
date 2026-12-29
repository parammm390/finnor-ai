import { z } from "zod";
import { Amount, Instant } from "./mandate-v1";

const id = z.string().uuid();
const count = z.number().int().nonnegative().safe();
const code = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const text = z.string().min(1).max(512);

// No person, customer, document text or permission is carried into the answer.
export const EvidenceOrigin = z.object({
  sourceId: id, versionId: id, contentHash: digest, asOf: Instant,
  knownAt: Instant, expiresAt: Instant.nullable(), derivedFrom: z.array(id).max(16),
}).strict();
export type Origin = z.infer<typeof EvidenceOrigin>;

const Route = z.object({
  route: code, tickets: count, medianServiceMs: count, operators: count,
  arrivals: count.nullable(), missingTickets: count.nullable(), refused: count.nullable(),
  unresolved: count.nullable(), medianWaitMs: count.nullable(), lostToRival: count.nullable(),
  absentValue: Amount.nullable(), observedContribution: Amount.nullable(),
}).strict();
const Forecast = z.object({
  basis: digest, revision: count, faster: code, alternative: code,
  throughput: text, selection: text, check: text,
}).strict();
// Positions address the immutable intake version, never people or accounts.
const Split = z.object({
  queues: z.array(id).max(32), dispatches: z.array(id).max(32), returns: z.array(id).max(32),
  plan: z.object({ revision: count, basis: digest, until: Instant, rule: text.optional(),
    pairs: z.array(z.tuple([count.positive(), count.positive()])).min(8).max(64),
  }).strict().optional(),
  lockedAt: Instant.optional(),
  result: z.object({
    lower: Amount, upper: Amount, missing: count, crossovers: count,
    better: count, worse: count, ties: count, uncertain: count,
    refused: z.tuple([count,count]), lostToRival: z.tuple([count,count]),
    randomizationBound: z.string().regex(/^0\.\d{6}$|^1\.000000$/),
  }).strict().optional(),
}).strict();

// The frame is evidence about selection. A second book is a conditional
// cross-check. Neither is an independent profit assessment or permission.
const Perimeter = z.object({
  frames: z.array(id).max(32), witnesses: z.array(id).max(32),
  roster: digest.optional(), basis: digest.optional(), inspected: digest.optional(),
  available: z.literal(true).optional(), matched: count, outside: z.tuple([count,count]), holdout: count,
  lower: Amount.nullable(), upper: Amount.nullable(), revision: count,
  columns: z.tuple([count,count,count]).optional(),
  projection: z.tuple([count,count,count]).optional(),
  service:z.literal(true).optional(),
  splits:z.array(z.object({batch:count,positions:z.array(count).min(1).max(64)}).strict()).min(1).max(32).optional(),
  subtotals:z.array(z.object({ first:count,second:count,members:count }).strict()).min(1).max(32).optional(),
  batches: z.object({ columns:z.array(z.tuple([count,count,count])).min(1).max(3),intersections:count }).strict().optional(),
  anchors: z.array(id).max(32).optional(),
  sensitivity: z.object({
    lower: Amount, upper: Amount, anchored: count,
    followUp: z.object({row: count, tightensBy: Amount}).strict().optional(),
  }).strict().optional(),
  question: text, status: z.enum(["unavailable","ambiguous","robust","seek","confirmed","reversed","inconclusive"]),
  // Business records use the reporting currency. Worker charges use the
  // existing compute reservation and must never enter the cash ledger.
  read: z.object({ step: id, reservedMicros: count }).strict().optional(),
}).strict();

export const JourneyComparison = z.object({
  perimeter: Perimeter.optional(),
  companyId: id, process: code, currency: z.string().regex(/^[A-Z]{3}$/),
  forecast: Forecast, tickets: z.array(id).min(1).max(32), registers: z.array(id).max(32), outcomes: z.array(id).max(32),
  staffing: z.object({ operators: count, days: count, better: count, worse: count, tied: count }).strict().optional(),
  split: Split.optional(),
  // Only the current authorized roster is committed. No customer keys or amounts.
  admissions: z.array(z.object({ sourceId: id, size: count.positive().max(4096), digest }).strict()).max(32).optional(),
  controls: z.array(id).max(32).optional(),
  disputed: z.array(id).max(32).optional(),
  routes: z.tuple([Route, Route]),
  choice: z.enum(["measure", "test_faster", "protect_access", "recheck"]),
  reason: text, firstEvent: Instant, lastEvent: Instant, blocks: count,
  probe: z.object({ versionId: id, row: count.positive(), route: code, ceiling: Amount, above: Amount.nullable() }).strict().optional(),
  quoteSensitivity: Amount.optional(), lower: Amount.nullable(), upper: Amount.nullable(), latestBlock: Amount.nullable(),
  identification: z.literal("observational"), scope: z.literal("current_owner_work_only"),
}).strict();
export type Journey = z.infer<typeof JourneyComparison>;

// Optional on legacy revisions. Only versions which influence the inspection
// belong here. A new clock reading by itself must not invalidate a decision.
export const MissionEvidence = z.object({
  origins: z.array(EvidenceOrigin).max(64), journeys: z.array(JourneyComparison).max(8),
  limited: z.boolean(), recheckAt: Instant.nullable(),
}).strict();
export type EvidenceCut = z.infer<typeof MissionEvidence>;
