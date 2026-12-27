import { drainIdleInterpreters } from "../../packages/capability-evolution/src/search-process";
import { employeeAuthoritySnapshot } from "@finnor/authority";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, vi } from "vitest";
import { createNativeOwnerDatabase } from "../../scripts/s7/native-owner-database.mjs";
import type { LLMPlanner } from "@finnor/orchestration";
import { assembleOperatingContext } from "../../packages/orchestration/src/operating-context";

export let database: Awaited<ReturnType<typeof createNativeOwnerDatabase>>;
export const tenantId = randomUUID(),
  userId = randomUUID(),
  companyId = randomUUID();
export const actor = { tenantId, userId, employeeId: userId, role: "owner" as const };
export const subject = { entityType: "external_organization", entityId: companyId };
beforeAll(async () => {
  vi.stubEnv("FINNOR_CAPABILITY_NATIVE_WORKER_ROLE", "1");
  vi.stubEnv("FINNOR_GEPA_ENABLED", "1");
  vi.stubEnv("FINNOR_GEPA_PLANNER_CANDIDATES_ENABLED", "1");
  vi.stubEnv("FINNOR_GEPA_MAX_RUNS_PER_TENANT_DAY", "15");
  vi.stubEnv("LLM_PROVIDER_PLANNING_BACKGROUND", "");
  database = await createNativeOwnerDatabase();
  const { admin } = database;
  await admin.query(
    "UPDATE finnor_os.compute_plane_cutover SET state='authoritative',accepted_job_epoch=3,minimum_claim_epoch=3,enforce_known_job_types=true,legacy_tenant_writes_allowed=false,activated_release_sha=repeat('a',40),activated_at=clock_timestamp() WHERE singleton",
  );
  await admin.query("INSERT INTO finnor_os.tenants(id,name) VALUES ($1,'Planner evaluation')", [tenantId]);
  await admin.query(
    "INSERT INTO finnor_os.tenant_vertical_assignments(tenant_id,vertical_key,source_system,created_by) VALUES ($1,'private_equity','test:skills','test')",
    [tenantId],
  );
  await admin.query("SELECT finnor_os.ensure_legacy_authority($1)", [tenantId]);
  await admin.query(
    "INSERT INTO finnor_os.users(id,tenant_id,role,email) VALUES ($1,$2,'owner','planner@example.test')",
    [userId, tenantId],
  );
  await admin.query(
    `INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope)
    SELECT $1,$2,id,'{"kind":"tenant"}'::jsonb FROM finnor_os.employee_roles WHERE tenant_id=$1 AND key='owner' ON CONFLICT DO NOTHING`,
    [tenantId, userId],
  );
  await admin.query(
    `INSERT INTO finnor_os.tenant_operating_profiles(tenant_id,industry,primary_geographies) VALUES ($1,'operations','["US"]')
    ON CONFLICT (tenant_id) DO UPDATE SET industry=EXCLUDED.industry,primary_geographies=EXCLUDED.primary_geographies`,
    [tenantId],
  );
  await admin.query(
    "INSERT INTO finnor_os.user_operating_profiles(user_id,tenant_id) VALUES ($1,$2) ON CONFLICT DO NOTHING",
    [userId, tenantId],
  );
  await admin.query(
    "INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name) VALUES ($1,$2,'supplier','Supplier')",
    [companyId, tenantId],
  );
}, 100_000);
afterAll(async () => {
  await database?.stop();
  vi.unstubAllEnvs();
}, 40_000);

export async function nativeInput(
  instruction: string,
  documentId: string | undefined,
  source: LLMPlanner,
  company = true,
) {
  const { db } = database;
  const activeContext = {
    version: 1,
    capturedAt: new Date().toISOString(),
    source: "text",
    ...(company && { businessRoot: subject }),
    selectedEntities: documentId ? [{ entityType: "document", entityId: documentId }] : [subject],
    excludedEntities: [],
    filters: [],
    surface: { id: "world", route: "/centropy", spatialState: "detail" },
  };
  const work = await db.receiveWork({ tenantId, userId, channel: "text", instruction, activeContext });
  const { context, memory } = await assembleOperatingContext(
    { ...actor, authorityRevision: (await employeeAuthoritySnapshot(actor)).revision },
    {
      instruction,
      workId: work.workId,
      includeMemory: false,
      includeSemanticMemory: false,
      includeCanonicalBusinessState: false,
    },
  );
  const attempt = await db.beginWorkPlannerAttempt({
    tenantId,
    workId: work.workId,
    workInputId: work.workInputId,
    attemptKey: randomUUID(),
    decisionContext: context,
  });
  const binding = { workId: work.workId, workInputId: work.workInputId, plannerAttemptId: attempt.id };
  const plan = (optimizationReplay = false, methodContextBytes?: number) =>
    source.plan(instruction, actor, memory, {
      ...binding,
      channel: "background",
      deadlineAt: Date.now() + 15_000,
      operatingContext: context,
      optimizationReplay,
      methodContextBytes,
    });
  return { binding, plan };
}

afterAll(drainIdleInterpreters);
