import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import pg from "pg";
import { sql } from "drizzle-orm";
import { describe, it, vi } from "vitest";
import { register as registerCjs } from "tsx/cjs/api";
import { browserHttpFixture } from "../../scripts/v2/browser-http-fixture.mjs";
import { createNativeOwnerDatabase } from "../../scripts/s7/native-owner-database.mjs";
import type { CapabilityActor, CapabilityRun } from "../../packages/orchestration/src/capabilities/contracts";
import type { ProviderCheckpoint } from "../../packages/orchestration/src/capabilities/provider-step";

// Replace only the external optimizer adapter. Its checkpoint is still supplied
// by the actual executeCapabilityRun owner reached through the real JobQueue.
// No authentication, authority, quota, claim, deadline or persistence code is mocked.
const adapter = vi.hoisted(() => ({ execute: null as null | ((actor: CapabilityActor, run: CapabilityRun, checkpoint: ProviderCheckpoint) => Promise<Record<string, unknown>>) }));
vi.mock("../../packages/orchestration/src/capabilities/shinka-execution", () => ({
  executeShinka: (actor: CapabilityActor, run: CapabilityRun, checkpoint: ProviderCheckpoint) => {
    if (!adapter.execute) throw new Error("CONTROLLED_CHECKPOINT_ADAPTER_NOT_INSTALLED");
    return adapter.execute(actor, run, checkpoint);
  },
}));

describe("second sorted provider refusal through the signed capability handler", () => {
  it("rolls back a new Modal allocation before refusing exhausted Shinka", async () => {
    const output = resolve(process.env.BUDGET_SECOND_REFUSAL_OUTPUT ?? "verification/budget-ledger/results/second-provider-refusal");
    await mkdir(output, { recursive: true });
    const save = async (name: string, value: unknown) => {
      await mkdir(resolve(output, name, ".."), { recursive: true });
      await writeFile(join(output, name), JSON.stringify(value, null, 2) + "\n");
    };
    const prior = { ...process.env };
    // Vitest's fork owns its own loader. Install the same package CJS transform
    // used by the existing native route fixture before its createRequire calls.
    const unregisterCjs = registerCjs();
    Object.assign(process.env, { NODE_ENV: "test", FINNOR_ENVIRONMENT: "staging", LOG_LEVEL: "silent", FINNOR_CAPABILITY_NATIVE_WORKER_ROLE: "0",
      FINNOR_PROVIDER_BUDGET_DISJOINT_GRANTS: "1", FINNOR_SHINKA_ENABLED: "1", FINNOR_MODAL_ENABLED: "1",
      FINNOR_SHINKA_MAX_RUNS_PER_TENANT_DAY: "1", FINNOR_MODAL_MAX_RUNS_PER_TENANT_DAY: "8" });
    const tenant = randomUUID(), principal = randomUUID(), foreign = randomUUID();
    const queryJournal: Array<Record<string, any>> = [], providerJournal: Array<Record<string, any>> = [];
    const adapterJournal: Array<Record<string, any>> = [], roles: Array<Record<string, unknown>> = [];
    const runCases: Record<string, any> = {};
    let phase = "setup", tap = false;
    let database: Awaited<ReturnType<typeof createNativeOwnerDatabase>> | undefined;
    let http: Awaited<ReturnType<typeof browserHttpFixture>> | undefined;
    let routeDb: any, serverOrigin = "", observedFailure: unknown = null;
    const originalQuery = pg.Client.prototype.query as any;
    // Observe the actual driver result, including writes later rolled back. This
    // instrumentation changes no statement, value, result, or transaction boundary.
    (pg.Client.prototype as any).query = function (...args: any[]) {
      const query = typeof args[0] === "string" ? args[0] : args[0]?.text ?? "";
      const values = Array.isArray(args[1]) ? args[1] : args[0]?.values ?? [];
      const record = tap ? { ordinal: queryJournal.length, phase, backendPid: this.processID, databaseUser: this.user,
        startedAt: new Date().toISOString(), query, values, completedAt: null as string | null, result: null as unknown, error: null as unknown } : null;
      if (record) queryJournal.push(record);
      const complete = (error: unknown, value: any) => {
        if (!record) return;
        record.completedAt = new Date().toISOString(); record.error = error ? String(error) : null;
        if (value) {
          const fields = (value.fields ?? []).map((field: any) => field.name);
          record.result = { command: value.command, rowCount: value.rowCount, fields,
            rows: (value.rows ?? []).map((row: any) => Array.isArray(row) ? Object.fromEntries(fields.map((name: string, index: number) => [name, row[index]])) : row) };
        }
      };
      const callback = typeof args.at(-1) === "function" ? args.at(-1) : null;
      if (callback) args[args.length - 1] = (error: unknown, value: unknown) => { complete(error, value); callback(error, value); };
      try {
        const result = originalQuery.apply(this, args);
        return !callback && result && typeof result.then === "function" ? result.then((value: unknown) => { complete(null, value); return value; },
          (error: unknown) => { complete(error, null); throw error; }) : result;
      } catch (error) { complete(error, null); throw error; }
    };
    const server = createServer(async (request, response) => {
      let raw = ""; for await (const part of request) raw += part;
      const body = raw ? JSON.parse(raw) : null;
      const entry: Record<string, unknown> = { ordinal: providerJournal.length, phase, at: new Date().toISOString(), method: request.method, path: request.url, body };
      providerJournal.push(entry);
      response.setHeader("content-type", "application/json");
      if (request.method === "POST" && request.url === "/controlled-shinka/accept") {
        entry.acceptedRunId = body.runId; entry.acceptedRequestDigest = body.requestDigest;
        entry.response = { status: 200, body: { accepted: true, optimizerRunId: body.runId, requestDigest: body.requestDigest } };
        response.end(JSON.stringify((entry.response as { body: unknown }).body));
      } else { response.writeHead(409); response.end(JSON.stringify({ error: "UNEXPECTED_PROVIDER_REQUEST" })); }
    });
    const tables = ["provider_budget_opening_balances", "provider_budget_dispatches", "provider_budget_reservations", "provider_budget_dispatch_debits",
      "provider_budget_settlements", "provider_budget_grants", "capability_runs", "capability_run_events", "jobs", "job_delivery_attempts", "authority_states", "authority_decisions", "llm_usage_attempts", "llm_calls"] as const;
    type SnapshotTable = typeof tables[number] | "api_rate_limits";
    type SnapshotRows = Record<SnapshotTable, Array<Record<string, any>>>;
    async function snapshot(name: string) {
      assert(database); const previousTap = tap; tap = false;
      try {
        const rows: SnapshotRows = {
          provider_budget_opening_balances: [], provider_budget_dispatches: [], provider_budget_reservations: [],
          provider_budget_dispatch_debits: [], provider_budget_settlements: [], provider_budget_grants: [],
          capability_runs: [], capability_run_events: [], jobs: [], job_delivery_attempts: [], authority_states: [],
          authority_decisions: [], llm_usage_attempts: [], llm_calls: [], api_rate_limits: [],
        };
        for (const table of tables) {
          rows[table] = (await database.admin.query(`SELECT * FROM finnor_os.${table} WHERE tenant_id=$1`, [tenant])).rows;
          await save(`${name}/${table}.json`, rows[table]);
        }
        rows.api_rate_limits = (await database.admin.query("SELECT * FROM finnor_os.api_rate_limits WHERE bucket_key LIKE $1 OR bucket_key LIKE $2 ORDER BY bucket_key,window_started_at",
          [`budget:${tenant}:%`, `budget-reservation:${tenant}:%`])).rows;
        await save(`${name}/api_rate_limits.json`, rows.api_rate_limits);
        await save(`${name}/snapshot.json`, { at: new Date().toISOString(), tenant, phase,
          caps: { shinka: Number(process.env.FINNOR_SHINKA_MAX_RUNS_PER_TENANT_DAY), modal: Number(process.env.FINNOR_MODAL_MAX_RUNS_PER_TENANT_DAY) } });
        return rows;
      } finally { tap = previousTap; }
    }
    async function closePools() {
      await database?.db.closePool();
      if (routeDb && routeDb.closePool !== database?.db.closePool) await routeDb.closePool();
    }
    async function role(connection: any, label: string) {
      const result = await connection.withTenant(tenant, (db: any) => db.execute(sql`SELECT current_user AS role`));
      roles.push({ label, role: result.rows[0]?.role, at: new Date().toISOString() });
      return result.rows[0]?.role;
    }
    async function submit(label: string, source: { documentId: string; versionId: string }) {
      assert(http && database); assert.equal(process.env.AUTH_DEV_BYPASS, "0");
      assert.equal(await role(database.db, `${phase}:signed-intake`), "finnor_app");
      const input = { kind: "shinka_evolve", idempotencyKey: label, problemSet: source, generations: 1, seed: 7, timeoutMs: 60_000 };
      const intake = await http.request("capabilities/runs", input); assert.equal(intake.status, 202, JSON.stringify(intake));
      const runId = String(intake.body.run.id);
      const accepted = (await database.admin.query("SELECT * FROM finnor_os.capability_runs WHERE id=$1", [runId])).rows[0];
      return { runId, jobId: String(accepted.job_id), input, intake, requestDigest: accepted.request_digest,
        originalDeadline: accepted.deadline_at.toISOString(), acceptedDay: new Date(accepted.deadline_at.getTime() - input.timeoutMs).toISOString().slice(0, 10),
        originalAuthorityDecisionId: accepted.authority_decision_id };
    }
    async function work(jobId: string) {
      assert(database); await closePools(); process.env.DATABASE_URL = database.workerUrl;
      try {
        assert.equal(await role(database.db, `${phase}:worker`), "finnor_worker");
        const { JobQueue } = await import("../../apps/worker/src/queue");
        const { runCapabilityProvider } = await import("../../apps/worker/src/handlers/run-capability-provider");
        const queue = new JobQueue(`second-budget:${randomUUID()}`, 30, "HEAVY", { tenantId: tenant, jobId });
        queue.register("run_capability_provider_v1", runCapabilityProvider, database.db.PRODUCTION_JOB_CONTRACTS.run_capability_provider_v1);
        const startedAt = new Date().toISOString(); assert.equal(await queue.tick(), true);
        return { startedAt, completedAt: new Date().toISOString(), jobId };
      } finally { await closePools(); process.env.DATABASE_URL = database.appUrl; }
    }
    try {
      database = await createNativeOwnerDatabase(); routeDb = createRequire(import.meta.url)("@finnor/db");
      const { admin, db } = database;
      await save("database-environment.json", { migrations: database.migrations,
        server: (await admin.query("SELECT version() AS version")).rows,
        roles: (await admin.query("SELECT rolname,rolsuper,rolbypassrls FROM pg_roles WHERE rolname IN ('finnor_app','finnor_worker') ORDER BY rolname")).rows });
      await admin.query("UPDATE finnor_os.compute_plane_cutover SET state='authoritative',accepted_job_epoch=3,minimum_claim_epoch=3,enforce_known_job_types=true,legacy_tenant_writes_allowed=false,activated_release_sha=$1,activated_at=clock_timestamp() WHERE singleton",
        [createHash("sha1").update("controlled-second-provider-refusal").digest("hex")]);
      await admin.query("SET app.test_vertical_mode='explicit'");
      await admin.query("INSERT INTO finnor_os.tenants(id,name) VALUES($1,'Second provider refusal fixture')", [tenant]);
      await admin.query("SELECT finnor_os.ensure_legacy_authority($1)", [tenant]);
      for (const id of [principal, foreign]) {
        await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role,status) VALUES($1,$2,$3,'owner','active')", [id, tenant, `${id}@second-budget.invalid`]);
        await admin.query("INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope) SELECT $1,$2,id,'{\"kind\":\"tenant\"}'::jsonb FROM finnor_os.employee_roles WHERE tenant_id=$1 AND key='owner' ON CONFLICT DO NOTHING", [tenant, id]);
      }
      await db.configureTenantVertical({ tenantId: tenant, verticalKey: "private_equity", expectedVersion: 0, createdBy: principal, sourceSystem: "verification:second-provider-refusal" });
      const { createDocument, appendDocumentVersion } = await import("../../packages/data-platform/src/index");
      const source = await db.withTenant(tenant, async connection => {
        const document = await createDocument(connection, { tenantId: tenant, kind: "evaluation_dataset", title: "Controlled checkpoint source.json", provenance: { sourceSystem: "budget-checkpoint-fixture", createdBy: principal } });
        const version = await appendDocumentVersion(connection, { tenantId: tenant, documentId: document.documentId,
          bytes: Buffer.from(JSON.stringify({ qualification: "CONTROLLED_CHECKPOINT_ADAPTER_NO_OPTIMIZER_EXECUTION" })), mediaType: "application/json", format: "unknown", origin: "manual_upload", actor: principal });
        return { documentId: document.documentId, versionId: version.id };
      }, principal);
      http = await browserHttpFixture(admin, tenant, principal, foreign);
      await new Promise<void>((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", done); });
      const address = server.address(); assert(address && typeof address !== "string"); serverOrigin = `http://127.0.0.1:${address.port}`;
      adapter.execute = async (actor, run, checkpoint) => {
        assert.equal(actor.tenantId, tenant); assert.equal(actor.userId, principal);
        assert(Date.now() < Date.parse(run.deadlineAt), "The controlled adapter uses the original accepted deadline");
        const state = phase === "seed" ? { provider: "shinka", phase: "dispatching", optimizerRunId: run.id, sandboxes: [] }
          : { provider: "shinka", phase: "dispatching", optimizerRunId: run.id,
            sandboxes: [{ physicalId: `controlled-child:${run.id}`, state: { provider: "modal", phase: "dispatching", stage: "creating" } }] };
        const entry: Record<string, any> = { phase, at: new Date().toISOString(), runId: run.id, tenantId: actor.tenantId, principalId: actor.userId,
          requestDigest: run.requestDigest, originalDeadline: run.deadlineAt, state, checkpointCommitted: false, providerEntered: false,
          caps: { shinka: Number(process.env.FINNOR_SHINKA_MAX_RUNS_PER_TENANT_DAY), modal: Number(process.env.FINNOR_MODAL_MAX_RUNS_PER_TENANT_DAY) } };
        assert.deepEqual(entry.caps, { shinka: 1, modal: 8 });
        adapterJournal.push(entry);
        try { await checkpoint(state, "PROVIDER_DISPATCH"); entry.checkpointCommitted = true; }
        catch (error) { entry.refusalCode = error instanceof Error ? error.message : String(error); entry.refusedAt = new Date().toISOString(); throw error; }
        entry.providerEntered = true;
        const response = await fetch(`${serverOrigin}/controlled-shinka/accept`, { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ runId: run.id, requestDigest: run.requestDigest, originalDeadline: run.deadlineAt }), signal: AbortSignal.timeout(Math.max(1, Date.parse(run.deadlineAt) - Date.now())) });
        assert.equal(response.status, 200); const accepted = await response.json(); entry.acceptance = accepted;
        await checkpoint({ provider: "shinka", phase: "accepted", optimizerRunId: accepted.optimizerRunId, sandboxes: [] }, "PROVIDER_ACCEPTED");
        return { qualification: "CONTROLLED_CHECKPOINT_ADAPTER_NO_OPTIMIZER_EXECUTION", accepted };
      };
      await snapshot("before-seed");
      phase = "seed"; tap = true;
      runCases.seed = await submit("consume-second-budget-through-handler", source);
      runCases.seed.worker = await work(runCases.seed.jobId);
      runCases.seed.readback = await http.read(`capabilities/runs/${runCases.seed.runId}`);
      assert.equal(runCases.seed.readback.body.run.status, "SUCCEEDED", JSON.stringify(runCases.seed.readback));
      const seed = await snapshot("after-seed");
      assert.equal(seed.provider_budget_reservations.length, 1);
      const priorDebit = seed.provider_budget_reservations[0]; assert(priorDebit);
      assert.equal(priorDebit.provider, "shinka"); assert.equal(priorDebit.state, "settled"); assert.equal(providerJournal.length, 1);
      phase = "refusal";
      runCases.refusal = await submit("refuse-second-sorted-budget-through-handler", source);
      assert.equal(runCases.refusal.acceptedDay, runCases.seed.acceptedDay, "The finite proof must fit one UTC quota day; rerun if it crosses midnight");
      runCases.refusal.worker = await work(runCases.refusal.jobId);
      runCases.refusal.readback = await http.read(`capabilities/runs/${runCases.refusal.runId}`);
      assert.equal(runCases.refusal.readback.body.run.status, "FAILED", JSON.stringify(runCases.refusal.readback));
      assert.equal(runCases.refusal.readback.body.run.failureCode, "PROVIDER_DAILY_SUBMISSION_LIMIT");
      const after = await snapshot("after-refusal");
      for (const table of ["provider_budget_opening_balances", "provider_budget_dispatches", "provider_budget_reservations", "provider_budget_dispatch_debits", "provider_budget_settlements", "provider_budget_grants", "api_rate_limits"] as const)
        assert.deepEqual(after[table], seed[table], `All earlier consumption and quota rows must survive unchanged: ${table}`);
      assert.equal(providerJournal.length, 1, "The refused dispatch must not reach the provider");
      assert.equal(adapterJournal.length, 2);
      const refusedAdapter = adapterJournal[1]; assert(refusedAdapter, "The denied run must have an actual adapter observation");
      assert.equal(refusedAdapter.checkpointCommitted, false); assert.equal(refusedAdapter.providerEntered, false);
      const refusalQueries = queryJournal.filter(row => row.phase === "refusal");
      const dispatch = refusalQueries.find(row => /INSERT INTO finnor_os\.provider_budget_dispatches\s/.test(row.query)); assert(dispatch?.result?.rowCount === 1);
      const debit = refusalQueries.find(row => /INSERT INTO finnor_os\.provider_budget_reservations\s/.test(row.query));
      assert.equal(debit?.result?.rowCount, 1); assert.equal(debit.result.rows[0].provider, "modal");
      const grants = refusalQueries.find(row => /INSERT INTO finnor_os\.provider_budget_grants\(/.test(row.query)); assert.equal(grants?.result?.rowCount, 8);
      const rollback = refusalQueries.find(row => /^ROLLBACK TO SAVEPOINT provider_budget_dispatch\s*$/.test(row.query)); assert(rollback && rollback.ordinal > debit.ordinal);
      const requested = JSON.parse(dispatch.values.at(-1)).requestedBudgets;
      assert.deepEqual(requested.map((budget: any) => budget.provider), ["modal", "shinka"]);
      assert.deepEqual(requested.map((budget: any) => budget.cap), [8, 1]);
      for (const entry of Object.values(runCases)) {
        const stored = after.capability_runs.find(row => row.id === entry.runId);
        assert(stored, "The accepted run must remain in the closing owner snapshot");
        assert.equal(stored.deadline_at.toISOString(), entry.originalDeadline); assert.equal(stored.request_digest, entry.requestDigest);
        assert.equal(stored.authority_decision_id, entry.originalAuthorityDecisionId);
        assert.equal(after.job_delivery_attempts.filter(row => row.job_id === entry.jobId).length, 1);
      }
      assert.equal((await http.request("capabilities/runs", runCases.refusal.input, "invalid")).status, 401);
      assert.equal((await http.read(`capabilities/runs/${runCases.seed.runId}`, "other")).status, 404);
      assert(queryJournal.every(row => row.completedAt), "Every observed database call must have a completion or error receipt");
      await save("result.json", { status: "PASS", qualification: "CONTROLLED_ADAPTER_REAL_SIGNED_ROUTE_QUEUE_AND_FENCED_CHECKPOINT",
        sortedBudgets: ["modal", "shinka"], constantCaps: { shinka: 1, modal: 8 }, admittedProviderAttempts: 1, refusedDispatchAdmissions: 1,
        providerPosts: 1, refusedRunProviderPosts: 0, settledDebits: 1, unresolvedDebits: 0, freeGrantCapacity: 0, retries: 0,
        money: null, tokens: null, nativeOptimizerExecuted: false, actualGuestExecution: false });
    } catch (error) {
      observedFailure = error; await save("failure.json", { message: String(error), stack: error instanceof Error ? error.stack : null });
      await save("result.json", { status: "FAIL", error: String(error) });
      throw error;
    } finally {
      tap = false; adapter.execute = null;
      if (observedFailure && database) await snapshot("failed-final").catch(() => undefined);
      await save("query-journal.json", queryJournal); await save("provider-journal.json", providerJournal); await save("adapter-journal.json", adapterJournal);
      await save("run-cases.json", runCases); await save("role-evidence.json", roles); await save("auth-observed.json", http?.observed ?? null);
      await save("environment.json", { node: process.version, constantCaps: { shinka: 1, modal: 8 }, disjointGrants: true,
        authDevBypassAtClose: process.env.AUTH_DEV_BYPASS, tenant, principal, fixtureOnly: true, failed: observedFailure !== null });
      (pg.Client.prototype as any).query = originalQuery;
      await http?.close(); if (server.listening) { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
      await closePools(); await database?.stop();
      unregisterCjs();
      for (const key of Object.keys(process.env)) if (!(key in prior)) delete process.env[key];
      Object.assign(process.env, prior);
    }
  }, 180_000);
});
