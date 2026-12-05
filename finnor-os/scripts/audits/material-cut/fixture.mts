import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { configureTenantVertical, receiveWork } from "@finnor/db";
import { createDeal, createInvestmentCase, createWorkstream, type PeMutationContext } from "@finnor/private-equity";
import { reconciliation } from "../../x3/business-fixtures.mts";
import { repo, startEnvironment } from "../../x3/environment.mts";

const run = promisify(execFile);
const domain = {
  schema: "finnor.x4.digital-domain.v1", profile: "PE_FIRM_DIGITAL_RELATION_V1", applicationVersion: "disposable-export-v1", role: "analyst",
  records: [
    { value: "3", update: "PREEXISTING", visibility: "PUBLIC", features: {} },
    { value: "11", update: "CONTROLLED", visibility: "CONTROLLED", features: {} },
  ],
  interventions: { updateTiming: [-1, 1, 3], pageSize: [1, 2, 4], visibility: [0, 1] },
  ordinary: { updateTiming: 1, pageSize: 1, visibility: 0 }, withheld: { updateTiming: 3, pageSize: 4, visibility: 1 }, costUnits: 1,
  assumptions: { deterministic: true, isolatedFreshRecords: true, noInterference: true, completePermittedObservations: true,
    sameHostClock: true, replicaVersionInvariant: true },
};

export interface Reply { status: number; body: Record<string, any> }
interface Scope {
  root: { entityType: "pe_deal"; entityId: string };
  org: { entityType: "external_organization"; entityId: string };
  index: number;
  owner: string;
  teammate: string;
  targetIds: string[];
  applicationId: string;
  applicationWorkId: string;
  workstreamId: string;
  investmentCaseId: string;
}
export function accept(reply: Reply, status = 200) {
  assert.equal(reply.status, status, JSON.stringify(reply));
  return reply.body;
}

export async function createFixture(output: string) {
  Object.assign(process.env, { FINNOR_AUTH_PROVIDER: "supabase", FINNOR_X4_PROFILE: "DISPOSABLE" });
  const env = await startEnvironment(output, { commitClock: true,
    postgresFlags: ["-c", "unix_socket_directories=", "-c", "listen_addresses=127.0.0.1", "-c", "max_connections=18", "-c", "shared_buffers=64MB"] });
  assert(env.http);
  const privateDir = await mkdtemp(join(tmpdir(), "finnor-material-fixture-"));
  const close = async () => { await env.close(); await rm(privateDir, { recursive: true }); };
  try {
    const http = env.http;
    const tenant = randomUUID();
    await env.admin.query("INSERT INTO finnor_os.tenants(id,client_key,name) VALUES($1,$2,'Material cut replay')", [tenant, randomUUID()]);
    const employees: Array<{ id: string; token: string }> = [];
    for (let index = 0; index < 4; index++) {
      const id = randomUUID(), email = id + "@material-cut.example.test";
      await env.admin.query(`INSERT INTO finnor_os.users(id,tenant_id,email,role,status,display_name)
        VALUES($1,$2,$3,'owner','active',$4)`, [id, tenant, email, `Reviewer ${index + 1}`]);
      http.register(id, email);
      employees.push({ id, token: await http.login(id) });
    }
    await configureTenantVertical({ tenantId: tenant, verticalKey: "private_equity", expectedVersion: 0,
      createdBy: employees[0]!.id, sourceSystem: "material-cut:disposable" });
    const denialRole = (await env.admin.query(`INSERT INTO finnor_os.employee_roles(tenant_id,key,name)
      VALUES($1,'material_cut_training_stop','Replay training stop') RETURNING id`, [tenant])).rows[0].id;
    await env.admin.query(`INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,effect)
      VALUES($1,$2,'action:grant_learning_rights','deny'),($1,$2,'action:compile_learned_policy','deny')`, [tenant, denialRole]);
    const permissionIds: string[] = [];
    for (const employee of employees) {
      const assignment = (await env.admin.query(`INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,active)
        VALUES($1,$2,$3,false) RETURNING id`, [tenant, employee.id, denialRole])).rows[0];
      permissionIds.push(String(assignment.id));
    }
    const validUntil = new Date(Date.now() + 28 * 60_000).toISOString();
    const bindings = [];
    const scopes: Scope[] = [];
    for (const [index, employee] of employees.entries()) {
      const company = randomUUID();
      await env.admin.query("INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind) VALUES($1,$2,$3,$3,'other')",
        [company, tenant, `material-company-${index}`]);
      const ctx: PeMutationContext = { auth: { tenantId: tenant, userId: employee.id, employeeId: employee.id, role: "owner" } };
      const deal = await createDeal(ctx, { targetOrganizationId: company, name: `Material deal ${index}`, dealLeadEmployeeId: employee.id,
        signedLoiAt: new Date(), targetClosingAt: new Date(Date.now() + 86_400_000) });
      const root = { entityType: "pe_deal" as const, entityId: String(deal.row.id) };
      const org = { entityType: "external_organization" as const, entityId: company };
      const workstream = await createWorkstream(ctx, { dealId: root.entityId, kind: "technology", name: "Evidence verification",
        owner: { partyType: "employee", partyId: employee.id } });
      const investmentCase = await createInvestmentCase(ctx, { dealId: root.entityId, title: "Scoped evidence" });
      const targetIds = [randomUUID(), randomUUID()];
      const teammate = employees[(index + 1) % employees.length]!.id;
      for (const [target, principalId] of targetIds.map((id, at) => [id, at ? teammate : employee.id] as const)) {
        bindings.push({ id: target, tenantId: tenant, rootId: root.entityId, principalIds: [principalId], instanceId: randomUUID(),
          applicationVersion: domain.applicationVersion, role: domain.role, baseUrl: "http://127.0.0.1:1", token: randomBytes(30).toString("base64url"), validUntil });
      }
      const application = accept(await http.api(employee.token, "company-brain", "application-submit", {
        schema: "finnor.x3.application-request.v1", root: org, specification: reconciliation(tenant, company),
        idempotencyKey: `material-application-${index}`, limits: { deadlineMs: 3600000, maxBuilds: 4, maxMutations: 1024 },
      }), 202);
      scopes.push({ root, org, index, owner: employee.id, teammate, targetIds, applicationId: String(application.applicationId),
        applicationWorkId: String(application.workId), workstreamId: String(workstream.row.id), investmentCaseId: String(investmentCase.row.id) });
    }
    const bindingPath = join(privateDir, "provider-bindings.json");
    await writeFile(bindingPath, JSON.stringify({ schema: "finnor.x4.disposable-bindings.v1", targets: bindings }), { mode: 0o600 });
    process.env.FINNOR_X4_BINDINGS = bindingPath;
    const knowledgeCut = new Date(Date.now() - 1000).toISOString();
    type Family = "identification" | "learning";
    const api = (lane: number, operation: string, input: unknown): Promise<Reply> => http.api(employees[lane]!.token, "company-brain", operation, input);

    const consent = (family: Family, lane: number, idempotencyKey: string) => {
      const scope = scopes[lane]!;
      return family === "identification" ? {
        schema: "finnor.x4.experiment-rights.v1", root: scope.root, domain, targetIds: scope.targetIds, actorIds: [scope.owner, scope.teammate],
        purposes: ["EXPERIMENT", "OBSERVE", "REPLICATE", "DERIVE_FINDING", "USE_IN_DECISION"],
        retention: "RETAIN_AUDIT_REVOKE_FUTURE_USE_NO_EFFECT_ROLLBACK", validUntil, idempotencyKey,
      } : {
        schema: "finnor.x5.training-rights.v1", applicationId: scope.applicationId,
        purposes: ["TRAIN_STRUCTURAL_CONTROLLER", "EXECUTE_DERIVED_POLICY"], transfer: "SOURCE_APPLICATION_ONLY",
        failures: "NONPOSITIVE_STRUCTURAL_OBSERVATIONS_ONLY", data: "STRUCTURAL_BOOLEANS_ONLY_NO_TEXT_AMOUNTS_IDENTIFIERS_CREDENTIALS",
        retention: "RETAIN_AUDIT_REVOKE_DERIVED_USE_NO_UNLEARNING_CLAIM", knowledgeCut, validUntil, idempotencyKey,
      };
    };
    const originalConsent = async (family: Family, lane: number, key: string) =>
      String(accept(await api(lane, `${family}-consent`, consent(family, lane, key))).consentId);

    const prepareWork = async (lane: number, key: string) => {
      const work = await receiveWork({ tenantId: tenant, userId: employees[lane]!.id, channel: "console",
        instruction: `Verify evidence for ${key}`, idempotencyKey: `material-work-${key}`, requireExactIntake: true });
      return { workId: work.workId, workInputId: work.workInputId };
    };

    const identificationInput = (lane: number, key: string, consentId: string) => {
      const scope = scopes[lane]!;
      return {
        schema: "finnor.x4.identification-request.v1", root: scope.root, consentId, sourceTargetId: scope.targetIds[0], replicationTargetId: scope.targetIds[1],
        question: { text: "Which permitted export records are visible at the chosen time?", target: "Disposable scoped export service",
          affectedDecision: "Wait for complete independently checked evidence.", requestedClaimClass: "INTERVENTION_IDENTIFIED" },
        decision: { workstreamId: scope.workstreamId, investmentCaseId: scope.investmentCaseId }, domain,
        limits: { deadlineMs: 600000, maxExperiments: 16, maxObservationCalls: 64, maxAnalysisJobs: 16, maxUses: 2 }, idempotencyKey: key,
      };
    };
    const prepareIdentification = async (lane: number, key: string, consentId: string) =>
      accept(await api(lane, "identification-submit", identificationInput(lane, key, consentId)), 202);

    const installApplications = async () => {
      const applications = async () => (await env.admin.query(`SELECT id,status,head_release_id FROM finnor_os.x3_applications
        WHERE tenant_id=$1 ORDER BY id`, [tenant])).rows;
      for (let i = 0; i < scopes.length * 4; i++) {
        const result = await applications();
        assert(result.length === scopes.length && result.every(row => !["FAILED", "CANCELLED"].includes(row.status)), JSON.stringify(result));
        if (result.every(row => row.status === "INSTALLED" && row.head_release_id)) return result;
        await run(process.execPath, ["--import", "tsx", "scripts/x3/worker-once.mts"], { cwd: join(repo, "finnor-os"),
          env: { ...process.env, DATABASE_URL: env.workerUrl }, timeout: 30_000, maxBuffer: 512_000 });
      }
      throw Error("Ordinary application builds did not finish: " + JSON.stringify(await applications()));
    };
    return { ...env, http, tenant, scopes, employees, permissionIds, api, consent, originalConsent, prepareWork, prepareIdentification, identificationInput, installApplications,
      knowledgeCut, validUntil, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export type Fixture = Awaited<ReturnType<typeof createFixture>>;
