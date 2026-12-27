import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { withTenantClientTransaction, type Db } from "@finnor/db";
import { drizzle } from "drizzle-orm/node-postgres";
import { evaluateAuthority } from "@finnor/authority";
import { CapabilityEngineError } from "@finnor/tools/capabilities/python-runner";
import { documentSources, type CapabilityActor, type CapabilityRequest, type FrozenDocumentSource } from "./contracts";
import { resolveEnterpriseInterventionModelForControl } from "../../../private-equity/src/enterprise-interventions";

export function capabilityDigest(value: unknown): string {
  const canonical = (v: unknown): unknown => Array.isArray(v) ? v.map(canonical) : v && typeof v === "object"
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, value]) => [k, canonical(value)])) : v;
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}

// Only explicit SQL is used by these reads. Keep the same tenant, deadline,
// RLS and transaction while avoiding the global relational query builders.
type Statements = Pick<Db, "execute">;
export function withCapabilitySql<T>(tenantId: string, fn: (db: Statements) => Promise<T>, userId: string) {
  return withTenantClientTransaction(tenantId, { userId }, client => fn(drizzle(client)));
}

export async function requireActiveCapabilityPrincipal(db: Statements, actor: CapabilityActor): Promise<void> {
  const r = await db.execute(sql`SELECT id FROM finnor_os.users WHERE tenant_id=${actor.tenantId}::uuid AND id=${actor.userId}::uuid AND status='active' AND role='owner' FOR SHARE`);
  if (!r.rows.length) throw new CapabilityEngineError("CAPABILITY_PRINCIPAL_DENIED");
}

export async function authorizeCapability(actor: CapabilityActor, request: CapabilityRequest, frozenSources?: FrozenDocumentSource[]) {
  const sources = frozenSources ?? documentSources(request);
  const incident = request.kind === "gepa_optimize" && "plannerAttemptId" in request.dataset ? request.dataset : null;
  const decision = await evaluateAuthority(actor, { operation: "execution", capability: `capability:${request.kind}`,
    ...(incident ? { workId: incident.workId, resources: [{ type: "work", id: incident.workId },
      ...sources.map(s => ({ type: "document", id: s.documentId }))] }
      : sources.length ? { resources: sources.map(s => ({ type: "document", id: s.documentId })) }
      : request.kind === "nango_sync" ? { resource: { type: "integration", id: request.integrationId } }
      : request.kind === "modal_control" ? { resource: { type: "capability_run", id: request.executionRunId } }
      : request.kind === "parallel_monitor_control" ? { resource: { type: "capability_run", id: request.monitorRunId } }
      : { resource: { type: "capability", id: request.kind } }),
    risk: request.kind === "modal_execute" || request.kind === "shinka_evolve" ? "high" : "low" });
  if (decision.outcome !== "allowed") throw new CapabilityEngineError("CAPABILITY_AUTHORITY_DENIED");
  if (request.kind === "public_browser") {
    const browser = await evaluateAuthority(actor, { operation: "action", capability: "action:computer_task", resources: [], risk: "medium" });
    if (browser.outcome !== "allowed" || browser.authorityRevision !== decision.authorityRevision)
      throw new CapabilityEngineError("PUBLIC_BROWSER_AUTHORITY_DENIED");
  }
  if (request.kind === "public_search") {
    if (request.rankSources) {
      const rank = await evaluateAuthority(actor, { operation: "execution", capability: "capability:source_relevance",
        resource: { type: "capability", id: "source_relevance" }, risk: "low" });
      if (rank.outcome !== "allowed" || rank.authorityRevision !== decision.authorityRevision)
        throw new CapabilityEngineError("SOURCE_RELEVANCE_AUTHORITY_DENIED");
    }
    // A personal lookup needs both the run permission and the underlying public read.
    // Never let a capability wildcard defeat an action-specific denial.
    const search = await evaluateAuthority(actor, { operation: "action", capability: "action:search_web",
      resources: [], risk: "low" });
    if (search.outcome !== "allowed" || search.authorityRevision !== decision.authorityRevision)
      throw new CapabilityEngineError("PUBLIC_SEARCH_AUTHORITY_DENIED");
  }
  let ownerValidUntil: string | null = null;
  if (request.kind === "pywhy_assess" && request.interventionModelRef) {
    try {
      const model = await resolveEnterpriseInterventionModelForControl({ auth: { ...actor, employeeId: actor.userId } }, request.interventionModelRef);
      // S3's belief-age comparison is inclusive at integer millisecond precision.
      const cutoff = Math.min(Date.parse(model.request.validity.validUntil), ...model.beliefBindings.map(binding =>
        Date.parse(binding.pin.knowledgeAt) + model.request.validity.maxBeliefAgeMs + 1));
      ownerValidUntil = new Date(cutoff).toISOString();
    }
    catch { throw new CapabilityEngineError("PYWHY_S3_CURRENT_MODEL_NOT_FOUND"); }
  }
  return { ...decision, ownerValidUntil };
}

export async function assertCapabilityOwnerValidity(db: Statements, validUntil: string | null): Promise<void> {
  if (validUntil === null) return;
  const result = await db.execute(sql`SELECT clock_timestamp() < ${validUntil}::timestamptz AS valid`);
  if (result.rows[0]?.valid !== true) throw new CapabilityEngineError("PYWHY_S3_CURRENT_MODEL_EXPIRED");
}

export async function assertCapabilityAuthorityRevision(db: Statements, tenantId: string, expected: number): Promise<void> {
  const selected = await db.execute(sql`SELECT revision FROM finnor_os.authority_states WHERE tenant_id=${tenantId}::uuid FOR SHARE`);
  if (selected.rows.length !== 1 || Number(selected.rows[0]!.revision) !== expected) throw new CapabilityEngineError("CAPABILITY_AUTHORITY_REVOKED_OR_CHANGED");
}
