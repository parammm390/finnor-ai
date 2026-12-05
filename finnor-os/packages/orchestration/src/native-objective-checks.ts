import { performance } from "node:perf_hooks";
import type { PoolClient } from "pg";
import { readWorkforceAuthoritySourcesTx, type CanonicalAuthoritySourceProof } from "@finnor/authority";
import { MAX_HIGH_EGRESS_ROWS, PE_PREREQUISITE_SOURCE, withTenantTransaction } from "@finnor/db";
import { OperatingInteractionContextSchema } from "@finnor/policy-schema";
import { sha256 as planningHash } from "@finnor/planning";
import {
  authorizeBeliefCandidateCut,
  authorizeBeliefSourceScopes,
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
export async function readNativeCheckWorkTx(client: PoolClient, owner: NativeCheckOwner, lock = false) {
  const { rows: [work] } = await client.query<{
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
  }>(`SELECT w.status, pack.pack_id, pack.pack_version, pack.status AS pack_status,
      pack.certification_fingerprint AS pack_fingerprint, coalesce(i.context_snapshot,w.active_context) AS context,
      coalesce(w.current_owner_id,w.created_by) AS principal_id, i.created_by AS input_principal_id,
      a.lease_until, s.claim_until AS step_lease_until, l.deadline_at
    FROM works w
    JOIN work_objective_loops l ON l.tenant_id=w.tenant_id AND l.work_id=w.id
    JOIN work_plan_revisions p ON p.tenant_id=w.tenant_id AND p.work_id=w.id AND p.objective_loop_id=l.id
    JOIN work_inputs i ON i.tenant_id=w.tenant_id AND i.id=p.work_input_id
    JOIN work_objective_steps s ON s.tenant_id=w.tenant_id AND s.work_id=w.id AND s.objective_loop_id=l.id
      AND s.plan_revision_id=p.id AND s.objective_revision=l.revision
    JOIN workforce_assignments a ON a.tenant_id=w.tenant_id AND a.work_id=w.id AND a.objective_loop_id=l.id
      AND a.objective_revision=l.revision AND a.objective_step_id=s.id AND a.node_attempt=s.attempt_number
      AND a.plan_revision_id=p.id AND a.plan_node_id=s.plan_node_id
    JOIN agent_profiles profile ON profile.tenant_id=w.tenant_id AND profile.id=a.agent_profile_id
    JOIN agent_profile_revisions ar ON ar.tenant_id=w.tenant_id AND ar.id=a.agent_revision_id AND ar.agent_profile_id=profile.id
    JOIN outcome_pack_runs pack ON pack.tenant_id=w.tenant_id AND pack.work_id=w.id AND pack.objective_loop_id=l.id
    WHERE w.tenant_id=$1 AND w.id=$2 AND l.id=$3 AND l.revision=$4 AND l.created_by=$5
      AND s.id=$6 AND p.id=$7 AND i.id=$8 AND a.id=$9 AND a.lease_owner=$10 AND s.claim_owner=$10
      AND i.id=current_work_input_id(w.tenant_id,w.id)
      AND l.state='continue' AND l.deadline_at>clock_timestamp()
      AND w.status NOT IN ('completed','blocked','failed','cancelled')
      AND p.status='active' AND profile.status='enabled' AND ar.status='active'
      AND a.node_kind='check' AND a.state='running' AND a.lease_until>clock_timestamp()
      AND s.execution_role='node' AND s.execution_state='running' AND s.completed_at IS NULL
      AND s.claim_until>clock_timestamp()
    ${lock ? "FOR NO KEY UPDATE OF l,w,a FOR SHARE OF profile,ar,pack" : ""}`,
  [owner.tenantId, owner.workId, owner.loopId, owner.revision, owner.principalId, owner.stepId,
    owner.planId, owner.inputId, owner.assignmentId, owner.leaseOwner]);
  return work;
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
  const { rows: [state] } = await client.query<Pick<ObjectiveSuccessInspection,
    "actions" | "operations" | "eventWaits" | "integrationEvents">>(`WITH matched AS MATERIALIZED (
      SELECT id,status,expected_event_type AS "expectedEventType",matched_event_id AS "matchedEventId",plan_revision_id AS "planRevisionId"
      FROM work_event_waits WHERE tenant_id=$1 AND work_id=$2 AND objective_loop_id=$3 AND plan_revision_id=$4
        AND status='satisfied' AND matched_event_id IS NOT NULL
      ORDER BY created_at,id LIMIT $5
    )
    SELECT coalesce((SELECT jsonb_agg(a) FROM (
        SELECT id,action_type AS "actionType",status FROM domain_actions WHERE tenant_id=$1 AND work_id=$2
        ORDER BY created_at,id LIMIT $5) a),'[]') AS actions,
      coalesce((SELECT jsonb_agg(o) FROM (
        SELECT id,status FROM business_operations WHERE tenant_id=$1 AND work_id=$2
        ORDER BY created_at,id LIMIT $5) o),'[]') AS operations,
      coalesce((SELECT jsonb_agg(matched) FROM matched),'[]') AS "eventWaits",
      coalesce((SELECT jsonb_agg(e) FROM (
        SELECT id,event_type AS "eventType",status,work_id AS "workId",source,trust_class AS "trustClass"
        FROM integration_events WHERE tenant_id=$1 AND id IN (SELECT "matchedEventId" FROM matched)
          AND source=$6 AND trust_class='trusted_runtime'
        ORDER BY received_at,id LIMIT $5) e),'[]') AS "integrationEvents"`,
  [owner.tenantId, owner.workId, owner.loopId, owner.planId, MAX_HIGH_EGRESS_ROWS + 1, PE_PREREQUISITE_SOURCE]);
  if (!state || Object.values(state).some(rows => rows.length > MAX_HIGH_EGRESS_ROWS))
    throw new Error("Native Objective check exceeded its bounded Work evidence");
  return { ...state, businessEffects: [], delegations: [], computerRuns: [] };
}

type Check = { owner: NativeCheckOwner; check: NativeObjectiveCheck; signal?: AbortSignal };
type CheckCut = {
  authorityRevision: number;
  validUntil: string | null;
  batchSize: number;
  distinctRoots: number;
  batchWaitMs: number;
  ownerQueryMs: number;
};
export type NativeCheckRead =
  | { kind: "unavailable" }
  | { kind: "denied"; cut: CheckCut }
  | { kind: "observed"; cut: CheckCut; observation: DealObjectiveCheckObservation; authoritySourceHash: string };

const MAX_BATCH_SIZE = 16;
const MAX_BATCH_WAIT_MS = 24;

function principal(owner: NativeCheckOwner): TenantContext {
  return { tenantId: owner.tenantId, employeeId: owner.principalId, userId: owner.principalId, role: "owner" };
}

export async function authorizeNativeCheckSourcesTx(client: PoolClient, owner: NativeCheckOwner,
  request: DealObjectiveCheckRequest) {
  const { rows } = await client.query<{ evidence_source_id: string }>(`SELECT DISTINCT evidence_source_id
    FROM pe_evidence_links WHERE tenant_id=$1 AND deal_id=$2 AND archived_at IS NULL`, [owner.tenantId, request.dealId]);
  await authorizeBeliefSourceScopes({ auth: principal(owner) }, { entityType: "pe_deal", entityId: request.dealId },
    rows.map(row => row.evidence_source_id), client);
}

async function readBatch(tenantId: string, items: readonly Check[], waits: readonly number[]): Promise<NativeCheckRead[]> {
  // All source versions and authority inputs come from one snapshot. The
  // consuming Work takes the material write fence and checks this cut again.
  return withTenantTransaction(tenantId, { isolation: "repeatable read" }, async (_db, client) => {
    const authorityRequests = new Map<string, ReturnType<typeof queryAuthorityRequest>[]>();
    const offsets: number[] = [];
    for (const { owner, check } of items) {
      const list = authorityRequests.get(owner.principalId) ?? [];
      offsets.push(list.length);
      list.push(queryAuthorityRequest(check.request, owner.workId),
        queryAuthorityRequest({ intent: "closing_readiness", dealId: check.request.dealId }, owner.workId),
        { operation: "query", capability: "query:pe_world_state", risk: "low", resource: { type: "tenant", id: tenantId } });
      authorityRequests.set(owner.principalId, list);
    }
    const authority = await readWorkforceAuthoritySourcesTx(principal(items[0]!.owner), authorityRequests, client);
    const revision = (await client.query<{ revision: number }>(
      "SELECT revision FROM authority_states WHERE tenant_id=$1", [tenantId])).rows[0]?.revision;
    if (revision === undefined) return items.map(() => ({ kind: "unavailable" }));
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
        try {
          await authorizeBeliefCandidateCut({ auth: principal(owner) }, client);
          candidateCut.set(owner.principalId, true);
        } catch (error) {
          if (!(error instanceof PeDomainError) || error.code !== "PE_ENTITY_NOT_FOUND") throw error;
          candidateCut.set(owner.principalId, false);
        }
      }
      allowed &&= candidateCut.get(owner.principalId) === true;
      if (allowed) {
        try { await authorizeNativeCheckSourcesTx(client, owner, check.request); }
        catch (error) {
          if (!(error instanceof PeDomainError) || error.code !== "PE_ENTITY_NOT_FOUND") throw error;
          allowed = false;
        }
      }
      if (allowed) requests.push(check.request);
      cuts.push({ allowed, fallback: Boolean(scopeAllowed && !broad), proofs, validUntil: source?.validUntil ?? null });
    }
    const started = performance.now();
    const observations = await observeDealObjectiveChecksTx(client, tenantId, requests);
    const ownerQueryMs = performance.now() - started;
    return items.map(({ check, signal }, i) => {
      if (signal?.aborted) return { kind: "unavailable" };
      const { allowed, fallback, proofs, validUntil } = cuts[i]!;
      if (fallback) return { kind: "unavailable" };
      const cut = { authorityRevision: revision, validUntil, batchSize: items.length,
        distinctRoots: observations.size, batchWaitMs: waits[i]!, ownerQueryMs };
      if (!allowed) return { kind: "denied", cut };
      const observation = observations.get(dealObjectiveCheckKey(check.request));
      return observation ? { kind: "observed", cut, observation, authoritySourceHash: planningHash(proofs) } : { kind: "unavailable" };
    });
  });
}

type PendingCheck = Check & { offeredAt: number; resolve: (result: NativeCheckRead) => void; reject: (error: unknown) => void };
const pending = new Map<string, { items: PendingCheck[]; timer: ReturnType<typeof setTimeout> }>();

/** Coalesce only checks already holding their ordinary worker, job and Work
 * leases. No work is claimed from here, and no process-local result survives use. */
export function readNativeObjectiveCheck(item: Check, retry = false): Promise<NativeCheckRead> {
  const { tenantId, deadline } = item.owner;
  if (retry || deadline.getTime() - Date.now() <= MAX_BATCH_WAIT_MS) {
    return readBatch(tenantId, [item], [0]).then(([result]) => result!);
  }
  return new Promise((resolve, reject) => {
    const flush = () => {
      const batch = pending.get(tenantId);
      if (!batch) return;
      pending.delete(tenantId);
      clearTimeout(batch.timer);
      const waits = batch.items.map(check => performance.now() - check.offeredAt);
      void readBatch(tenantId, batch.items, waits).then(results => {
        batch.items.forEach((check, i) => check.resolve(results[i]!));
      }, error => batch.items.forEach(check => check.reject(error)));
    };
    let batch = pending.get(tenantId);
    if (!batch) {
      batch = { items: [], timer: setTimeout(flush, MAX_BATCH_WAIT_MS) };
      pending.set(tenantId, batch);
    }
    batch.items.push({ ...item, offeredAt: performance.now(), resolve, reject });
    if (batch.items.length === MAX_BATCH_SIZE) flush();
  });
}
