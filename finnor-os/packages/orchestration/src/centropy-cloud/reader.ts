import { isDeepStrictEqual } from "node:util";
import { canExerciseAuthorityTx, employeeAuthoritySnapshotTx } from "@finnor/authority";
import { modelBudgetEnvelopeTx, transactionClient, type Db } from "@finnor/db";
import { mandateHeadTx } from "../../../db/mandate-revisions";
import { sha256 } from "../../../planning/src/canonical";
import { MissionProfile } from "../../../shared-types/src/mandate-v1";
import { queryAuthorityRequest } from "../authority-runtime";
import type { MissionComputeReader } from "../mission-compute";
import { Assessment, Scope, policyKeys, pricesAt, project, verified } from "./inputs";

type Cut = Parameters<MissionComputeReader>[1];

// Only input-scoped records. A signed observation cannot mutate the mandate,
// relax a Work limit or assert access. Re-open every dependency on this same
// transaction. Never fall back to an older valid revision behind a bad one.
export async function readComputeSource(db: Db, cut: Cut, locking = false) {
  const c = transactionClient(db);
  const { tenantId, principalId, workId, workInputId, objectiveLoopId } = cut;
  const ctx = { tenantId, userId: principalId, employeeId: principalId, role: "owner" as const,
    authorityRevision: Number(cut.policyEpoch) };
  const head = await mandateHeadTx(c, tenantId, workId, locking);
  if (!head || head.dirty) return null;
  const r = head.current, m = r.mandate;
  if (m.workId !== workId || m.workInputId !== workInputId || m.loopId !== objectiveLoopId ||
      m.tenantId !== tenantId || r.ownerId !== principalId || String(r.generation) !== cut.mandateRevision ||
      !r.policy || r.event === "cancel" || r.event === "interrupt" || r.event === "verified") return null;
  const rights = await employeeAuthoritySnapshotTx(ctx, c, locking);
  if (String(rights.revision) !== cut.policyEpoch || rights.employeeId !== principalId) return null;
  const { rows: [data] } = await c.query<{
    outstanding: boolean; statement: unknown; profile: unknown; sequence: number; remaining: string; queries: number; steps: number;
  }>(`SELECT EXISTS(SELECT 1 FROM finnor_os.llm_calls h WHERE h.tenant_id=l.tenant_id AND
        h.detail->>'parent'=l.id::text AND (h.detail->>'spendState'='HELD' OR h.detail->>'exceeded'='true')) AS outstanding,
      o.document AS statement, coalesce(e.body,scope.profile) AS profile, coalesce(e.sequence,0) AS sequence,
      l.max_estimated_cost_micros - l.reserved_estimated_cost_micros AS remaining,
      l.max_queries - l.query_count AS queries, l.max_steps - l.step_count AS steps
     FROM finnor_os.work_objective_loops l
     JOIN finnor_os.works w ON w.tenant_id=l.tenant_id AND w.id=l.work_id
     JOIN finnor_os.mission_compute_observations o ON o.tenant_id=l.tenant_id AND o.work_id=l.work_id AND o.work_input_id=$4::uuid
     JOIN LATERAL (
       SELECT coalesce(business_facts->'mandatesByInput'->$4::text, business_facts->'mandateV1') AS profile
       FROM finnor_os.tenant_operating_profiles WHERE tenant_id=l.tenant_id ${locking ? "FOR SHARE" : ""}
     ) scope ON TRUE
     LEFT JOIN LATERAL (
       SELECT body,sequence FROM finnor_os.work_mandate_evidence
       WHERE tenant_id=l.tenant_id AND work_id=l.work_id AND work_input_id=$4::uuid
       ORDER BY sequence DESC LIMIT 1
     ) e ON TRUE
     WHERE l.tenant_id=$1 AND l.work_id=$2 AND l.id=$3 AND l.revision=$5
       AND coalesce(w.current_owner_id,w.created_by)=$6 AND l.state IN ('continue','waiting','awaiting_approval')
       AND l.success_condition#>>'{economic,workInputId}'=$4::text
       AND l.max_estimated_cost_micros=$7 AND l.deadline_at>clock_timestamp()
       AND octet_length(o.document::text)<=131072
       AND octet_length(coalesce(e.body,scope.profile)::text)<=131072`,
    [tenantId,workId,objectiveLoopId,workInputId,r.generation,principalId,m.grant.maxEstimatedCostMicros]);
  if (!data) return null;
  const profile = MissionProfile.safeParse(data.profile).data;
  if (!profile || (profile.workInputId && profile.workInputId !== workInputId) || !isDeepStrictEqual(profile.root,m.root)) return null;
  // An organization-wide template contributes shared constraints only.
  if (!profile.workInputId && Object.keys(profile).some(k => !["version","root","basis"].includes(k))) return null;
  const { companyId, reportingEntityId, currency } = profile.basis;
  if (m.basis && (companyId !== m.basis.companyId || reportingEntityId !== m.basis.reportingEntityId ||
      m.basis.perimeter !== profile.basis.perimeter || m.basis.currency !== currency ||
      m.basis.accountingBasis !== profile.basis.accountingBasis)) return null;
  if (m.reportingCurrency && m.reportingCurrency !== currency || m.intent.currency && m.intent.currency !== currency) return null;
  const source = verified(data.statement, Assessment, process.env.FINNOR_MISSION_OBSERVER_PUBLIC_KEY);
  if (!source || source.unit !== currency) return null;
  const scope = Scope.parse({ tenantId, workId, workInputId, objectiveLoopId, principalId, companyId, reportingEntityId,
    revision: r.revision, generation: r.generation, policyEpoch: rights.revision,
    sourceDigest: sha256({ revision: r, profile, sequence: data.sequence }) });
  if (!isDeepStrictEqual(source.scope, scope)) return null;
  if (m.root && !await canExerciseAuthorityTx(ctx, queryAuthorityRequest({ intent: "pe_world_state", root: m.root },workId),c,locking)) return null;
  const companies = [...new Set([companyId,...(profile.capacity?.requests.map(x => x.buyer) ?? [])])];
  const known = await c.query("SELECT id FROM finnor_os.external_organizations WHERE tenant_id=$1 AND id=ANY($2::uuid[])", [tenantId,companies]);
  if (known.rowCount !== companies.length) return null;
  for (const id of companies) {
    if (!await canExerciseAuthorityTx(ctx, { operation: "query", capability: "query:company_context",
      workId, resource: { type: "external_organization", id }, risk: "low" },c,locking)) return null;
  }
  const budget = await modelBudgetEnvelopeTx(c,tenantId);
  const now = budget.nowMs;
  const deadline = Math.min(cut.deadlineAt, source.expiresAt, Date.parse(m.grant.controllerDeadline),
    ...(m.period ? [Date.parse(m.period.endAt)] : []), ...(rights.validUntil ? [Date.parse(rights.validUntil)] : []));
  if (source.issuedAt > now || source.issuedAt < Date.parse(r.observedAt) || !Number.isSafeInteger(deadline) || deadline <= now) return null;
  return { source, scope, data, budget, deadline, policy: r.policy };
}

export async function readProductionCompute(db: Db, cut: Cut, locking = false, owned?: string) {
  const c = transactionClient(db);
  const current = await readComputeSource(db,cut,locking);
  if (!current) return null;
  const { source, scope, data, budget, deadline, policy } = current;
  const { tenantId, principalId, workId, workInputId, objectiveLoopId, companyId } = scope;
  const now = budget.nowMs;
  const prices = pricesAt(now);
  const keys = [...new Set(prices?.models.flatMap(policyKeys) ?? [])];
  const enabled = new Set<string>();
  if (keys.length) {
    const policies = await c.query<{ resource_key: string }>(`
      SELECT p.resource_key FROM finnor_os.compute_resource_policies p
      LEFT JOIN LATERAL (
        SELECT sum(units) AS total,sum(units) FILTER (WHERE tenant_key=$2) AS tenant
        FROM finnor_os.compute_resource_leases l WHERE l.resource_key=p.resource_key
          AND released_at IS NULL AND expires_at>statement_timestamp()
          AND ($3::text IS NULL OR l.owner_id<>$3)
      ) n ON TRUE
      WHERE p.enabled AND p.resource_key=ANY($1::text[]) AND p.lease_seconds>=15
        AND coalesce(n.total,0)<p.capacity-p.interactive_reserve AND coalesce(n.tenant,0)<p.per_tenant_capacity
      ORDER BY p.resource_key ${locking ? "FOR SHARE OF p" : ""}`, [keys,tenantId,owned ?? null]);
    for (const row of policies.rows) enabled.add(row.resource_key);
  }
  const remaining = Number(data.remaining);
  if (!Number.isSafeInteger(remaining) || remaining < 0) return null;
  const projection = project(source, prices, enabled, now, remaining, data.outstanding ? 0 : budget.available ?? 0,
    policy.frozen.length > 0 || data.steps <= 0 || data.queries <= 0 || remaining === 0);
  if (!projection) return null;
  const selectedDeadline = Math.min(deadline,
    ...(projection.models.size && prices ? [prices.expiresAt,...[...projection.models.values()].map(m => m.readyUntil)] : []));
  const parent = { tenantId, principalId, companyId, workId, workInputId, budgetParent: objectiveLoopId,
    mandateRevision: cut.mandateRevision, policyEpoch: cut.policyEpoch, deadlineAt: selectedDeadline,
    evidenceVersions: { instruction: cut.instructionDigest, source: scope.sourceDigest, assessment: sha256(source),
      routing: projection.digest, revision: String(scope.revision), policy: String(policy.epoch),
      remainingMicros: String(remaining), sequence: String(data.sequence), pricebook: prices ? sha256(prices) : "unavailable" } };
  return { parent, frontier: projection.frontier, models: projection.models, prices, budget, scope, rejected: projection.rejected };
}
