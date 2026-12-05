import { performance } from "node:perf_hooks";
import type { PoolClient } from "pg";
import { readWorkforceAuthoritySourcesTx, type CanonicalAuthoritySourceProof } from "@finnor/authority";
import { MAX_HIGH_EGRESS_ROWS, PE_PREREQUISITE_SOURCE, withTenantClientTransaction } from "@finnor/db";
import { OperatingInteractionContextSchema } from "@finnor/policy-schema";
import { sha256 as planningHash } from "@finnor/planning";
import {
  authorizeBeliefCandidateCut,
  revokedBeliefSourceScopesTx,
} from "@finnor/private-equity/src/enterprise-beliefs";
import {
  dealObjectiveCheckKey,
  observeDealObjectiveChecksTx,
  type DealObjectiveCheckObservation,
  type DealObjectiveCheckRequest,
} from "@finnor/private-equity/src/objective-checks";
import { PeDomainError } from "@finnor/private-equity/src/types";
import type { ObjectiveSuccessCondition, TenantContext } from "@finnor/shared-types";
import { queryAuthorityRequest } from "./authority-runtime";
import { effectiveInteractionTargets } from "./interaction-context";
import { bindOutcomePack } from "./outcome-packs";
import { parseObjectiveSuccessCondition, type ObjectiveSuccessInspection } from "./objective-success";

const packByIntent = {
  open_requests: "deal_request_resolution",
  critical_dependencies: "critical_deal_dependency_resolution",
} as const;

export function registeredNativeObjectiveCheck(objective: string, condition: ObjectiveSuccessCondition) {
  const criterion = condition.criteria[1];
  if (criterion?.kind !== "canonical_query" ||
      (criterion.request.intent !== "open_requests" && criterion.request.intent !== "critical_dependencies")) return null;
  const { intent, dealId } = criterion.request;
  const pack = bindOutcomePack(packByIntent[intent], { objective, dealId });
  if (planningHash(parseObjectiveSuccessCondition(pack.successCondition)) !== planningHash(condition)) return null;
  return { pack, request: { intent, dealId } } as const;
}

export type NativeObjectiveCheck = NonNullable<ReturnType<typeof registeredNativeObjectiveCheck>>;

export type NativeCheckDelivery = {
  tenantId: string;
  workId: string;
  objectiveLoopId: string;
  expectedRevision: number;
  expectedStepNumber: number;
  workforceAssignmentId: string;
  workforceLeaseOwner: string;
  jobId: string;
  deliveryAttemptId: string;
  claimToken: string;
  claimFence: number;
  workerId: string;
  signal?: AbortSignal;
};

/** Check the physical delivery independently of the Objective and P7 leases.
 * The queue takes the job lock before touching its attempt ledger. */
export async function readNativeCheckDeliveryLeasesTx(client: PoolClient, tenantId: string,
  deliveries: readonly NativeCheckDelivery[], lock: boolean): Promise<Map<string, Date>> {
  if (!deliveries.length) return new Map();
  const { rows } = await client.query<{ id: string; lease_expires_at: Date }>(`SELECT j.id,j.lease_expires_at
    FROM jsonb_to_recordset($2::jsonb) AS d("jobId" uuid,"deliveryAttemptId" uuid,"claimToken" uuid,
      "claimFence" bigint,"workerId" text,"workId" text,"objectiveLoopId" text,"workforceAssignmentId" text,
      "expectedRevision" int,"expectedStepNumber" int)
    JOIN jobs j ON j.tenant_id=$1::uuid AND j.id=d."jobId" AND j.claim_token=d."claimToken"
      AND j.claim_fence=d."claimFence" AND j.lease_owner=d."workerId"
    JOIN job_delivery_attempts a ON a.tenant_id=j.tenant_id AND a.job_id=j.id AND a.claim_token=j.claim_token
      AND a.claim_fence=j.claim_fence AND a.worker_id=j.lease_owner AND a.id=d."deliveryAttemptId"
      AND a.protocol_version=j.protocol_version
    WHERE j.status='running' AND j.type='run_workforce_assignment' AND j.lease_expires_at>clock_timestamp()
      AND a.finished_at IS NULL AND a.outcome IN ('claimed','running')
      AND j.payload->>'tenantId'=($1::uuid)::text AND j.payload->>'workId'=d."workId"
      AND j.payload->>'objectiveLoopId'=d."objectiveLoopId" AND j.payload->>'workforceAssignmentId'=d."workforceAssignmentId"
      AND j.payload->'expectedRevision'=to_jsonb(d."expectedRevision") AND j.payload->'expectedStepNumber'=to_jsonb(d."expectedStepNumber")
    ORDER BY j.id ${lock ? "FOR SHARE OF j" : ""}`, [tenantId, JSON.stringify(deliveries.map(({ signal: _signal, ...fence }) => fence))]);
  return new Map(rows.map(row => [row.id, row.lease_expires_at]));
}

export type NativeCheckOwner = {
  tenantId: string;
  workId: string;
  principalId: string;
  loopId: string;
  revision: number;
  stepId: string;
  planId: string;
  inputId: string;
  assignmentId: string;
  leaseOwner: string;
  deadline: Date;
};

/** Exact Work inputs, as opposed to the tenant authority and PE owner cut
 * shared by the batch. This query also fences legacy rows with missing binds. */
export async function readNativeCheckWorksTx(client: PoolClient, tenantId: string, owners: readonly NativeCheckOwner[], lock = false) {
  if (!owners.length) return new Map<string, never>();
  const { rows } = await client.query<{
    assignment_id: string;
    status: string;
    pack_id: string;
    pack_version: number;
    pack_status: string;
    pack_fingerprint: string;
    context: unknown;
    principal_id: string | null;
    input_principal_id: string | null;
    lease_until: Date;
    step_lease_until: Date;
    deadline_at: Date;
    query_count: number;
    max_queries: number;
  }>(`WITH held AS MATERIALIZED (
      SELECT a.id AS assignment_id,a.tenant_id,a.work_id,a.objective_loop_id,a.objective_revision,a.plan_revision_id,
        a.agent_profile_id,a.agent_revision_id,a.lease_until,s.claim_until AS step_lease_until,o."principalId",o."inputId"
      FROM jsonb_to_recordset($2::jsonb) AS o("workId" uuid,"loopId" uuid,revision int,"principalId" uuid,
        "stepId" uuid,"planId" uuid,"inputId" uuid,"assignmentId" uuid,"leaseOwner" text)
      JOIN workforce_assignments a ON a.tenant_id=$1 AND a.id=o."assignmentId" AND a.work_id=o."workId"
        AND a.objective_loop_id=o."loopId" AND a.objective_revision=o.revision AND a.plan_revision_id=o."planId"
        AND a.objective_step_id=o."stepId" AND a.lease_owner=o."leaseOwner"
      JOIN work_objective_steps s ON s.tenant_id=a.tenant_id AND s.id=a.objective_step_id AND s.work_id=a.work_id
        AND s.objective_loop_id=a.objective_loop_id AND s.objective_revision=a.objective_revision
        AND s.plan_revision_id=a.plan_revision_id AND s.plan_node_id=a.plan_node_id AND s.attempt_number=a.node_attempt
        AND s.claim_owner=o."leaseOwner"
      WHERE a.node_kind='check' AND a.state='running' AND a.lease_until>clock_timestamp()
        AND s.execution_role='node' AND s.execution_state='running' AND s.completed_at IS NULL AND s.claim_until>clock_timestamp()
      ${lock ? "FOR NO KEY UPDATE OF a" : ""}
    ), current_input AS MATERIALIZED (
      SELECT held.*,w.status,coalesce(i.context_snapshot,w.active_context) AS context,
        coalesce(w.current_owner_id,w.created_by) AS principal_id,i.created_by AS input_principal_id,
        l.deadline_at,l.query_count,l.max_queries
      FROM held
      JOIN works w ON w.tenant_id=held.tenant_id AND w.id=held.work_id
      JOIN work_objective_loops l ON l.tenant_id=held.tenant_id AND l.id=held.objective_loop_id AND l.work_id=held.work_id
        AND l.revision=held.objective_revision AND l.created_by=held."principalId"
      JOIN work_plan_revisions p ON p.tenant_id=held.tenant_id AND p.id=held.plan_revision_id AND p.work_id=held.work_id
        AND p.objective_loop_id=l.id AND p.work_input_id=held."inputId"
      JOIN work_inputs i ON i.tenant_id=held.tenant_id AND i.id=p.work_input_id
      WHERE i.id=current_work_input_id(w.tenant_id,w.id) AND p.status='active' AND l.state='continue'
        AND l.deadline_at>clock_timestamp() AND w.status NOT IN ('completed','blocked','failed','cancelled')
      ${lock ? "FOR NO KEY UPDATE OF l,w" : ""}
    )
    SELECT c.assignment_id,c.status,pack.pack_id,pack.pack_version,pack.status AS pack_status,
      pack.certification_fingerprint AS pack_fingerprint,c.context,c.principal_id,c.input_principal_id,
      c.lease_until,c.step_lease_until,c.deadline_at,c.query_count,c.max_queries
    FROM current_input c
    JOIN agent_profiles profile ON profile.tenant_id=c.tenant_id AND profile.id=c.agent_profile_id AND profile.status='enabled'
    JOIN agent_profile_revisions ar ON ar.tenant_id=c.tenant_id AND ar.id=c.agent_revision_id AND ar.agent_profile_id=profile.id AND ar.status='active'
    JOIN outcome_pack_runs pack ON pack.tenant_id=c.tenant_id AND pack.work_id=c.work_id AND pack.objective_loop_id=c.objective_loop_id
    ${lock ? "FOR SHARE OF profile,ar,pack" : ""}`, [tenantId, JSON.stringify(owners)]);
  return new Map(rows.map(work => [work.assignment_id, work]));
}

export async function readNativeCheckWorkTx(client: PoolClient, owner: NativeCheckOwner, lock = false) {
  return (await readNativeCheckWorksTx(client, owner.tenantId, [owner], lock)).get(owner.assignmentId);
}

export function nativeCheckWorkMatches(work: Awaited<ReturnType<typeof readNativeCheckWorkTx>>,
  owner: NativeCheckOwner, check: NativeObjectiveCheck): boolean {
  if (!work || work.pack_status !== "active" || work.pack_id !== check.pack.packId ||
      work.pack_version !== check.pack.packVersion || work.pack_fingerprint !== check.pack.certificationFingerprint ||
      work.principal_id !== owner.principalId || work.input_principal_id !== owner.principalId) return false;
  const context = OperatingInteractionContextSchema.safeParse(work.context);
  if (!context.success) return false;
  const targets = effectiveInteractionTargets(context.data);
  const root = context.data.businessRoot ?? targets[0];
  const sameDeal = (ref: { entityType: string; entityId: string }) =>
    ref.entityType === "pe_deal" && ref.entityId === check.request.dealId;
  return Boolean(root && sameDeal(root) && targets.every(sameDeal) &&
    (!context.data.focusedEntity || sameDeal(context.data.focusedEntity)));
}

/** The registered condition reads execution state and claims no evidence beyond
 * the exact canonical prerequisite wait. Keep that evidence Work-local. */
export async function inspectNativeCheckEvidenceTx(client: PoolClient, owner: NativeCheckOwner): Promise<ObjectiveSuccessInspection> {
  const state = (await inspectNativeChecksEvidenceTx(client, owner.tenantId, [owner])).get(owner.assignmentId);
  if (!state) throw new Error("Native Objective check exceeded its bounded Work evidence");
  return state;
}

export async function inspectNativeChecksEvidenceTx(client: PoolClient, tenantId: string,
  owners: readonly NativeCheckOwner[]): Promise<Map<string, ObjectiveSuccessInspection>> {
  if (!owners.length) return new Map();
  const { rows } = await client.query<{ assignment_id: string } & Pick<ObjectiveSuccessInspection,
    "actions" | "operations" | "eventWaits" | "integrationEvents">>(`SELECT work."assignmentId" AS assignment_id,state.*
    FROM jsonb_to_recordset($2::jsonb) AS work("assignmentId" uuid,"workId" uuid,"loopId" uuid,"planId" uuid)
    CROSS JOIN LATERAL (WITH matched AS MATERIALIZED (
      SELECT id,status,expected_event_type AS "expectedEventType",matched_event_id AS "matchedEventId",plan_revision_id AS "planRevisionId"
      FROM work_event_waits WHERE tenant_id=$1 AND work_id=work."workId" AND objective_loop_id=work."loopId" AND plan_revision_id=work."planId"
        AND status='satisfied' AND matched_event_id IS NOT NULL
      ORDER BY created_at,id LIMIT $3
    )
    SELECT coalesce((SELECT jsonb_agg(a) FROM (
        SELECT id,action_type AS "actionType",status FROM domain_actions WHERE tenant_id=$1 AND work_id=work."workId"
        ORDER BY created_at,id LIMIT $3) a),'[]') AS actions,
      coalesce((SELECT jsonb_agg(o) FROM (
        SELECT id,status FROM business_operations WHERE tenant_id=$1 AND work_id=work."workId"
        ORDER BY created_at,id LIMIT $3) o),'[]') AS operations,
      coalesce((SELECT jsonb_agg(matched) FROM matched),'[]') AS "eventWaits",
      coalesce((SELECT jsonb_agg(e) FROM (
        SELECT id,event_type AS "eventType",status,work_id AS "workId",source,trust_class AS "trustClass"
        FROM integration_events WHERE tenant_id=$1 AND id IN (SELECT "matchedEventId" FROM matched)
          AND source=$4 AND trust_class='trusted_runtime'
        ORDER BY received_at,id LIMIT $3) e),'[]') AS "integrationEvents") state`,
  [tenantId, JSON.stringify(owners), MAX_HIGH_EGRESS_ROWS + 1, PE_PREREQUISITE_SOURCE]);
  const inspected = new Map<string, ObjectiveSuccessInspection>();
  for (const { assignment_id, ...state } of rows) {
    if (Object.values(state).every(rows => rows.length <= MAX_HIGH_EGRESS_ROWS)) {
      inspected.set(assignment_id, { ...state, businessEffects: [], delegations: [], computerRuns: [] });
    }
  }
  return inspected;
}

export type NativeCheckReadRequest = { owner: NativeCheckOwner; check: NativeObjectiveCheck; signal?: AbortSignal };
type CheckCut = {
  sourceCutDigest: string;
  authorityRevision: number;
  validUntil: string | null;
  batchSize: number;
  distinctRoots: number;
  batchWaitMs: number;
  ownerQueryMs: number;
};
export type NativeCheckRead =
  | { kind: "unavailable" }
  | { kind: "denied"; cut: CheckCut; by: "authority" | "source" }
  | { kind: "observed"; cut: CheckCut; observation: DealObjectiveCheckObservation; authoritySourceHash: string };

const MAX_BATCH_SIZE = 16;
const MAX_BATCH_WAIT_MS = 24;

function principal(owner: NativeCheckOwner): TenantContext {
  return { tenantId: owner.tenantId, employeeId: owner.principalId, userId: owner.principalId, role: "owner" };
}

function checkAuthorityRequests(owner: NativeCheckOwner, check: NativeObjectiveCheck) {
  return [queryAuthorityRequest(check.request, owner.workId),
    queryAuthorityRequest({ intent: "closing_readiness", dealId: check.request.dealId }, owner.workId),
    { operation: "query", capability: "query:pe_world_state", risk: "low", resource: { type: "tenant", id: owner.tenantId } },
  ] satisfies ReturnType<typeof queryAuthorityRequest>[];
}

async function permitsBeliefCandidateCut(owner: NativeCheckOwner, client: PoolClient) {
  try {
    await authorizeBeliefCandidateCut({ auth: principal(owner) }, client);
    return true;
  } catch (error) {
    if (!(error instanceof PeDomainError) || error.code !== "PE_ENTITY_NOT_FOUND") throw error;
    return false;
  }
}

/** A tenant authority revision can change for a different Work. Re-evaluate
 * the original principal and exact inputs before reusing this root's result. */
export async function revalidateNativeCheckAuthorityTx(client: PoolClient,
  owner: NativeCheckOwner, check: NativeObjectiveCheck, sourceHash: string) {
  const requests = new Map([[owner.principalId, checkAuthorityRequests(owner, check)]]);
  const next = (await readWorkforceAuthoritySourcesTx(principal(owner), requests, client)).get(owner.principalId);
  if (!next || planningHash(next.proofs) !== sourceHash || !await permitsBeliefCandidateCut(owner, client)) return null;
  return next;
}

export async function readNativeCheckSourceDenialsTx(client: PoolClient, tenantId: string, requests: readonly DealObjectiveCheckRequest[]) {
  const dealIds = [...new Set(requests.map(request => request.dealId))];
  if (!dealIds.length) return new Set<string>();
  const { rows } = await client.query<{ deal_id: string; sources: string[] }>(`SELECT deal_id,array_agg(DISTINCT evidence_source_id) AS sources
    FROM pe_evidence_links WHERE tenant_id=$1 AND deal_id=ANY($2::uuid[]) AND archived_at IS NULL GROUP BY deal_id`, [tenantId, dealIds]);
  const linked = new Map(rows.map(row => [row.deal_id, row.sources]));
  const denied = await revokedBeliefSourceScopesTx(client, tenantId, dealIds.map(dealId => ({ entityType: "pe_deal", entityId: dealId,
    evidenceSourceIds: linked.get(dealId) ?? [] })));
  return new Set(dealIds.filter(dealId => denied.has(`pe_deal:${dealId}`)));
}

export async function readNativeObjectiveChecks(tenantId: string, items: readonly NativeCheckReadRequest[], waits: readonly number[]): Promise<NativeCheckRead[]> {
  if (!items.length) return [];
  // All source versions and authority inputs come from one snapshot. The
  // consuming Work takes the material write fence and checks this cut again.
  return withTenantClientTransaction(tenantId, { isolation: "repeatable read" }, async client => {
    const authorityRequests = new Map<string, ReturnType<typeof queryAuthorityRequest>[]>();
    const offsets: number[] = [];
    for (const { owner, check } of items) {
      const list = authorityRequests.get(owner.principalId) ?? [];
      offsets.push(list.length);
      list.push(...checkAuthorityRequests(owner, check));
      authorityRequests.set(owner.principalId, list);
    }
    const authority = await readWorkforceAuthoritySourcesTx(principal(items[0]!.owner), authorityRequests, client);
    const { rows: [snapshot] } = await client.query<{ revision: number; revision_cut: string; began_at: Date }>(
      "SELECT revision,pg_current_snapshot()::text AS revision_cut,transaction_timestamp() AS began_at FROM authority_states WHERE tenant_id=$1", [tenantId]);
    if (!snapshot) return items.map(() => ({ kind: "unavailable" }));
    const sourceCutDigest = planningHash({ tenantId, revision: snapshot.revision, snapshot: snapshot.revision_cut, beganAt: snapshot.began_at.toISOString() });
    const candidateCut = new Map<string, boolean>();
    const cuts: Array<{ allowed: boolean; fallback: boolean; proofs?: CanonicalAuthoritySourceProof[]; validUntil: string | null }> = [];
    const requests: DealObjectiveCheckRequest[] = [];
    for (const [i, item] of items.entries()) {
      const { owner, check, signal } = item;
      const source = authority.get(owner.principalId);
      const proofs = source?.proofs.slice(offsets[i], offsets[i]! + 3);
      const world = proofs?.[2];
      // Preserve the legacy inspection's context boundary without rebuilding
      // the tenant world. Only unambiguously broad world rights qualify.
      const broad = world?.applicable.some(({ assignment, grant }) =>
        assignment.scope.kind === "tenant" && grant.resourceType === "*" && grant.effect === "allow" && !grant.approvalRequired);
      const scopeAllowed = proofs?.length === 3 && proofs.every(proof => proof.allowed);
      let allowed = Boolean(!signal?.aborted && scopeAllowed && broad);
      if (allowed && !candidateCut.has(owner.principalId)) {
        candidateCut.set(owner.principalId, await permitsBeliefCandidateCut(owner, client));
      }
      allowed &&= candidateCut.get(owner.principalId) === true;
      if (allowed) requests.push(check.request);
      cuts.push({ allowed, fallback: !source || Boolean(scopeAllowed && !broad), proofs, validUntil: source?.validUntil ?? null });
    }
    const denied = await readNativeCheckSourceDenialsTx(client, tenantId, requests);
    const started = performance.now();
    const observations = await observeDealObjectiveChecksTx(client, tenantId, requests.filter(request => !denied.has(request.dealId)));
    const ownerQueryMs = performance.now() - started;
    return items.map(({ check, signal }, i) => {
      if (signal?.aborted) return { kind: "unavailable" };
      const { allowed, fallback, proofs, validUntil } = cuts[i]!;
      if (fallback) return { kind: "unavailable" };
      const cut = { sourceCutDigest, authorityRevision: snapshot.revision, validUntil, batchSize: items.length,
        distinctRoots: observations.size, batchWaitMs: waits[i]!, ownerQueryMs };
      if (!allowed || denied.has(check.request.dealId)) return { kind: "denied", cut, by: allowed ? "source" : "authority" };
      const observation = observations.get(dealObjectiveCheckKey(check.request));
      return observation ? { kind: "observed", cut, observation, authoritySourceHash: planningHash(proofs) } : { kind: "unavailable" };
    });
  });
}

/** Bounded by occupied delivery slots and keyed by tenant. The collector holds
 * no database connection or source result between flushes. */
export function coalesceNativeChecks<T, R>(maxSize: number,
  dispatch: (tenantId: string, items: readonly T[], waits: readonly number[]) => Promise<readonly (R | Promise<R>)[]>,
  maxWaitMs = MAX_BATCH_WAIT_MS) {
  type Pending = { item: T; offeredAt: number; resolve: (result: R) => void; reject: (error: unknown) => void };
  const pending = new Map<string, { items: Pending[]; timer: ReturnType<typeof setTimeout> }>();
  return (tenantId: string, item: T): Promise<R> => new Promise((resolve, reject) => {
    const flush = () => {
      const batch = pending.get(tenantId);
      if (!batch) return;
      pending.delete(tenantId);
      clearTimeout(batch.timer);
      const waits = batch.items.map(entry => performance.now() - entry.offeredAt);
      void dispatch(tenantId, batch.items.map(entry => entry.item), waits).then(results => {
        batch.items.forEach((entry, i) => {
          void Promise.resolve(results[i]!).then(entry.resolve, entry.reject);
        });
      }, error => batch.items.forEach(entry => entry.reject(error)));
    };
    let batch = pending.get(tenantId);
    if (!batch) {
      batch = { items: [], timer: setTimeout(flush, maxWaitMs) };
      pending.set(tenantId, batch);
    }
    batch.items.push({ item, offeredAt: performance.now(), resolve, reject });
    if (batch.items.length === maxSize) flush();
  });
}

const offerNativeRead = coalesceNativeChecks(MAX_BATCH_SIZE, readNativeObjectiveChecks);

/** Coalesce only checks already holding their ordinary worker, job and Work
 * leases. No work is claimed from here, and no process-local result survives use. */
export function readNativeObjectiveCheck(item: NativeCheckReadRequest, retry = false): Promise<NativeCheckRead> {
  const { tenantId, deadline } = item.owner;
  if (retry || deadline.getTime() - Date.now() <= MAX_BATCH_WAIT_MS) {
    return readNativeObjectiveChecks(tenantId, [item], [0]).then(([result]) => result!);
  }
  return offerNativeRead(tenantId, item);
}
