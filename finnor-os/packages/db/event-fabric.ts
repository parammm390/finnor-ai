import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, gte, isNull, lte, ne, or, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { lockTenantMaterialCutTx, type Db } from "./index";
import {
  integrationEvents,
  jobs,
  workEventWaits,
  workEvents,
  workObjectiveLoops,
  workPlanRevisions,
  workWakeClaims,
  works,
} from "./schema";

export interface CanonicalEventRef {
  type: string;
  id: string;
}

export interface IntegrationEventInput {
  tenantId: string;
  source: string;
  provider?: string | null;
  sourceEventId: string;
  eventType: string;
  occurredAt?: Date;
  party?: CanonicalEventRef | null;
  resource?: CanonicalEventRef | null;
  workId?: string | null;
  taskId?: string | null;
  delegationId?: string | null;
  acknowledgementRequestId?: string | null;
  computerRunId?: string | null;
  domainActionId?: string | null;
  providerConversationId?: string | null;
  providerMessageId?: string | null;
  applicationRef?: string | null;
  correlationId?: string | null;
  payload?: Record<string, unknown>;
  evidenceRefs?: unknown[];
  trustClass?: "untrusted_external" | "trusted_runtime";
}

export interface WorkEventWaitCriteria {
  eventType: string;
  subject?: CanonicalEventRef | null;
  resource?: CanonicalEventRef | null;
  delegationId?: string | null;
  taskId?: string | null;
  acknowledgementRequestId?: string | null;
  computerRunId?: string | null;
  domainActionId?: string | null;
  provider?: string | null;
  providerConversationId?: string | null;
  providerMessageId?: string | null;
  applicationRef?: string | null;
  correlationId?: string | null;
}

export interface CreateWorkEventWaitInput {
  tenantId: string;
  workId: string;
  objectiveLoopId: string;
  objectiveStepId: string;
  planRevisionId?: string | null;
  planNodeId?: string | null;
  objectiveRevision?: number | null;
  waitFor: WorkEventWaitCriteria;
  conditionSummary: string;
  earliestAt?: Date;
  deadlineAt?: Date | null;
}

export interface IntegrationEventIngestResult {
  eventId: string;
  duplicate: boolean;
  matchedWaitIds: string[];
  wakeClaimIds: string[];
}

type EventRow = typeof integrationEvents.$inferSelect;
type WaitRow = typeof workEventWaits.$inferSelect;

// A short durable settlement window lets an event transaction already in flight at
// the deadline commit before timeout arbitration. It is encoded in jobs.run_at and
// rechecked in Postgres-facing code; no in-memory timer owns the business deadline.
export const WORK_EVENT_WAIT_SETTLEMENT_MS = 2_000;
export const DOCUMENT_SOURCE_REVISION_EVENT = "document.source_revision";
export const DOCUMENT_SOURCE_REVISION_SOURCE = "artifact_custody";
const VOICE_COMPLETED_EVENT = "voice.call_completed";

class RequiresMaterialCut extends Error {}

// An exact voice match shares a nonempty conversation or correlation key.
// Uncovered shapes still take the exclusive material cut.
function voiceSlots(tenantId: string, eventType: string, conversationId?: string | null, correlation?: string | null): number[] {
  if (eventType !== VOICE_COMPLETED_EVENT) return [];
  const slots = new Set<number>();
  for (const [kind, value] of [["conversation", conversationId], ["correlation", correlation]]) {
    if (value) {
      const digest = createHash("sha256").update(JSON.stringify([tenantId.toLowerCase(), kind, value])).digest();
      slots.add(digest[0]! % 128);
    }
  }
  return [...slots].sort((a, b) => a - b);
}

function waitVoiceSlots(wait: Pick<WaitRow, "tenantId" | "expectedEventType" | "providerConversationId" | "correlationId">): number[] {
  return voiceSlots(wait.tenantId, wait.expectedEventType, wait.providerConversationId, wait.correlationId);
}

function slotCovered(taken: number[], required: number[]): boolean {
  return required.length > 0 && required.every(slot => taken.includes(slot));
}

async function withVoiceFenceTx<T>(
  db: Db,
  tenantId: string,
  slots: number[],
  direction: "publish" | "wait",
  run: (narrow: boolean) => Promise<T>,
): Promise<T> {
  if (!slots.length) return run(false);
  await db.execute(sql`SAVEPOINT scoped_voice_event`);
  try {
    // Mixed deployments still serialize against callers using the exclusive
    // material cut. Different fabric transactions can share this side of it.
    await db.execute(sql`SELECT pg_advisory_xact_lock_shared(hashtextextended('v3-material-cut:' || ${tenantId}::uuid::text, 0))`);
    const tables = slots.map(slot => sql`finnor_os.${sql.identifier(`voice_event_rendezvous_${slot}`)}`);
    const mode = direction === "publish" ? sql`ROW EXCLUSIVE` : sql`SHARE`;
    await db.execute(sql`LOCK TABLE ${sql.join(tables, sql`, `)} IN ${mode} MODE`);
    await db.execute(sql`SET CONSTRAINTS integration_events_operational_delta, work_event_waits_operational_delta,
      work_wake_claims_operational_delta, work_objective_loops_operational_delta, works_operational_delta,
      jobs_compute_tenant_state DEFERRED`);
    const result = await run(true);
    await db.execute(sql`RELEASE SAVEPOINT scoped_voice_event`);
    return result;
  } catch (cause) {
    if (!(cause instanceof RequiresMaterialCut)) throw cause;
    await db.execute(sql`ROLLBACK TO SAVEPOINT scoped_voice_event`);
    await db.execute(sql`RELEASE SAVEPOINT scoped_voice_event`);
    return run(false);
  }
}

export async function lockTenantWorkEventFabricTx(db: Db, tenantId: string): Promise<void> {
  await lockTenantMaterialCutTx(db, tenantId);
  await lockTenantEventTx(db, tenantId);
}

async function lockTenantEventTx(db: Db, tenantId: string): Promise<void> {
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${tenantId}, 904))`);
}

function boundedObject(value: Record<string, unknown> | undefined, maxBytes: number): Record<string, unknown> {
  const input = value ?? {};
  let encoded: string;
  try { encoded = JSON.stringify(input); } catch { return { bounded: true, unserializable: true }; }
  const bytes = Buffer.byteLength(encoded, "utf8");
  if (bytes <= maxBytes) return input;
  return { bounded: true, bytes, sha256: createHash("sha256").update(encoded).digest("hex") };
}

function boundedEvidence(value: unknown[] | undefined, maxBytes: number): unknown[] {
  const input = value ?? [];
  let encoded: string;
  try { encoded = JSON.stringify(input); } catch { return [{ bounded: true, unserializable: true }]; }
  const bytes = Buffer.byteLength(encoded, "utf8");
  return bytes <= maxBytes ? input : [{ bounded: true, bytes, sha256: createHash("sha256").update(encoded).digest("hex") }];
}

function exact(optional: string | null, actual: string | null): boolean {
  return optional == null || optional === actual;
}

function hasStrongWaitCorrelation(wait: WorkEventWaitCriteria): boolean {
  return Boolean(
    wait.resource?.id || wait.delegationId || wait.taskId || wait.acknowledgementRequestId
    || wait.computerRunId || wait.domainActionId || wait.providerConversationId
    || wait.providerMessageId || wait.applicationRef || wait.correlationId,
  );
}

/** Exact refs only. A party name/id by itself is intentionally not strong enough to
 * cross Work boundaries; the event must also carry this Work or a resource-level
 * correlation such as DelegationRef, TaskRef, run id, provider conversation, or id. */
export function integrationEventMatchesWait(event: EventRow, wait: WaitRow): boolean {
  if (event.tenantId !== wait.tenantId || event.eventType !== wait.expectedEventType) return false;
  if (event.eventType === DOCUMENT_SOURCE_REVISION_EVENT && (
    event.source !== DOCUMENT_SOURCE_REVISION_SOURCE || event.trustClass !== "trusted_runtime"
    || wait.resourceType !== "document" || !wait.resourceId || !wait.applicationRef
  )) return false;
  if (event.occurredAt > new Date() || event.occurredAt < wait.earliestAt) return false;
  if (wait.deadlineAt && event.occurredAt > wait.deadlineAt) return false;
  if (event.workId && event.workId !== wait.workId) return false;
  if (!exact(wait.subjectType, event.partyType) || !exact(wait.subjectId, event.partyId)) return false;
  if (!exact(wait.resourceType, event.resourceType) || !exact(wait.resourceId, event.resourceId)) return false;
  if (!exact(wait.delegationId, event.delegationId)) return false;
  if (!exact(wait.taskId, event.taskId)) return false;
  if (!exact(wait.acknowledgementRequestId, event.acknowledgementRequestId)) return false;
  if (!exact(wait.computerRunId, event.computerRunId)) return false;
  if (!exact(wait.domainActionId, event.domainActionId)) return false;
  if (!exact(wait.provider, event.provider)) return false;
  if (!exact(wait.providerConversationId, event.providerConversationId)) return false;
  if (!exact(wait.providerMessageId, event.providerMessageId)) return false;
  if (!exact(wait.applicationRef, event.applicationRef)) return false;
  if (!exact(wait.correlationId, event.correlationId)) return false;
  const sameWork = event.workId === wait.workId;
  const strongCorrelation = Boolean(
    wait.resourceId || wait.delegationId || wait.taskId || wait.acknowledgementRequestId
    || wait.computerRunId || wait.domainActionId || wait.providerConversationId
    || wait.providerMessageId || wait.applicationRef || wait.correlationId,
  );
  return sameWork || strongCorrelation;
}

function textEventAnchor(column: AnyPgColumn, value: string | null): SQL | undefined {
  // Canonical inputs are at most 500 UTF-16 code units. Keep valid longer
  // historical values on another anchor or on the canonical search.
  return value !== null && Buffer.byteLength(value, "utf8") <= 1500
    ? and(eq(column, value), sql`octet_length(${column}) <= 1500`)
    : undefined;
}

/** Each chosen equality is required even for an event without a Work ID.
 * Provider and party alone do not select an indexed path. */
function eventAnchor(wait: WaitRow): SQL | undefined {
  if (wait.expectedEventType === "deadline.reached") return undefined;
  const refs = [
    [integrationEvents.acknowledgementRequestId, wait.acknowledgementRequestId],
    [integrationEvents.computerRunId, wait.computerRunId],
    [integrationEvents.domainActionId, wait.domainActionId],
    [integrationEvents.taskId, wait.taskId],
    [integrationEvents.delegationId, wait.delegationId],
  ] as const;
  for (const [column, value] of refs) {
    if (value !== null) return eq(column, value);
  }
  const identifiers = [
    [integrationEvents.providerMessageId, wait.providerMessageId],
    [integrationEvents.correlationId, wait.correlationId],
    [integrationEvents.providerConversationId, wait.providerConversationId],
  ] as const;
  for (const [column, value] of identifiers) {
    const anchor = textEventAnchor(column, value);
    if (anchor) return anchor;
  }
  if (wait.resourceType !== null && wait.resourceId !== null) {
    return and(eq(integrationEvents.resourceType, wait.resourceType), eq(integrationEvents.resourceId, wait.resourceId));
  }
  return textEventAnchor(integrationEvents.applicationRef, wait.applicationRef);
}

async function firstMatchingEventTx(db: Db, wait: WaitRow, through: Date, anchor?: SQL): Promise<EventRow | undefined> {
  const canonical = and(
    eq(integrationEvents.tenantId, wait.tenantId),
    eq(integrationEvents.eventType, wait.expectedEventType),
    ne(integrationEvents.status, "ignored"),
    lte(integrationEvents.occurredAt, through),
  );
  const read = (condition?: SQL) => db.select().from(integrationEvents).where(condition)
    .orderBy(asc(integrationEvents.occurredAt), asc(integrationEvents.receivedAt));
  const match = (event: EventRow) => integrationEventMatchesWait(event, wait);
  if (!anchor) return (await read(canonical)).find(match);

  const anchored = and(canonical, anchor, gte(integrationEvents.occurredAt, wait.earliestAt),
    or(isNull(integrationEvents.workId), eq(integrationEvents.workId, wait.workId)),
    wait.provider === null ? undefined : eq(integrationEvents.provider, wait.provider),
    wait.subjectType === null ? undefined : eq(integrationEvents.partyType, wait.subjectType),
    wait.subjectId === null ? undefined : eq(integrationEvents.partyId, wait.subjectId),
  );
  const sameOrder = (a: EventRow, b: EventRow | undefined) => b !== undefined
    && a.occurredAt.getTime() === b.occurredAt.getTime() && a.receivedAt.getTime() === b.receivedAt.getTime();
  const [first, next] = await read(anchored).limit(2);
  if (!first) return undefined;
  // A changed index can change the physical order of equal sort keys. Let the
  // canonical read arbitrate ties, including timestamps rounded by the driver.
  if (match(first)) return sameOrder(first, next) ? (await read(canonical)).find(match) : first;
  if (!next) return undefined;
  const candidates = await read(anchored);
  const index = candidates.findIndex(match);
  const winner = candidates[index];
  if (!winner) return undefined;
  return sameOrder(winner, candidates[index - 1]) || sameOrder(winner, candidates[index + 1])
    ? (await read(canonical)).find(match)
    : winner;
}

async function appendWakeWorkEventTx(db: Db, wait: WaitRow, event: EventRow, cause: "event" | "deadline"): Promise<void> {
  const [work] = await db.select({ status: works.status }).from(works)
    .where(and(eq(works.tenantId, wait.tenantId), eq(works.id, wait.workId))).for("no key update").limit(1);
  if (!work) throw new Error("Event wait Work disappeared while claiming wake");
  const [latest] = await db.select({ maxSeq: sql<number>`coalesce(max(${workEvents.seq}),0)::int` }).from(workEvents).where(eq(workEvents.workId, wait.workId));
  await db.update(works).set({ status: "executing", updatedAt: new Date() }).where(and(eq(works.tenantId, wait.tenantId), eq(works.id, wait.workId)));
  await db.insert(workEvents).values({
    tenantId: wait.tenantId,
    workId: wait.workId,
    seq: (latest?.maxSeq ?? 0) + 1,
    eventType: cause === "event" ? "objective_event_wake_claimed" : "objective_deadline_wake_claimed",
    fromStatus: work.status,
    toStatus: "executing",
    payload: { objectiveLoopId: wait.objectiveLoopId, waitId: wait.id, integrationEventId: event.id, eventType: event.eventType, cause },
  });
}

async function claimWaitWakeTx(
  db: Db,
  wait: WaitRow,
  event: EventRow,
  cause: "event" | "deadline",
  narrow = false,
): Promise<{ waitId: string; wakeClaimId: string } | null> {
  const { rows: [loop] } = await db.execute<Pick<typeof workObjectiveLoops.$inferSelect, "state" | "revision" | "stepCount">
    & { workStatus: typeof works.$inferSelect.status }>(sql`
      SELECT l.state,l.revision,l.step_count AS "stepCount",w.status AS "workStatus"
      FROM ${workObjectiveLoops} l JOIN ${works} w ON w.tenant_id=l.tenant_id AND w.id=l.work_id
      WHERE l.tenant_id=${wait.tenantId} AND l.id=${wait.objectiveLoopId} FOR NO KEY UPDATE OF l
    `);
  if (!loop) throw new Error("Event wait Objective Loop disappeared");
  const [activePlan] = wait.planRevisionId ? await db.select({ id: workPlanRevisions.id }).from(workPlanRevisions).where(and(
    eq(workPlanRevisions.tenantId, wait.tenantId),
    eq(workPlanRevisions.id, wait.planRevisionId),
    eq(workPlanRevisions.workId, wait.workId),
    eq(workPlanRevisions.status, "active"),
  )).limit(1) : [];
  const staleGeneration = (wait.objectiveRevision !== null && wait.objectiveRevision !== loop.revision)
    || (wait.planRevisionId !== null && !activePlan);
  if (["blocked", "completed", "failed", "cancelled"].includes(loop.state) || staleGeneration) {
    await db.update(workEventWaits).set({ status: "cancelled", cancelledAt: new Date(), updatedAt: new Date() })
      .where(and(eq(workEventWaits.tenantId, wait.tenantId), eq(workEventWaits.id, wait.id), eq(workEventWaits.status, "waiting")));
    return null;
  }
  if (narrow && loop.workStatus === "cancelled") throw new RequiresMaterialCut("Wake would change Work cancellation");
  const terminalAt = new Date();
  const [claimedWait] = await db.update(workEventWaits).set(cause === "event"
    ? { status: "satisfied", matchedEventId: event.id, satisfiedAt: terminalAt, updatedAt: terminalAt }
    : { status: "timed_out", matchedEventId: event.id, timedOutAt: terminalAt, updatedAt: terminalAt })
    .where(and(eq(workEventWaits.tenantId, wait.tenantId), eq(workEventWaits.id, wait.id), eq(workEventWaits.status, "waiting")))
    .returning();
  if (!claimedWait) return null;
  const revision = loop.revision;
  const jobId = randomUUID();
  const [job] = await db.insert(jobs).values({
    id: jobId,
    tenantId: wait.tenantId,
    type: "run_objective_iteration",
    payload: {
      tenantId: wait.tenantId,
      workId: wait.workId,
      objectiveLoopId: wait.objectiveLoopId,
      expectedRevision: revision,
      expectedStepNumber: loop.stepCount + 1,
      wakeWaitId: wait.id,
      wakeEventId: event.id,
      wakeCause: cause,
      _correlationId: wait.workId,
    },
    idempotencyKey: `objective-wake:${wait.id}`,
    lane: "interactive",
    priority: 100,
  }).onConflictDoNothing({ target: jobs.idempotencyKey }).returning();
  if (!job) throw new Error("A wake job already exists without its semantic wake claim");
  if (narrow) {
    const publication = await db.execute<{ id: string | null }>(sql`SELECT finnor_os.publish_voice_event_wake(
      ${wait.tenantId}::uuid, ${wait.id}::uuid, ${event.id}::uuid, ${job.id}::uuid, ${revision}::integer, ${cause}::text) AS id`);
    const id = publication.rows[0]?.id;
    if (id === null) throw new RequiresMaterialCut("Wake changes a pinned or used Work revision");
    if (!id) throw new Error("Unable to persist semantic voice wake claim");
    return { waitId: wait.id, wakeClaimId: id };
  }
  const [updatedLoop] = await db.update(workObjectiveLoops).set({
    state: "continue",
    nextRunAt: new Date(),
    reason: cause === "event" ? `Matched ${event.eventType}; canonical state must be re-inspected.` : "The durable wait deadline was reached; canonical state must be re-inspected.",
    nextStep: "Reload current Work, authority, and bounded matched-event evidence; choose one next step.",
    leaseOwner: null,
    leaseUntil: null,
    updatedAt: new Date(),
  }).where(and(eq(workObjectiveLoops.tenantId, wait.tenantId), eq(workObjectiveLoops.id, wait.objectiveLoopId), eq(workObjectiveLoops.revision, loop.revision))).returning();
  if (!updatedLoop) throw new Error("Objective revision changed while claiming an event wake");
  const [wake] = await db.insert(workWakeClaims).values({
    tenantId: wait.tenantId,
    waitId: wait.id,
    integrationEventId: event.id,
    objectiveLoopId: wait.objectiveLoopId,
    workId: wait.workId,
    cause,
    objectiveRevision: revision,
    jobId: job.id,
  }).returning();
  if (!wake) throw new Error("Unable to persist semantic wake claim");
  await appendWakeWorkEventTx(db, wait, event, cause);
  return { waitId: wait.id, wakeClaimId: wake.id };
}

async function matchingWaitsForEventTx(db: Db, event: EventRow, narrow: boolean): Promise<WaitRow[]> {
  const candidates = await db.select().from(workEventWaits).where(and(
    eq(workEventWaits.tenantId, event.tenantId),
    eq(workEventWaits.status, "waiting"),
    eq(workEventWaits.expectedEventType, event.eventType),
    lte(workEventWaits.earliestAt, event.occurredAt),
    or(isNull(workEventWaits.deadlineAt), gte(workEventWaits.deadlineAt, event.occurredAt)),
    event.workId === null ? undefined : eq(workEventWaits.workId, event.workId),
  )).orderBy(...(narrow
    ? [asc(workEventWaits.workId), asc(workEventWaits.objectiveLoopId), asc(workEventWaits.id)]
    : [asc(workEventWaits.createdAt)]));
  return candidates.filter((wait) => integrationEventMatchesWait(event, wait));
}

/** Caller already verified provider authenticity and deterministically resolved the
 * tenant. This transaction persists the canonical evidence before any wake claim. */
export async function ingestIntegrationEventTx(db: Db, input: IntegrationEventInput): Promise<IntegrationEventIngestResult> {
  return persistIntegrationEventTx(db, input, false, []);
}

/** Only the signed, standalone voice receipt uses the narrower write scope.
 * Source owners that publish after other writes retain their transaction fence. */
export async function ingestVoiceCompletionTx(db: Db, input: IntegrationEventInput): Promise<IntegrationEventIngestResult> {
  const slots = input.source === "vapi_core" ? voiceSlots(input.tenantId, input.eventType,
    input.providerConversationId?.slice(0, 500), input.correlationId?.slice(0, 500)) : [];
  return withVoiceFenceTx(db, input.tenantId, slots, "publish", narrow => persistIntegrationEventTx(db, input, narrow, slots));
}

async function persistIntegrationEventTx(db: Db, input: IntegrationEventInput, narrow: boolean, slots: number[]): Promise<IntegrationEventIngestResult> {
  const payload = boundedObject(input.payload, 60_000);
  const evidenceRefs = boundedEvidence(input.evidenceRefs, 28_000);
  if (!narrow) await lockTenantWorkEventFabricTx(db, input.tenantId);
  const occurredAt = input.occurredAt ?? new Date();
  const [inserted] = await db.insert(integrationEvents).values({
    tenantId: input.tenantId,
    source: input.source.slice(0, 120),
    provider: input.provider?.slice(0, 120) ?? null,
    sourceEventId: input.sourceEventId.slice(0, 500),
    eventType: input.eventType.slice(0, 200),
    occurredAt,
    partyType: input.party?.type ?? null,
    partyId: input.party?.id ?? null,
    resourceType: input.resource?.type ?? null,
    resourceId: input.resource?.id ?? null,
    workId: input.workId ?? null,
    taskId: input.taskId ?? null,
    delegationId: input.delegationId ?? null,
    acknowledgementRequestId: input.acknowledgementRequestId ?? null,
    computerRunId: input.computerRunId ?? null,
    domainActionId: input.domainActionId ?? null,
    providerConversationId: input.providerConversationId?.slice(0, 500) ?? null,
    providerMessageId: input.providerMessageId?.slice(0, 500) ?? null,
    applicationRef: input.applicationRef?.slice(0, 500) ?? null,
    correlationId: input.correlationId?.slice(0, 500) ?? null,
    payload,
    evidenceRefs,
    trustClass: input.trustClass ?? "untrusted_external",
    contentTreatment: "untrusted_evidence",
    instructionEligible: false,
    status: "received",
  }).onConflictDoNothing({ target: [integrationEvents.tenantId, integrationEvents.source, integrationEvents.sourceEventId] }).returning();
  const [event] = inserted ? [inserted] : await db.select().from(integrationEvents).where(and(
    eq(integrationEvents.tenantId, input.tenantId),
    eq(integrationEvents.source, input.source.slice(0, 120)),
    eq(integrationEvents.sourceEventId, input.sourceEventId.slice(0, 500)),
  )).limit(1);
  if (!event) throw new Error("Canonical integration event replay claim disappeared");
  if (narrow && !slotCovered(slots, voiceSlots(event.tenantId, event.eventType, event.providerConversationId, event.correlationId))) {
    throw new RequiresMaterialCut("Stored event uses different correlation keys");
  }
  const matches = await matchingWaitsForEventTx(db, event, narrow);
  const matchedWaitIds: string[] = [];
  const wakeClaimIds: string[] = [];
  for (const wait of matches) {
    const wake = await claimWaitWakeTx(db, wait, event, "event", narrow);
    if (wake) { matchedWaitIds.push(wake.waitId); wakeClaimIds.push(wake.wakeClaimId); }
  }
  const matched = matchedWaitIds.length > 0 || event.status === "matched";
  await db.update(integrationEvents).set({
    status: matched ? "matched" : "unmatched",
    matchedAt: matched ? (event.matchedAt ?? new Date()) : null,
    processedAt: new Date(),
  }).where(and(eq(integrationEvents.tenantId, input.tenantId), eq(integrationEvents.id, event.id)));
  return { eventId: event.id, duplicate: !inserted, matchedWaitIds, wakeClaimIds };
}

export async function createWorkEventWaitTx(
  db: Db,
  input: CreateWorkEventWaitInput,
  options: { materialCutHeld?: boolean } = {},
): Promise<{ wait: WaitRow; wakeClaimId: string | null }> {
  if (!input.waitFor.eventType.trim()) throw new Error("Durable event wait requires an event type");
  if (input.waitFor.eventType !== "deadline.reached" && !hasStrongWaitCorrelation(input.waitFor)) {
    throw new Error("Durable event wait requires an exact Work/resource/delegation/task/run/provider correlation; a PartyRef alone is insufficient");
  }
  const slots = options.materialCutHeld ? [] : voiceSlots(input.tenantId, input.waitFor.eventType,
    input.waitFor.providerConversationId?.slice(0, 500), input.waitFor.correlationId?.slice(0, 500));
  return withVoiceFenceTx(db, input.tenantId, slots, "wait", narrow => persistWorkEventWaitTx(db, input, narrow, slots));
}

async function persistWorkEventWaitTx(db: Db, input: CreateWorkEventWaitInput, narrow: boolean, slots: number[]) {
  if (!narrow) await lockTenantMaterialCutTx(db, input.tenantId);
  const deadlineAt = input.deadlineAt ?? null;
  const earliestAt = input.earliestAt ?? new Date();
  if (deadlineAt && deadlineAt < earliestAt) throw new Error("Durable event wait deadline precedes its earliest event time");
  const [wait] = await db.insert(workEventWaits).values({
    tenantId: input.tenantId,
    workId: input.workId,
    objectiveLoopId: input.objectiveLoopId,
    objectiveStepId: input.objectiveStepId,
    planRevisionId: input.planRevisionId ?? null,
    planNodeId: input.planNodeId ?? null,
    objectiveRevision: input.objectiveRevision ?? null,
    expectedEventType: input.waitFor.eventType.slice(0, 200),
    subjectType: input.waitFor.subject?.type ?? null,
    subjectId: input.waitFor.subject?.id ?? null,
    resourceType: input.waitFor.resource?.type ?? null,
    resourceId: input.waitFor.resource?.id ?? null,
    delegationId: input.waitFor.delegationId ?? null,
    taskId: input.waitFor.taskId ?? null,
    acknowledgementRequestId: input.waitFor.acknowledgementRequestId ?? null,
    computerRunId: input.waitFor.computerRunId ?? null,
    domainActionId: input.waitFor.domainActionId ?? null,
    provider: input.waitFor.provider?.slice(0, 120) ?? null,
    providerConversationId: input.waitFor.providerConversationId?.slice(0, 500) ?? null,
    providerMessageId: input.waitFor.providerMessageId?.slice(0, 500) ?? null,
    applicationRef: input.waitFor.applicationRef?.slice(0, 500) ?? null,
    correlationId: input.waitFor.correlationId?.slice(0, 500) ?? null,
    conditionSummary: input.conditionSummary.slice(0, 2000),
    continuationPolicy: { mode: "reinspect_current_state", maxDecisions: 1 },
    earliestAt,
    deadlineAt,
  }).onConflictDoNothing({ target: workEventWaits.objectiveStepId }).returning();
  const [stored] = wait ? [wait] : await db.select().from(workEventWaits).where(and(eq(workEventWaits.tenantId, input.tenantId), eq(workEventWaits.objectiveStepId, input.objectiveStepId))).limit(1);
  if (!stored) throw new Error("Unable to persist durable event wait");
  if (narrow && !slotCovered(slots, waitVoiceSlots(stored))) throw new RequiresMaterialCut("Stored wait uses different correlation keys");
  if (stored.deadlineAt && stored.status === "waiting") {
    await db.insert(jobs).values({
      tenantId: input.tenantId,
      type: "process_work_event_wait_deadline",
      payload: { tenantId: input.tenantId, waitId: stored.id, _correlationId: input.workId },
      runAt: new Date(stored.deadlineAt.getTime() + WORK_EVENT_WAIT_SETTLEMENT_MS),
      idempotencyKey: `work-event-wait:${stored.id}:deadline`,
      lane: "interactive",
      priority: 100,
      maxAttempts: 5,
    }).onConflictDoNothing({ target: jobs.idempotencyKey });
  }
  if (stored.status !== "waiting") return { wait: stored, wakeClaimId: null };
  const anchor = eventAnchor(stored);
  // The scoped key locks or the exclusive material cut order this transaction
  // against publication. One side sees the other side's committed row.
  if (!anchor && !narrow) await lockTenantEventTx(db, input.tenantId);
  const existing = await firstMatchingEventTx(db, stored, deadlineAt ?? new Date("9999-12-31T23:59:59.999Z"), anchor);
  if (!existing) return { wait: stored, wakeClaimId: null };
  const wake = await claimWaitWakeTx(db, stored, existing, "event", narrow);
  if (wake) await db.update(integrationEvents).set({ status: "matched", matchedAt: new Date(), processedAt: new Date() }).where(eq(integrationEvents.id, existing.id));
  const [finalWait] = await db.select().from(workEventWaits).where(eq(workEventWaits.id, stored.id)).limit(1);
  return { wait: finalWait!, wakeClaimId: wake?.wakeClaimId ?? null };
}

/** Deadline processing rechecks canonical pre-deadline events under the publication
 * fence. An acknowledgement whose occurred_at is on or before the deadline wins;
 * otherwise a canonical deadline event produces one timeout wake claim. */
export async function processWorkEventWaitDeadlineTx(db: Db, tenantId: string, waitId: string, now = new Date()): Promise<{ outcome: "not_due" | "satisfied" | "timed_out" | "terminal"; wakeClaimId?: string }> {
  const where = and(eq(workEventWaits.tenantId, tenantId), eq(workEventWaits.id, waitId));
  const [beforeLock] = await db.select({ status: workEventWaits.status, deadlineAt: workEventWaits.deadlineAt,
    tenantId: workEventWaits.tenantId, expectedEventType: workEventWaits.expectedEventType,
    providerConversationId: workEventWaits.providerConversationId, correlationId: workEventWaits.correlationId })
    .from(workEventWaits).where(where).limit(1);
  // Terminal status and the accepted deadline are immutable. A due wait still
  // re-reads both owners behind the publication fence before synthesizing a timeout.
  if (beforeLock && beforeLock.status !== "waiting") return { outcome: "terminal" };
  if (beforeLock && (!beforeLock.deadlineAt || beforeLock.deadlineAt.getTime() + WORK_EVENT_WAIT_SETTLEMENT_MS > now.getTime())) return { outcome: "not_due" };
  const slots = beforeLock ? waitVoiceSlots(beforeLock) : [];
  return withVoiceFenceTx(db, tenantId, slots, "wait", narrow => settleWorkEventWaitDeadlineTx(db, tenantId, waitId, now, narrow));
}

async function settleWorkEventWaitDeadlineTx(
  db: Db, tenantId: string, waitId: string, now: Date, narrow: boolean,
): Promise<{ outcome: "not_due" | "satisfied" | "timed_out" | "terminal"; wakeClaimId?: string }> {
  if (!narrow) await lockTenantMaterialCutTx(db, tenantId);
  const where = and(eq(workEventWaits.tenantId, tenantId), eq(workEventWaits.id, waitId));
  const [wait] = await db.select().from(workEventWaits).where(where).limit(1);
  if (!wait || wait.status !== "waiting") return { outcome: "terminal" };
  if (!wait.deadlineAt || wait.deadlineAt.getTime() + WORK_EVENT_WAIT_SETTLEMENT_MS > now.getTime()) return { outcome: "not_due" };
  const anchor = eventAnchor(wait);
  if (!anchor && !narrow) await lockTenantEventTx(db, tenantId);
  const winner = await firstMatchingEventTx(db, wait, wait.deadlineAt, anchor);
  if (winner) {
    const wake = await claimWaitWakeTx(db, wait, winner, "event", narrow);
    if (wake) await db.update(integrationEvents).set({ status: "matched", matchedAt: new Date(), processedAt: new Date() }).where(eq(integrationEvents.id, winner.id));
    return wake ? { outcome: "satisfied", wakeClaimId: wake.wakeClaimId } : { outcome: "terminal" };
  }
  const sourceEventId = `wait:${wait.id}:deadline`;
  const [created] = await db.insert(integrationEvents).values({
    tenantId,
    source: "deadline",
    provider: null,
    sourceEventId,
    eventType: "deadline.reached",
    occurredAt: wait.deadlineAt,
    workId: wait.workId,
    resourceType: "work_event_wait",
    resourceId: wait.id,
    payload: { waitId: wait.id, expectedEventType: wait.expectedEventType, deadlineAt: wait.deadlineAt.toISOString() },
    evidenceRefs: [],
    trustClass: "trusted_runtime",
    contentTreatment: "untrusted_evidence",
    instructionEligible: false,
    status: "received",
  }).onConflictDoNothing({ target: [integrationEvents.tenantId, integrationEvents.source, integrationEvents.sourceEventId] }).returning();
  const [deadlineEvent] = created ? [created] : await db.select().from(integrationEvents).where(and(eq(integrationEvents.tenantId, tenantId), eq(integrationEvents.source, "deadline"), eq(integrationEvents.sourceEventId, sourceEventId))).limit(1);
  if (!deadlineEvent) throw new Error("Deadline event replay claim disappeared");
  const wake = await claimWaitWakeTx(db, wait, deadlineEvent, "deadline", narrow);
  if (wake) await db.update(integrationEvents).set({ status: "matched", matchedAt: new Date(), processedAt: new Date() }).where(eq(integrationEvents.id, deadlineEvent.id));
  return wake ? { outcome: "timed_out", wakeClaimId: wake.wakeClaimId } : { outcome: "terminal" };
}
