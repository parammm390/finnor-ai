import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, gte, isNull, lte, ne, or, sql, type SQL } from "drizzle-orm";
import { lockTenantMaterialCutTx, type Db } from "./index";
import {
  integrationEvents,
  jobs,
  workEventWaits,
  workEvents,
  workInputs,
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

// The matcher and the claim consume only the committed correlation fields.
// Retain the full evidence in its canonical row. In particular do not decode
// arbitrary payloads on a duplicate delivery or an unrelated wait search.
const eventFields = {
  id: integrationEvents.id, tenantId: integrationEvents.tenantId, eventType: integrationEvents.eventType,
  occurredAt: integrationEvents.occurredAt, receivedAt: integrationEvents.receivedAt,
  source: integrationEvents.source, trustClass: integrationEvents.trustClass, status: integrationEvents.status,
  matchedAt: integrationEvents.matchedAt, workId: integrationEvents.workId,
  partyType: integrationEvents.partyType, partyId: integrationEvents.partyId,
  resourceType: integrationEvents.resourceType, resourceId: integrationEvents.resourceId,
  delegationId: integrationEvents.delegationId, taskId: integrationEvents.taskId,
  acknowledgementRequestId: integrationEvents.acknowledgementRequestId, computerRunId: integrationEvents.computerRunId,
  domainActionId: integrationEvents.domainActionId, provider: integrationEvents.provider,
  providerConversationId: integrationEvents.providerConversationId, providerMessageId: integrationEvents.providerMessageId,
  applicationRef: integrationEvents.applicationRef, correlationId: integrationEvents.correlationId,
};
type EventRow = Pick<typeof integrationEvents.$inferSelect, keyof typeof eventFields>;
type WaitRow = typeof workEventWaits.$inferSelect;

// A short durable settlement window lets an event transaction already in flight at
// the deadline commit before timeout arbitration. It is encoded in jobs.run_at and
// rechecked in Postgres-facing code; no in-memory timer owns the business deadline.
export const WORK_EVENT_WAIT_SETTLEMENT_MS = 2_000;
export const DOCUMENT_SOURCE_REVISION_EVENT = "document.source_revision";
export const DOCUMENT_SOURCE_REVISION_SOURCE = "artifact_custody";
export const PE_PREREQUISITE_SOURCE = "pe_execution_graph";
const ACTION_STATE_EVENT = "action.state_changed";

// Keep predicate literals in the statement so PostgreSQL can use the partial
// indexes regardless of whether this caller uses a generic prepared plan.
const documentEventOwner = sql`${integrationEvents.eventType}='document.source_revision'
  AND ${integrationEvents.resourceType}='document' AND ${integrationEvents.source}='artifact_custody'
  AND ${integrationEvents.trustClass}='trusted_runtime'`;
const documentWaitOwner = sql`${workEventWaits.expectedEventType}='document.source_revision'
  AND ${workEventWaits.resourceType}='document' AND ${workEventWaits.status}='waiting'`;
const actionEventScope = sql`${integrationEvents.eventType}='action.state_changed'
  AND ${integrationEvents.status}<>'ignored' AND ${integrationEvents.domainActionId} IS NOT NULL`;
const actionWaitScope = sql`${workEventWaits.expectedEventType}='action.state_changed' AND ${workEventWaits.status}='waiting'`;

const pePrerequisiteStates: Readonly<Record<string, readonly string[]>> = {
  pe_request: ["fulfilled", "cancelled"],
  pe_workstream: ["complete", "cancelled"],
  pe_deliverable: ["accepted", "superseded", "cancelled"],
  pe_finding: ["resolved", "accepted", "superseded"],
  pe_deal_risk: ["resolved", "accepted"],
  pe_milestone: ["achieved", "cancelled"],
  pe_closing_condition: ["satisfied", "waived"],
  pe_closing_item: ["verified", "cancelled"],
  pe_dependency: ["removed"],
  pe_deal: ["closing_ready"],
};
const pePrerequisiteResources = new Map<string, string>(Object.entries(pePrerequisiteStates).flatMap(([type, states]) =>
  states.map(state => [`${type}_${state}`, type] as const),
));

export function pePrerequisiteResource(eventType: string): string | undefined {
  return pePrerequisiteResources.get(eventType);
}

export async function lockTenantWorkEventFabricTx(db: Db, tenantId: string): Promise<void> {
  await lockTenantMaterialCutTx(db, tenantId);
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
export function integrationEventMatchesWait(event: typeof integrationEvents.$inferSelect, wait: WaitRow): boolean {
  return matchesWait(event, wait);
}

// The public contract still takes complete records. Only internal reads
// project away payload and evidence fields before invoking the same matcher.
function matchesWait(event: EventRow, wait: WaitRow): boolean {
  if (event.tenantId !== wait.tenantId || event.eventType !== wait.expectedEventType) return false;
  const peResource = pePrerequisiteResource(event.eventType);
  if (peResource && (event.source !== PE_PREREQUISITE_SOURCE || event.trustClass !== "trusted_runtime"
    || wait.resourceType !== peResource || event.resourceType !== peResource || !wait.resourceId)) return false;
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

async function appendWakeWorkEventTx(db: Db, wait: WaitRow, event: EventRow, cause: "event" | "deadline",
  fromStatus: typeof works.$inferSelect.status): Promise<void> {
  await db.update(works).set({ status: "executing", updatedAt: new Date() }).where(and(eq(works.tenantId, wait.tenantId), eq(works.id, wait.workId)));
  await db.insert(workEvents).values({
    tenantId: wait.tenantId,
    workId: wait.workId,
    // Only read history in a later statement, after acquiring the Work
    // lock. A concurrent append may have committed while we were waiting.
    seq: sql`(SELECT coalesce(max(${workEvents.seq}),0) + 1 FROM ${workEvents}
      WHERE ${workEvents.workId}=${wait.workId})`,
    eventType: cause === "event" ? "objective_event_wake_claimed" : "objective_deadline_wake_claimed",
    fromStatus,
    toStatus: "executing",
    payload: { objectiveLoopId: wait.objectiveLoopId, waitId: wait.id, integrationEventId: event.id, eventType: event.eventType, cause },
  });
}

async function claimWaitWakeTx(
  db: Db,
  wait: WaitRow,
  event: EventRow,
  cause: "event" | "deadline",
): Promise<{ waitId: string; wakeClaimId: string } | null> {
  const [loop] = await db.select({
    id: workObjectiveLoops.id, workId: workObjectiveLoops.workId, revision: workObjectiveLoops.revision,
    state: workObjectiveLoops.state, deadlineAt: workObjectiveLoops.deadlineAt, stepCount: workObjectiveLoops.stepCount,
  }).from(workObjectiveLoops).where(and(
    eq(workObjectiveLoops.tenantId, wait.tenantId), eq(workObjectiveLoops.id, wait.objectiveLoopId),
  )).for("no key update");
  if (!loop || loop.workId !== wait.workId) throw new Error("Event wait Objective Loop disappeared or belongs to a different Work");
  const [activePlan] = wait.planRevisionId ? await db.select({ id: workPlanRevisions.id }).from(workPlanRevisions).where(and(
    eq(workPlanRevisions.tenantId, wait.tenantId),
    eq(workPlanRevisions.id, wait.planRevisionId),
    eq(workPlanRevisions.workId, wait.workId),
    eq(workPlanRevisions.status, "active"),
  )).limit(1) : [];
  const staleGeneration = (wait.objectiveRevision !== null && wait.objectiveRevision !== loop.revision)
    || (wait.planRevisionId !== null && !activePlan);
  const [work] = await db.select({ status: works.status }).from(works)
    .where(and(eq(works.tenantId, wait.tenantId), eq(works.id, wait.workId))).for("no key update");
  if (!work) throw new Error("Event wait Work disappeared while claiming wake");
  if (["blocked", "completed", "failed", "cancelled"].includes(loop.state) || staleGeneration
      || ["completed", "failed", "cancelled"].includes(work.status)) {
    await db.update(workEventWaits).set({ status: "cancelled", cancelledAt: new Date(), updatedAt: new Date() })
      .where(and(eq(workEventWaits.tenantId, wait.tenantId), eq(workEventWaits.id, wait.id), eq(workEventWaits.status, "waiting")));
    return null;
  }
  const terminalAt = new Date();
  // Late evidence stays in owner truth. Retire stale routing above even for
  // pre-upgrade terminal loops so it cannot monopolize the next repair batch.
  if (cause === "event" && pePrerequisiteResource(event.eventType)
    && (event.occurredAt > loop.deadlineAt || terminalAt >= loop.deadlineAt)) return null;
  const [claimedWait] = await db.update(workEventWaits).set(cause === "event"
    ? { status: "satisfied", matchedEventId: event.id, satisfiedAt: terminalAt, updatedAt: terminalAt }
    : { status: "timed_out", matchedEventId: event.id, timedOutAt: terminalAt, updatedAt: terminalAt })
    .where(and(eq(workEventWaits.tenantId, wait.tenantId), eq(workEventWaits.id, wait.id), eq(workEventWaits.status, "waiting")))
    .returning({ id: workEventWaits.id });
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
  }).onConflictDoNothing({ target: jobs.idempotencyKey }).returning({ id: jobs.id });
  if (!job) throw new Error("A wake job already exists without its semantic wake claim");
  const [updatedLoop] = await db.update(workObjectiveLoops).set({
    state: "continue",
    nextRunAt: new Date(),
    reason: cause === "event" ? `Matched ${event.eventType}; canonical state must be re-inspected.` : "The durable wait deadline was reached; canonical state must be re-inspected.",
    nextStep: "Reload current Work, authority, and bounded matched-event evidence; choose one next step.",
    leaseOwner: null,
    leaseUntil: null,
    updatedAt: new Date(),
  }).where(and(eq(workObjectiveLoops.tenantId, wait.tenantId), eq(workObjectiveLoops.id, wait.objectiveLoopId), eq(workObjectiveLoops.revision, loop.revision))).returning({ id: workObjectiveLoops.id });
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
  }).returning({ id: workWakeClaims.id });
  if (!wake) throw new Error("Unable to persist semantic wake claim");
  await appendWakeWorkEventTx(db, wait, event, cause, work.status);
  return { waitId: wait.id, wakeClaimId: wake.id };
}

async function matchingWaitsForEventTx(db: Db, event: EventRow): Promise<WaitRow[]> {
  const peResource = pePrerequisiteResource(event.eventType);
  if (peResource && (event.source !== PE_PREREQUISITE_SOURCE || event.trustClass !== "trusted_runtime" || !event.resourceId)) return [];
  const isDocument = event.eventType === DOCUMENT_SOURCE_REVISION_EVENT;
  if (isDocument && (event.source !== DOCUMENT_SOURCE_REVISION_SOURCE || event.trustClass !== "trusted_runtime"
    || event.resourceType !== "document" || !event.resourceId || !event.applicationRef)) return [];
  const read = (candidateScope?: SQL) => db.select().from(workEventWaits).where(and(
    eq(workEventWaits.tenantId, event.tenantId),
    eq(workEventWaits.status, "waiting"),
    eq(workEventWaits.expectedEventType, event.eventType),
    lte(workEventWaits.earliestAt, event.occurredAt),
    peResource ? eq(workEventWaits.resourceType, peResource) : undefined,
    peResource && event.resourceId ? eq(workEventWaits.resourceId, event.resourceId) : undefined,
    candidateScope,
  )).orderBy(asc(workEventWaits.createdAt));
  const documentScope = isDocument ? and(documentWaitOwner, eq(workEventWaits.resourceId, event.resourceId!),
    eq(workEventWaits.applicationRef, event.applicationRef!)) : undefined;
  // A missing wait action is a wildcard. A missing event action can match only
  // a wildcard, and those waits can still match on a shared resource or Work.
  const actionScope = event.eventType === ACTION_STATE_EVENT ? and(actionWaitScope, or(
    isNull(workEventWaits.domainActionId),
    event.domainActionId ? eq(workEventWaits.domainActionId, event.domainActionId) : undefined,
  )) : undefined;
  // Action-less waits can share a resource across Works. Eliminate only
  // contradictions of the exact matcher. Null on the wait is a wildcard and
  // an event without a Work can still satisfy multiple eligible owners.
  const candidateScope = documentScope ?? (actionScope && and(
    actionScope,
    event.workId ? eq(workEventWaits.workId, event.workId) : undefined,
    or(isNull(workEventWaits.resourceId), event.resourceId && event.resourceType
      ? and(eq(workEventWaits.resourceId, event.resourceId), eq(workEventWaits.resourceType, event.resourceType))
      : undefined),
  ));
  const matches = (await read(candidateScope)).filter(wait => matchesWait(event, wait));
  // The original ordering has no final tie-breaker. Let the canonical search
  // retain custody of ordering when the indexed search can encounter a tie.
  if (candidateScope && matches.some((wait, index) => index > 0 && +matches[index - 1]!.createdAt === +wait.createdAt)) {
    return (await read()).filter(wait => matchesWait(event, wait));
  }
  return matches;
}

async function firstMatchingEventTx(db: Db, wait: WaitRow, ...criteria: Array<SQL | undefined>): Promise<EventRow | undefined> {
  const read = (candidateScope?: SQL) => db.select(eventFields).from(integrationEvents).where(and(
    eq(integrationEvents.tenantId, wait.tenantId),
    eq(integrationEvents.eventType, wait.expectedEventType),
    ne(integrationEvents.status, "ignored"),
    ...criteria,
    candidateScope,
  )).orderBy(asc(integrationEvents.occurredAt), asc(integrationEvents.receivedAt));
  const documentScope = wait.expectedEventType === DOCUMENT_SOURCE_REVISION_EVENT && wait.resourceType === "document"
    && wait.resourceId && wait.applicationRef
    ? and(documentEventOwner, eq(integrationEvents.resourceId, wait.resourceId), eq(integrationEvents.applicationRef, wait.applicationRef))
    : undefined;
  const actionScope = wait.expectedEventType === ACTION_STATE_EVENT && wait.domainActionId
    ? and(actionEventScope, eq(integrationEvents.domainActionId, wait.domainActionId),
      gte(integrationEvents.occurredAt, wait.earliestAt))
    : undefined;
  const resourceScope = wait.expectedEventType === ACTION_STATE_EVENT && wait.resourceId && wait.resourceType
    ? and(eq(integrationEvents.resourceId, wait.resourceId), eq(integrationEvents.resourceType, wait.resourceType),
      or(isNull(integrationEvents.workId), eq(integrationEvents.workId, wait.workId)))
    : undefined;
  const candidateScope = documentScope ?? and(actionScope, resourceScope);
  const candidates = await read(candidateScope);
  const index = candidates.findIndex(event => matchesWait(event, wait));
  if (index < 0) return undefined;
  const first = candidates[index]!;
  if (candidateScope && candidates.slice(index + 1).some(event => +event.occurredAt === +first.occurredAt
    && +event.receivedAt === +first.receivedAt && matchesWait(event, wait))) {
    return (await read()).find(event => matchesWait(event, wait));
  }
  return first;
}

function firstEligibleEvidenceTx(db: Db, stored: WaitRow) {
  const peResource = pePrerequisiteResource(stored.expectedEventType);
  return firstMatchingEventTx(db, stored,
    gte(integrationEvents.occurredAt, stored.earliestAt),
    lte(integrationEvents.occurredAt, stored.deadlineAt ?? new Date("9999-12-31T23:59:59.999Z")),
    peResource ? eq(integrationEvents.resourceType, peResource) : undefined,
    peResource && stored.resourceId ? eq(integrationEvents.resourceId, stored.resourceId) : undefined,
    peResource ? eq(integrationEvents.source, PE_PREREQUISITE_SOURCE) : undefined,
    peResource ? sql`NOT EXISTS (SELECT 1 FROM ${workWakeClaims} c JOIN ${workEventWaits} prior
        ON prior.tenant_id=c.tenant_id AND prior.id=c.wait_id
      WHERE c.tenant_id=${stored.tenantId} AND c.work_id=${stored.workId} AND c.integration_event_id=${integrationEvents.id}
        AND prior.plan_node_id IS NOT DISTINCT FROM ${stored.planNodeId}::text)` : undefined,
  );
}

/** A repair job is only a hint. Reacquire the registration locks and repeat
 * the original canonical search. Neither a job id nor its payload can supply
 * an outcome, reset the deadline, grant authority or choose a winning event. */
export async function recoverStandingWaitTx(db: Db, tenantId: string, waitId: string): Promise<string | null> {
  await lockTenantWorkEventFabricTx(db, tenantId);
  const [wait] = await db.select().from(workEventWaits).where(and(
    eq(workEventWaits.tenantId, tenantId), eq(workEventWaits.id, waitId), eq(workEventWaits.status, "waiting"),
  )).limit(1);
  if (!wait) return null;
  const winner = await firstEligibleEvidenceTx(db, wait);
  if (!winner) return null;
  const wake = await claimWaitWakeTx(db, wait, winner, "event");
  if (!wake) return null;
  await db.update(integrationEvents).set({
    status: "matched", matchedAt: winner.matchedAt ?? new Date(), processedAt: new Date(),
  }).where(and(eq(integrationEvents.tenantId, tenantId), eq(integrationEvents.id, winner.id)));
  return wake.wakeClaimId;
}

/** Caller already verified provider authenticity and deterministically resolved the
 * tenant. This transaction persists the canonical evidence before any wake claim. */
export async function ingestIntegrationEventTx(db: Db, input: IntegrationEventInput): Promise<IntegrationEventIngestResult> {
  await lockTenantWorkEventFabricTx(db, input.tenantId);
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
    payload: boundedObject(input.payload, 60_000),
    evidenceRefs: boundedEvidence(input.evidenceRefs, 28_000),
    trustClass: input.trustClass ?? "untrusted_external",
    contentTreatment: "untrusted_evidence",
    instructionEligible: false,
    status: "received",
  }).onConflictDoNothing({ target: [integrationEvents.tenantId, integrationEvents.source, integrationEvents.sourceEventId] }).returning(eventFields);
  const [event] = inserted ? [inserted] : await db.select(eventFields).from(integrationEvents).where(and(
    eq(integrationEvents.tenantId, input.tenantId),
    eq(integrationEvents.source, input.source.slice(0, 120)),
    eq(integrationEvents.sourceEventId, input.sourceEventId.slice(0, 500)),
  )).limit(1);
  if (!event) throw new Error("Canonical integration event replay claim disappeared");
  // Owner commits and exact wait registration each check the other side under
  // the fabric lock. Replaying the same immutable owner version adds no wake.
  if (!inserted && (event.status === "ignored" || pePrerequisiteResource(event.eventType))) {
    return { eventId: event.id, duplicate: true, matchedWaitIds: [], wakeClaimIds: [] };
  }
  const matches = await matchingWaitsForEventTx(db, event);
  const matchedWaitIds: string[] = [];
  const wakeClaimIds: string[] = [];
  for (const wait of matches) {
    const wake = await claimWaitWakeTx(db, wait, event, "event");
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

export async function createWorkEventWaitTx(db: Db, input: CreateWorkEventWaitInput): Promise<{ wait: WaitRow; wakeClaimId: string | null }> {
  if (!input.waitFor.eventType.trim()) throw new Error("Durable event wait requires an event type");
  if (input.waitFor.eventType !== "deadline.reached" && !hasStrongWaitCorrelation(input.waitFor)) {
    throw new Error("Durable event wait requires an exact Work/resource/delegation/task/run/provider correlation; a PartyRef alone is insufficient");
  }
  const peResource = pePrerequisiteResource(input.waitFor.eventType);
  if (peResource && (input.waitFor.resource?.type !== peResource || !input.waitFor.resource.id)) {
    throw new Error("Canonical PE prerequisite waits require the exact owner resource");
  }
  await lockTenantWorkEventFabricTx(db, input.tenantId);
  const deadlineAt = input.deadlineAt ?? null;
  // The employee's input was accepted before its worker could register a wait.
  // A committed owner change inside that gap must still wake the first wait.
  const [plan] = peResource && !input.earliestAt && input.planRevisionId
    ? await db.select({ createdAt: workInputs.createdAt }).from(workPlanRevisions).innerJoin(workInputs, and(
      eq(workInputs.tenantId, workPlanRevisions.tenantId), eq(workInputs.workId, workPlanRevisions.workId),
      eq(workInputs.id, workPlanRevisions.workInputId),
    )).where(and(
      eq(workPlanRevisions.tenantId, input.tenantId), eq(workPlanRevisions.workId, input.workId),
      eq(workPlanRevisions.id, input.planRevisionId),
    )).limit(1) : [];
  const earliestAt = input.earliestAt ?? plan?.createdAt ?? new Date();
  const identity = {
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
  };
  // A restarted worker may be past the original deadline. Never insert an
  // invalid interval, but still let a retry recover its durable registration.
  const invalidInterval = deadlineAt && deadlineAt < earliestAt;
  const [wait] = invalidInterval ? [] : await db.insert(workEventWaits).values({
    ...identity,
    conditionSummary: input.conditionSummary.slice(0, 2000),
    continuationPolicy: { mode: "reinspect_current_state", maxDecisions: 1 },
    earliestAt,
    deadlineAt,
  }).onConflictDoNothing({ target: workEventWaits.objectiveStepId }).returning();
  const [stored] = wait ? [wait] : await db.select().from(workEventWaits).where(and(eq(workEventWaits.tenantId, input.tenantId), eq(workEventWaits.objectiveStepId, input.objectiveStepId))).limit(1);
  if (!stored && invalidInterval) throw new Error("Durable event wait deadline precedes its earliest event time");
  if (!stored) throw new Error("Unable to persist durable event wait");
  if (!wait && (Object.keys(identity) as (keyof typeof identity)[]).some(key => stored[key] !== identity[key])) {
    throw new Error("Durable event wait identity changed on retry");
  }
  if (stored.deadlineAt && stored.status === "waiting") {
    await db.insert(jobs).values({
      tenantId: input.tenantId,
      type: "process_work_event_wait_deadline",
      payload: { tenantId: input.tenantId, waitId: stored.id, _correlationId: stored.workId },
      runAt: new Date(stored.deadlineAt.getTime() + WORK_EVENT_WAIT_SETTLEMENT_MS),
      idempotencyKey: `work-event-wait:${stored.id}:deadline`,
      lane: "interactive",
      priority: 100,
      maxAttempts: 5,
    }).onConflictDoNothing({ target: jobs.idempotencyKey });
  }
  if (stored.status !== "waiting") return { wait: stored, wakeClaimId: null };
  const existing = await firstEligibleEvidenceTx(db, stored);
  if (!existing) return { wait: stored, wakeClaimId: null };
  const wake = await claimWaitWakeTx(db, stored, existing, "event");
  if (wake) await db.update(integrationEvents).set({ status: "matched", matchedAt: new Date(), processedAt: new Date() }).where(eq(integrationEvents.id, existing.id));
  const [finalWait] = await db.select().from(workEventWaits).where(eq(workEventWaits.id, stored.id)).limit(1);
  return { wait: finalWait!, wakeClaimId: wake?.wakeClaimId ?? null };
}

/** Deadline processing rechecks canonical pre-deadline events under the same tenant
 * advisory lock. An acknowledgement whose occurred_at is before the deadline wins;
 * otherwise a canonical deadline event produces one timeout wake claim. */
export async function processWorkEventWaitDeadlineTx(db: Db, tenantId: string, waitId: string, now = new Date()): Promise<{ outcome: "not_due" | "satisfied" | "timed_out" | "terminal"; wakeClaimId?: string }> {
  await lockTenantWorkEventFabricTx(db, tenantId);
  const [wait] = await db.select().from(workEventWaits).where(and(eq(workEventWaits.tenantId, tenantId), eq(workEventWaits.id, waitId))).limit(1);
  if (!wait || wait.status !== "waiting") return { outcome: "terminal" };
  if (!wait.deadlineAt || wait.deadlineAt.getTime() + WORK_EVENT_WAIT_SETTLEMENT_MS > now.getTime()) return { outcome: "not_due" };
  const winner = await firstEligibleEvidenceTx(db, wait);
  if (winner) {
    const wake = await claimWaitWakeTx(db, wait, winner, "event");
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
  }).onConflictDoNothing({ target: [integrationEvents.tenantId, integrationEvents.source, integrationEvents.sourceEventId] }).returning(eventFields);
  const [deadlineEvent] = created ? [created] : await db.select(eventFields).from(integrationEvents).where(and(eq(integrationEvents.tenantId, tenantId), eq(integrationEvents.source, "deadline"), eq(integrationEvents.sourceEventId, sourceEventId))).limit(1);
  if (!deadlineEvent) throw new Error("Deadline event replay claim disappeared");
  const wake = await claimWaitWakeTx(db, wait, deadlineEvent, "deadline");
  if (wake) await db.update(integrationEvents).set({ status: "matched", matchedAt: new Date(), processedAt: new Date() }).where(eq(integrationEvents.id, deadlineEvent.id));
  return wake ? { outcome: "timed_out", wakeClaimId: wake.wakeClaimId } : { outcome: "terminal" };
}
