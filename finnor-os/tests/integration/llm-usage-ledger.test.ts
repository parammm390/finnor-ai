import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { closePool, DatabaseExecutionDeadlineError, getPool, withDatabaseExecutionDeadline, withTenantClientTransaction } from "@finnor/db";
import { migrate } from "../../packages/db/migrate";
import { CompositeProvider, LLMBudgetDeferredError, LLMBudgetUnknownUsageError, MistralProvider,
  registerProvider, resolveProvider, type LLMProvider } from "../../packages/tools/src/llm";
import { readLlmAdmission, reserveLlmAttempt, settleLlmAttempt } from "../../packages/tools/src/llm-usage-ledger";

const adminUrl = process.env.LEDGER_TEST_ADMIN_DATABASE_URL ?? process.env.DATABASE_URL;
const admin = new pg.Client({ connectionString: adminUrl, connectionTimeoutMillis: 2000 });
const available = adminUrl ? await admin.connect().then(() => true, () => false) : false;
const cleanups: Array<() => Promise<void>> = [];

async function tenant() {
  const id = randomUUID();
  await admin.query("INSERT INTO finnor_os.tenants(id,name) VALUES($1,'LLM accounting qualification')", [id]);
  return id;
}
async function rows(tenantId: string, table: string) {
  if (!["llm_usage_attempts", "llm_usage_settlements", "llm_invocation_runs", "llm_calls", "llm_usage_daily"].includes(table)) throw new Error("Test table not allowed");
  return withTenantClientTransaction(tenantId, {}, async client => (await client.query(`SELECT * FROM finnor_os.${table} WHERE tenant_id=$1`, [tenantId])).rows);
}
async function cap(tenantId: string, value: number) {
  await admin.query(`INSERT INTO finnor_os.tenant_llm_budgets(tenant_id,daily_token_budget,soft_limit_percent)
    VALUES($1,$2,80) ON CONFLICT(tenant_id) DO UPDATE SET daily_token_budget=EXCLUDED.daily_token_budget`, [tenantId, value]);
}
async function server(handler: (body: Record<string, unknown>, res: ServerResponse, request: IncomingMessage) => Promise<void> | void) {
  const instance = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks).toString("utf8");
      await handler(body ? JSON.parse(body) : {}, res, req);
    } catch (error) { res.writeHead(500); res.end(String(error)); }
  });
  await new Promise<void>(resolve => instance.listen(0, "127.0.0.1", resolve));
  const address = instance.address(); if (!address || typeof address === "string") throw new Error("No fixture port");
  cleanups.push(async () => { instance.closeAllConnections(); await new Promise<void>(resolve => instance.close(() => resolve())); });
  return `http://127.0.0.1:${address.port}/v1`;
}
function reply(res: ServerResponse, input: number | null = 2, output: number | null = 1, requestId: string = randomUUID()) {
  res.setHeader("content-type", "application/json"); res.setHeader("x-request-id", requestId);
  res.end(JSON.stringify({ model: "fixture-model", choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: input, completion_tokens: output } }));
}
function native(baseUrl: string) {
  const name = "ledger-native-" + randomUUID();
  registerProvider(name, () => new MistralProvider("fixture-not-a-real-key", "fixture-model", baseUrl));
  return resolveProvider(name);
}
const opts = (tenantId: string) => ({ tenantId, system: "fixture", user: "fixture", deadlineMs: 10_000 });
async function reserve(tenantId: string, acceptedAt = new Date()) {
  const admission = await readLlmAdmission(tenantId, acceptedAt), id = randomUUID(), callId = randomUUID();
  await reserveLlmAttempt({ id, callId, tenantId, ordinal: 1, admission, urgent: false,
    purpose: "answer", provider: "fixture", model: "fixture-model", boundary: "NATIVE_TRANSPORT" });
  return { id, callId, admission };
}

describe.skipIf(!available)("LLM indexed accounting through native and compatibility handlers", () => {
  beforeAll(async () => {
    await migrate(adminUrl!);
    if (process.env.LEDGER_TEST_ADMIN_DATABASE_URL) {
      const result = await withTenantClientTransaction(randomUUID(), {}, client => client.query("SELECT current_user"));
      expect(result.rows[0]?.current_user).toBe("finnor_app");
    }
  }, 60_000);
  afterAll(async () => { for (const cleanup of cleanups) await cleanup(); await closePool(); await admin.end(); });

  it("keeps prepared tenant/user contexts isolated on reused app-role connections across commit and rollback", async () => {
    const first = await tenant(), second = await tenant(), foreign = await tenant();
    const firstUser = randomUUID(), secondUser = randomUUID();
    await cap(first, 17); await cap(second, 29);
    const contextSql = `SELECT pg_backend_pid() AS pid,current_user AS role,
      nullif(current_setting('app.tenant_id',true),'') AS tenant_id,
      nullif(current_setting('app.user_id',true),'') AS user_id,
      current_setting('search_path') AS search_path,current_setting('statement_timeout') AS statement_timeout,
      current_setting('plan_cache_mode') AS plan_cache_mode,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user`;
    const unscoped = async () => {
      const client = await getPool().connect();
      try { return (await client.query(contextSql)).rows[0]; } finally { client.release(); }
    };
    const baseline = await unscoped();
    expect(baseline).toMatchObject({ role: "finnor_app", tenant_id: null, user_id: null, rolsuper: false, rolbypassrls: false });
    for (const input of [
      { tenant: first, user: firstUser, mode: "batched-prepared" as const },
      { tenant: second, user: secondUser, mode: "batched-prepared" as const },
      { tenant: first, user: undefined, mode: "batched-prepared" as const },
      { tenant: second, user: secondUser, mode: undefined },
    ]) {
      await withTenantClientTransaction(input.tenant, { contextMode: input.mode, userId: input.user,
        ...(input.mode ? { planCacheMode: "force_generic_plan" as const } : {}) }, async client => {
        const state = (await client.query(contextSql)).rows[0];
        expect(state).toMatchObject({ pid: baseline.pid, role: "finnor_app", tenant_id: input.tenant,
          user_id: input.user ?? null, search_path: "finnor_os, public", statement_timeout: "10s",
          plan_cache_mode: input.mode ? "force_generic_plan" : baseline.plan_cache_mode, rolsuper: false, rolbypassrls: false });
        // No tenant predicate: actual RLS must select only this transaction's row.
        const visible = await client.query("SELECT tenant_id FROM finnor_os.tenant_llm_budgets");
        expect(visible.rows).toEqual([{ tenant_id: input.tenant }]);
      });
      expect(await unscoped()).toEqual(baseline);
    }
    await expect(withTenantClientTransaction(first, { contextMode: "batched-prepared", planCacheMode: "force_generic_plan", userId: firstUser }, async client => {
      expect((await client.query(contextSql)).rows[0]).toMatchObject({ pid: baseline.pid, tenant_id: first, user_id: firstUser });
      await client.query("UPDATE finnor_os.tenant_llm_budgets SET daily_token_budget=41 WHERE tenant_id=$1", [first]);
      throw new Error("fixture rollback after prepared context");
    })).rejects.toThrow("fixture rollback after prepared context");
    expect(await unscoped()).toEqual(baseline);
    expect((await admin.query("SELECT daily_token_budget FROM finnor_os.tenant_llm_budgets WHERE tenant_id=$1", [first])).rows[0].daily_token_budget).toBe(17);
    await expect(withTenantClientTransaction(first, { contextMode: "batched-prepared", planCacheMode: "force_generic_plan", userId: firstUser }, client =>
      client.query("INSERT INTO finnor_os.tenant_llm_budgets(tenant_id,daily_token_budget) VALUES($1,11)", [foreign])))
      .rejects.toMatchObject({ code: "42501" });
    expect(await unscoped()).toEqual(baseline);
    expect((await admin.query("SELECT tenant_id FROM finnor_os.tenant_llm_budgets WHERE tenant_id=$1", [foreign])).rows).toEqual([]);
  });

  it("keeps the real database deadline armed through prepared context setup", async () => {
    const id = await tenant(); let backend: number | undefined;
    const deadline = performance.now() + 250;
    await expect(withDatabaseExecutionDeadline(deadline, () => withTenantClientTransaction(id, { contextMode: "batched-prepared", planCacheMode: "force_generic_plan" }, async client => {
      const state = (await client.query("SELECT pg_backend_pid() AS pid,current_setting('statement_timeout') AS timeout")).rows[0];
      backend = state.pid;
      // PostgreSQL reports a sub-second statement timeout in milliseconds.
      expect(state.timeout).toMatch(/^\d+ms$/);
      expect(Number.parseInt(state.timeout, 10)).toBeGreaterThan(0);
      expect(Number.parseInt(state.timeout, 10)).toBeLessThanOrEqual(250);
      await client.query("SELECT pg_sleep(2)");
    }))).rejects.toBeInstanceOf(DatabaseExecutionDeadlineError);
    expect(backend).toBeDefined();
    const active = await admin.query("SELECT pid FROM pg_stat_activity WHERE pid=$1 AND state='active' AND query LIKE '%pg_sleep(2)%'", [backend]);
    expect(active.rows).toEqual([]);
    await expect(readLlmAdmission(id)).resolves.toMatchObject({ cap: null, used: 0, unknown: 0 });
  });

  it("reuses actual point-query plans while rereading changed tenant/day caps before native dispatch", async () => {
    const first = await tenant(), second = await tenant(); await cap(first, 0); await cap(second, 10);
    const prepared = async () => {
      const client = await getPool().connect();
      try {
        const state = (await client.query("SELECT pg_backend_pid() AS pid,current_setting('plan_cache_mode') AS mode")).rows[0];
        const plans = (await client.query("SELECT name,generic_plans,custom_plans FROM pg_prepared_statements WHERE name IN ('llm-admission-v1','llm-attempt-reserve-v1') ORDER BY name")).rows;
        return { ...state, plans };
      } finally { client.release(); }
    };
    const before = await prepared(); let requests = 0;
    const provider = native(await server((_body, res) => { requests++; reply(res); }));
    await expect(provider.complete(opts(first))).rejects.toBeInstanceOf(LLMBudgetDeferredError);
    await expect(provider.complete(opts(second))).resolves.toBe("ok");
    await expect(provider.complete({ ...opts(first), urgent: true })).resolves.toBe("ok");
    const prior = new Date(Date.now() - 86_400_000);
    expect(await readLlmAdmission(first, prior)).toMatchObject({ cap: 0, used: 0, unknown: 0 });
    expect(await readLlmAdmission(first)).toMatchObject({ cap: 0, used: 3, unknown: 0 });
    expect(await readLlmAdmission(second)).toMatchObject({ cap: 10, used: 3, unknown: 0 });
    await cap(first, 10); await cap(second, 0);
    await expect(provider.complete(opts(first))).resolves.toBe("ok");
    await expect(provider.complete(opts(second))).rejects.toBeInstanceOf(LLMBudgetDeferredError);
    expect(requests).toBe(3);
    expect(await readLlmAdmission(first)).toMatchObject({ cap: 10, used: 6, unknown: 0 });
    expect(await readLlmAdmission(second)).toMatchObject({ cap: 0, used: 3, unknown: 0 });
    const after = await prepared(); expect(after.pid).toBe(before.pid); expect(after.mode).toBe(before.mode);
    for (const name of ["llm-admission-v1", "llm-attempt-reserve-v1"]) {
      const initial = before.plans.find((row: Record<string, unknown>) => row.name === name);
      const final = after.plans.find((row: Record<string, unknown>) => row.name === name);
      expect(final).toBeDefined();
      expect(Number(final.generic_plans) - Number(initial?.generic_plans ?? 0)).toBeGreaterThanOrEqual(name === "llm-admission-v1" ? 10 : 3);
      expect(Number(final.custom_plans)).toBe(Number(initial?.custom_plans ?? 0));
    }
    if (process.env.LEDGER_TEST_EVIDENCE_DIR) {
      await mkdir(process.env.LEDGER_TEST_EVIDENCE_DIR, { recursive: true });
      await writeFile(join(process.env.LEDGER_TEST_EVIDENCE_DIR, "prepared-plan-counters.json"), JSON.stringify({
        qualification: "ACTUAL_APP_ROLE_CONNECTION_PREPARED_PLAN_COUNTS_NO_PERFORMANCE_CLAIM", before, after,
        actualNativeDispatches: requests, changedCapsWereObserved: true,
      }, null, 2) + "\n");
    }
  });

  it("maintains exact completed-only projection across legacy insert, update and delete", async () => {
    const id = await tenant(); await cap(id, 100);
    const first = randomUUID(), second = randomUUID();
    await admin.query(`INSERT INTO finnor_os.llm_calls(id,tenant_id,purpose,provider,model,status,input_tokens,output_tokens)
      VALUES($1,$3,'answer','fixture','model','completed',5,7),($2,$3,'answer','fixture','model','completed',NULL,NULL)`, [first, second, id]);
    expect(await readLlmAdmission(id)).toMatchObject({ used: 12, unknown: 1, cap: 100 });
    await admin.query("UPDATE finnor_os.llm_calls SET input_tokens=3,output_tokens=4 WHERE id=$1", [second]);
    expect(await readLlmAdmission(id)).toMatchObject({ used: 19, unknown: 0 });
    await admin.query("UPDATE finnor_os.llm_calls SET status='failed' WHERE id=$1", [first]);
    expect(await readLlmAdmission(id)).toMatchObject({ used: 7, unknown: 0 });
    await admin.query("DELETE FROM finnor_os.llm_calls WHERE id=$1", [second]);
    expect(await readLlmAdmission(id)).toMatchObject({ used: 0, unknown: 0 });
  });

  it("keeps the zero-cap refusal and urgency bypass without a reservation for refused work", async () => {
    const id = await tenant(); await cap(id, 0); let requests = 0;
    const provider = native(await server((_body, res) => { requests++; reply(res); }));
    await expect(provider.complete(opts(id))).rejects.toBeInstanceOf(LLMBudgetDeferredError);
    expect(requests).toBe(0); expect(await rows(id, "llm_usage_attempts")).toHaveLength(0);
    expect(await rows(id, "llm_invocation_runs")).toHaveLength(0);
    await expect(provider.complete({ ...opts(id), urgent: true })).resolves.toBe("ok");
    expect(requests).toBe(1);
    expect((await rows(id, "llm_usage_attempts"))[0]).toMatchObject({ urgent: true, applicable_token_cap: "0", disposition: "COMPLETED", money_usd: null });
  });

  it("keeps unknown completed usage blocking nonurgent work only when a budget exists", async () => {
    const id = await tenant(); let requests = 0;
    const provider = native(await server((_body, res) => { requests++; reply(res, null, null); }));
    await provider.complete(opts(id));
    await provider.complete(opts(id));
    expect(requests).toBe(2);
    await cap(id, 1000);
    await expect(provider.complete(opts(id))).rejects.toBeInstanceOf(LLMBudgetUnknownUsageError);
    expect(requests).toBe(2);
    await provider.complete({ ...opts(id), urgent: true }); expect(requests).toBe(3);
  });

  it("persists the exact attempt before accepted HTTP I/O and retains unknown money", async () => {
    const id = await tenant(); await cap(id, 99);
    let accepted!: () => void, release!: () => void;
    const observed = new Promise<void>(resolve => { accepted = resolve; });
    const delayed = new Promise<void>(resolve => { release = resolve; });
    const provider = native(await server(async (_body, res) => { accepted(); await delayed; reply(res, 8, 3, "delayed-provider-request"); }));
    const complete = provider.complete(opts(id)); await observed;
    const [held] = await rows(id, "llm_usage_attempts");
    expect(held).toMatchObject({ disposition: "RESERVED", applicable_token_cap: "99", input_tokens: null, output_tokens: null, money_usd: null });
    expect(held.run_id).toBe(held.call_id); expect(held.invocation_run_id).toBe(held.call_id);
    release(); await expect(complete).resolves.toBe("ok");
    const [settled] = await rows(id, "llm_usage_attempts");
    expect(settled).toMatchObject({ id: held.id, disposition: "COMPLETED", input_tokens: "8", output_tokens: "3", money_usd: null, provider_request_id: "delayed-provider-request" });
    expect(await readLlmAdmission(id)).toMatchObject({ used: 11, unknown: 0 });
  });

  it("records every native fallback attempt and excludes failed attempts from the legacy completed gate", async () => {
    const id = await tenant(); await cap(id, 100);
    const failUrl = await server((_body, res) => { res.writeHead(503); res.end("fixture unavailable"); });
    const okUrl = await server((_body, res) => reply(res, 4, 2));
    const name = "ledger-fallback-" + randomUUID();
    registerProvider(name, () => new CompositeProvider([
      new MistralProvider("fixture-key", "failure-model", failUrl), new MistralProvider("fixture-key", "fixture-model", okUrl),
    ]));
    await expect(resolveProvider(name).complete(opts(id))).resolves.toBe("ok");
    const attempts = await rows(id, "llm_usage_attempts"); expect(attempts).toHaveLength(2);
    expect(attempts.find(row => row.model === "failure-model")).toMatchObject({ disposition: "UNKNOWN", input_tokens: null, money_usd: null });
    expect(attempts.find(row => row.model === "fixture-model")).toMatchObject({ disposition: "COMPLETED", input_tokens: "4", output_tokens: "2" });
    expect(await rows(id, "llm_calls")).toHaveLength(1);
    expect(await readLlmAdmission(id)).toMatchObject({ used: 6, unknown: 0 });
  });

  it("uses own native response usage under overlapping calls", async () => {
    const id = await tenant(); await cap(id, 1000);
    const provider = native(await server((body, res) => {
      const user = (body.messages as Array<{ content: string }>)[1]!.content;
      reply(res, user === "one" ? 7 : 19, user === "one" ? 3 : 5, user);
    }));
    await Promise.all([provider.complete({ ...opts(id), user: "one" }), provider.complete({ ...opts(id), user: "two" })]);
    const attempts = await rows(id, "llm_usage_attempts"); expect(attempts).toHaveLength(2);
    expect(attempts.find(row => row.provider_request_id === "one")).toMatchObject({ input_tokens: "7", output_tokens: "3" });
    expect(attempts.find(row => row.provider_request_id === "two")).toMatchObject({ input_tokens: "19", output_tokens: "5" });
    expect(await readLlmAdmission(id)).toMatchObject({ used: 34, unknown: 0 });
  });

  it("keeps shared custom-adapter usage unknown when calls overlap", async () => {
    const id = await tenant(); let release!: () => void, both!: () => void, count = 0;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { both = resolve; });
    const custom: LLMProvider = { name: "overlapping-custom", async complete(input) {
      expect(input.accounting).toBeUndefined(); if (++count === 2) both(); await wait;
      custom.lastUsage = { model: "custom-model", inputTokens: input.user === "one" ? 10 : 30, outputTokens: 1 }; return "ok";
    } };
    const name = "custom-overlap-" + randomUUID(); registerProvider(name, () => custom); const provider = resolveProvider(name);
    const first = provider.complete({ ...opts(id), user: "one" }), second = provider.complete({ ...opts(id), user: "two" });
    await entered; release(); await Promise.all([first, second]);
    const attempts = await rows(id, "llm_usage_attempts"); expect(attempts).toHaveLength(2);
    for (const attempt of attempts) expect(attempt).toMatchObject({ boundary: "CUSTOM_ADAPTER_DELIVERY_UNKNOWN", input_tokens: null, output_tokens: null, money_usd: null });
    expect((await rows(id, "llm_usage_daily"))[0]).toMatchObject({ completed_tokens: "0", completed_unknown: "2" });
  });

  it("settles identical evidence once and rejects changed known quantities", async () => {
    const id = await tenant(), attempt = await reserve(id);
    const evidence = { key: "provider-request-1", disposition: "COMPLETED" as const, inputTokens: 9, outputTokens: 2,
      moneyUsd: null, providerRequestId: "provider-request-1", evidence: { source: "fixture-provider" } };
    await Promise.all([settleLlmAttempt(id, attempt.id, evidence), settleLlmAttempt(id, attempt.id, evidence)]);
    expect(await rows(id, "llm_usage_settlements")).toHaveLength(1);
    await expect(settleLlmAttempt(id, attempt.id, { ...evidence, inputTokens: 90 })).rejects.toThrow("IDEMPOTENCY_CONFLICT");
    await expect(settleLlmAttempt(id, attempt.id, { ...evidence, key: "conflicting-late-evidence", inputTokens: 90 })).rejects.toThrow("EVIDENCE_CONFLICT");
    expect((await rows(id, "llm_usage_attempts"))[0]).toMatchObject({ input_tokens: "9", output_tokens: "2", money_usd: null });
  });

  it("does not dispatch again when persistence fails after a successful provider response", async () => {
    const id = await tenant(); let requests = 0;
    const provider = native(await server((_body, res) => { requests++; reply(res, 6, 2, "accepted-before-settlement-failure"); }));
    await admin.query("REVOKE INSERT ON finnor_os.llm_usage_settlements FROM finnor_app");
    try { await expect(provider.complete(opts(id))).resolves.toBe("ok"); }
    finally { await admin.query("GRANT INSERT ON finnor_os.llm_usage_settlements TO finnor_app"); }
    expect(requests).toBe(1);
    const [held] = await rows(id, "llm_usage_attempts");
    expect(held).toMatchObject({ disposition: "RESERVED", input_tokens: null, output_tokens: null, money_usd: null });
    const [logical] = await rows(id, "llm_calls");
    expect(logical).toMatchObject({ status: "completed", input_tokens: 6, output_tokens: 2 });
    expect(logical.detail).toMatchObject({ accountingAttemptId: held.id, settlementPending: true });
    await settleLlmAttempt(id, held.id, { key: "provider-readback", disposition: "COMPLETED", inputTokens: 6, outputTokens: 2,
      providerRequestId: "accepted-before-settlement-failure", evidence: { source: "independent-fixture-provider-receipt" } });
    expect((await rows(id, "llm_usage_attempts"))[0]).toMatchObject({ disposition: "COMPLETED", input_tokens: "6", output_tokens: "2", money_usd: null });
    expect(requests).toBe(1); expect(await rows(id, "llm_calls")).toHaveLength(1);
  });

  it("records zero only for a witnessed local no-send disposition", async () => {
    const id = await tenant(); let requests = 0;
    const custom: LLMProvider = { name: "cancelled-custom", async complete() { requests++; return "wrong"; } };
    const name = "cancelled-custom-" + randomUUID(); registerProvider(name, () => custom);
    const controller = new AbortController(); controller.abort(new Error("fixture cancelled before dispatch"));
    await expect(resolveProvider(name).complete({ ...opts(id), signal: controller.signal })).rejects.toThrow("fixture cancelled before dispatch");
    expect(requests).toBe(0);
    expect((await rows(id, "llm_usage_attempts"))[0]).toMatchObject({ disposition: "NOT_SENT", input_tokens: "0", output_tokens: "0", money_usd: "0.000000000000" });
    const ambiguous = await reserve(id);
    await expect(settleLlmAttempt(id, ambiguous.id, { key: "unproven-refund", disposition: "NOT_SENT", inputTokens: 0, outputTokens: 0,
      moneyUsd: "0", evidence: { transportEntered: true } })).rejects.toThrow("NOT_SENT_PROOF_REQUIRED");
    expect((await rows(id, "llm_usage_attempts")).find(row => row.id === ambiguous.id)).toMatchObject({ disposition: "RESERVED", money_usd: null });
  });

  it.each([false, true])("keeps the routed completion-day unknown gate across UTC rollover (settlement fallback=%s)", async fallback => {
    const id = await tenant(); await cap(id, 50); let requests = 0;
    const RealDate = Date, completionDay = new RealDate().toISOString().slice(0, 10);
    const acceptedAt = new RealDate(new RealDate(`${completionDay}T00:00:00.000Z`).getTime() - 1);
    const acceptedDay = acceptedAt.toISOString().slice(0, 10), deadlineAt = RealDate.now() + 10_000;
    const variant = fallback ? "settlement-fallback" : "normal", unknownRequestId = `rollover-${variant}-1`;
    const providerJournal: Array<Record<string, any>> = [], handlerJournal: Array<Record<string, unknown>> = [];
    const snapshots: Array<Record<string, unknown>> = [];
    const observedTables = ["tenant_llm_budgets", "llm_invocation_runs", "llm_usage_attempts", "llm_usage_settlements", "llm_calls", "llm_usage_daily"];
    const mark = (event: string, detail: Record<string, unknown> = {}) => handlerJournal.push({ ordinal: handlerJournal.length,
      event, at: new RealDate().toISOString(), ...detail });
    const snapshot = async (stage: string) => {
      snapshots.push(await withTenantClientTransaction(id, {}, async client => {
        const observation = (await client.query("SELECT current_user AS database_role,clock_timestamp() AS observed_at")).rows[0];
        const tables: Record<string, unknown[]> = {};
        for (const table of observedTables) tables[table] = (await client.query(`SELECT * FROM finnor_os.${table} WHERE tenant_id=$1`, [id])).rows;
        return { stage, ...observation, tables };
      }));
    };
    let accepted!: () => void, release!: () => void;
    const observed = new Promise<void>(resolve => { accepted = resolve; });
    const response = new Promise<void>(resolve => { release = resolve; });
    // The fixture keeps provider facts independently of database rows. The
    // original response omits usage; the separate readback reveals it later.
    const providerUsage = new Map<string, { request_id: string; usage: { prompt_tokens: number; completion_tokens: number }; charge_usd: null }>();
    const baseUrl = await server(async (body, res, request) => {
      const record: Record<string, any> = { ordinal: providerJournal.length, method: request.method, path: request.url,
        receivedAt: new RealDate().toISOString(), requestBody: body };
      providerJournal.push(record);
      if (request.method === "GET") {
        const requestId = decodeURIComponent(request.url?.split("/").at(-1) ?? ""), readback = providerUsage.get(requestId);
        expect(request.url).toBe(`/v1/usage/${unknownRequestId}`); expect(readback).toBeDefined();
        record.providerRequestId = requestId; record.responseBody = readback; record.responseStatus = 200;
        res.setHeader("content-type", "application/json"); res.end(JSON.stringify(readback));
        record.respondedAt = new RealDate().toISOString(); return;
      }
      expect(request.method).toBe("POST"); expect(request.url).toBe("/v1/chat/completions");
      requests++;
      const requestId = `rollover-${variant}-${requests}`, unknown = requests === 1;
      record.providerRequestId = requestId;
      providerUsage.set(requestId, { request_id: requestId, usage: { prompt_tokens: unknown ? 12 : 2, completion_tokens: unknown ? 6 : 1 }, charge_usd: null });
      if (unknown) { accepted(); await response; }
      const responseBody = { model: "fixture-model", choices: [{ message: { content: "ok" } }],
        usage: { prompt_tokens: unknown ? null : 2, completion_tokens: unknown ? null : 1 } };
      record.responseBody = responseBody; record.responseStatus = 200;
      res.setHeader("content-type", "application/json"); res.setHeader("x-request-id", requestId); res.end(JSON.stringify(responseBody));
      record.respondedAt = new RealDate().toISOString();
    });
    const provider = native(baseUrl);
    // Control only the admission's wall-clock construction. Date.now(), timers,
    // the absolute transport deadline, PostgreSQL and the HTTP transport stay
    // real. Restore the clock before the unknown response is released. This
    // exercises a prior-day admission cut, not real-time midnight passage.
    const admissionClock = new Proxy(RealDate, { construct(target, argumentsList, newTarget) {
      return Reflect.construct(target, argumentsList.length ? argumentsList : [acceptedAt.getTime()], newTarget);
    } });
    let complete: Promise<string> | undefined, held: Record<string, any> | undefined;
    try {
      vi.stubGlobal("Date", admissionClock);
      mark("complete-enter", { invocation: "prior-day-unknown", urgent: false, deadlineAt });
      complete = provider.complete({ ...opts(id), deadlineAt });
      await Promise.race([observed, complete.then(() => { throw new Error("Provider returned before the held response"); })]);
      [held] = await rows(id, "llm_usage_attempts");
      expect(held).toMatchObject({ disposition: "RESERVED", applicable_token_cap: "50", input_tokens: null, money_usd: null });
      expect(held!.accepted_at.toISOString()).toBe(acceptedAt.toISOString());
      await snapshot("after-reservation-before-response");
      vi.unstubAllGlobals();
      if (fallback) await admin.query("REVOKE INSERT ON finnor_os.llm_usage_settlements FROM finnor_app");
      release();
      await expect(complete).resolves.toBe("ok");
      mark("complete-return", { invocation: "prior-day-unknown", result: "ok" });
    } finally {
      vi.unstubAllGlobals(); release();
      if (fallback) await admin.query("GRANT INSERT ON finnor_os.llm_usage_settlements TO finnor_app");
      await complete?.catch(() => undefined);
    }
    expect(requests).toBe(1);
    const [logical] = await rows(id, "llm_calls");
    expect(logical).toMatchObject({ status: "completed", input_tokens: null, output_tokens: null });
    expect(logical.created_at.toISOString().slice(0, 10)).toBe(completionDay);
    expect(logical.detail).toMatchObject({ accountingAttemptId: held!.id, ...(fallback ? { settlementPending: true } : {}) });
    expect((await rows(id, "llm_usage_attempts"))[0]).toMatchObject({ id: held!.id, disposition: fallback ? "RESERVED" : "COMPLETED", money_usd: null });
    expect(await readLlmAdmission(id, acceptedAt)).toMatchObject({ used: 0, unknown: 0 });
    expect(await readLlmAdmission(id)).toMatchObject({ used: 0, unknown: 1 });
    await snapshot("after-unknown-completion");
    mark("complete-enter", { invocation: "unknown-gate-refusal", urgent: false });
    await provider.complete(opts(id)).then(() => { throw new Error("Unknown usage should defer nonurgent work"); }, error => {
      expect(error).toBeInstanceOf(LLMBudgetUnknownUsageError);
      mark("complete-refusal", { invocation: "unknown-gate-refusal", name: error.name, message: error.message });
    });
    expect(requests).toBe(1);
    await snapshot("after-nonurgent-refusal");
    mark("complete-enter", { invocation: "urgent-bypass", urgent: true });
    await expect(provider.complete({ ...opts(id), urgent: true })).resolves.toBe("ok");
    mark("complete-return", { invocation: "urgent-bypass", result: "ok" });
    expect(requests).toBe(2);
    await snapshot("after-urgent-completion");
    const usageResponse = await fetch(`${baseUrl}/usage/${encodeURIComponent(unknownRequestId)}`);
    const usageReadback = await usageResponse.json() as { request_id: string; usage: { prompt_tokens: number; completion_tokens: number }; charge_usd: null };
    expect(usageResponse.status).toBe(200); expect(usageReadback.request_id).toBe(unknownRequestId);
    await snapshot("after-provider-readback-before-settlement");
    const evidence = { key: "provider-late-usage", disposition: "COMPLETED" as const,
      inputTokens: usageReadback.usage.prompt_tokens, outputTokens: usageReadback.usage.completion_tokens,
      providerRequestId: usageReadback.request_id, moneyUsd: usageReadback.charge_usd,
      evidence: { source: "CONTROLLED_HTTP_PROVIDER_USAGE_READBACK", providerReadback: usageReadback } };
    mark("settlement-enter", { attemptId: held!.id, evidenceKey: evidence.key });
    await settleLlmAttempt(id, String(held!.id), evidence);
    mark("settlement-return", { attemptId: held!.id, evidenceKey: evidence.key });
    const filled = (await rows(id, "llm_calls")).find(row => row.id === logical.id)!;
    expect(filled.created_at.toISOString()).toBe(logical.created_at.toISOString());
    expect(await readLlmAdmission(id)).toMatchObject({ used: 21, unknown: 0 });
    expect(await readLlmAdmission(id, acceptedAt)).toMatchObject({ used: 0, unknown: 0 });
    const original = (await rows(id, "llm_usage_attempts")).find(row => row.id === held!.id)!;
    expect(original.accepted_at.toISOString().slice(0, 10)).toBe(acceptedDay);
    expect(original.applicable_token_cap).toBe("50");
    await snapshot("after-late-settlement");
    mark("complete-enter", { invocation: "resumed-nonurgent", urgent: false });
    await expect(provider.complete(opts(id))).resolves.toBe("ok");
    mark("complete-return", { invocation: "resumed-nonurgent", result: "ok" });
    expect(requests).toBe(3);
    await snapshot("after-resumed-nonurgent-completion");
    // Export only actual routed dispatches. The following unselected-negative
    // subcase deliberately invokes ledger primitives and is outside this cut.
    if (process.env.LEDGER_TEST_EVIDENCE_DIR) {
      const directory = join(process.env.LEDGER_TEST_EVIDENCE_DIR, variant); await mkdir(directory, { recursive: true });
      for (const [name, value] of Object.entries({
        "case": { schema: "finnor.controlled-llm-rollover.v1", variant, tenantId: id, applicableTokenCap: 50,
          acceptedAt: acceptedAt.toISOString(), acceptedDay, completionDay, originalDeadlineAt: deadlineAt,
          firstAttemptId: held!.id, firstLogicalCallId: logical.id, unknownProviderRequestId: unknownRequestId,
          qualification: "CONTROLLED_PRIOR_DAY_ADMISSION_THROUGH_REAL_COMPLETE_HTTP_APP_ROLE_POSTGRES_NOT_WALL_CLOCK_MIDNIGHT",
          physicalModelDispatches: requests, usageReadbacks: providerJournal.filter(row => row.method === "GET").length,
          directUnselectedNegativeSubcaseExcluded: true },
        "provider-journal": providerJournal, "handler-journal": handlerJournal, "snapshots": snapshots,
      })) await writeFile(join(directory, `${name}.json`), JSON.stringify(value, null, 2) + "\n");
    }
    const unselected = await reserve(id, acceptedAt);
    await settleLlmAttempt(id, unselected.id, { key: "unselected-provider-evidence", disposition: "COMPLETED", inputTokens: 10, outputTokens: 2,
      evidence: { providerAccepted: true } });
    expect((await rows(id, "llm_calls")).filter(row => row.status === "completed")).toHaveLength(3);
  });

  it("rejects contradictory unknown-to-no-send evidence and preserves positive usage and later completion", async () => {
    const id = await tenant(), unknown = await reserve(id);
    const entered = { key: "entered-with-provider-id", disposition: "UNKNOWN" as const, inputTokens: null, outputTokens: null,
      providerRequestId: "provider-accepted-request", evidence: { transportEntered: true, providerAccepted: true } };
    await settleLlmAttempt(id, unknown.id, entered);
    const noSend = { key: "contradictory-no-send", disposition: "NOT_SENT" as const, inputTokens: 0, outputTokens: 0,
      moneyUsd: "0", evidence: { transportEntered: false } };
    await expect(settleLlmAttempt(id, unknown.id, noSend)).rejects.toThrow("EVIDENCE_CONFLICT");
    expect((await rows(id, "llm_usage_attempts"))[0]).toMatchObject({ disposition: "UNKNOWN", input_tokens: null, output_tokens: null,
      money_usd: null, provider_request_id: "provider-accepted-request" });
    expect(await rows(id, "llm_usage_settlements")).toHaveLength(1);
    const finished = { ...entered, key: "provider-completed", disposition: "COMPLETED" as const, inputTokens: 9, outputTokens: 2 };
    await settleLlmAttempt(id, unknown.id, finished); await settleLlmAttempt(id, unknown.id, finished);
    expect(await rows(id, "llm_usage_settlements")).toHaveLength(2);
    expect((await rows(id, "llm_usage_attempts"))[0]).toMatchObject({ disposition: "COMPLETED", input_tokens: "9", output_tokens: "2", money_usd: null });
    const positive = await reserve(id);
    await settleLlmAttempt(id, positive.id, { key: "unknown-positive-usage", disposition: "UNKNOWN", inputTokens: 5, outputTokens: null,
      evidence: { transportEntered: true } });
    await expect(settleLlmAttempt(id, positive.id, noSend)).rejects.toThrow("EVIDENCE_CONFLICT");
    expect((await rows(id, "llm_usage_attempts")).find(row => row.id === positive.id)).toMatchObject({ disposition: "UNKNOWN", input_tokens: "5", money_usd: null });
    const uncertain = await reserve(id);
    await settleLlmAttempt(id, uncertain.id, { key: "entered-without-provider-id", disposition: "UNKNOWN", inputTokens: null, outputTokens: null,
      evidence: { transportEntered: true } });
    await expect(settleLlmAttempt(id, uncertain.id, noSend)).rejects.toThrow("EVIDENCE_CONFLICT");
    expect((await rows(id, "llm_usage_attempts")).find(row => row.id === uncertain.id)).toMatchObject({ disposition: "UNKNOWN", input_tokens: null, money_usd: null });
    const unsent = await reserve(id);
    await expect(settleLlmAttempt(id, unsent.id, { ...noSend, providerRequestId: "impossible-unsent-provider-id" })).rejects.toThrow("NOT_SENT_PROOF_REQUIRED");
    await settleLlmAttempt(id, unsent.id, noSend); await settleLlmAttempt(id, unsent.id, noSend);
    expect((await rows(id, "llm_usage_attempts")).find(row => row.id === unsent.id)).toMatchObject({ disposition: "NOT_SENT", input_tokens: "0",
      output_tokens: "0", money_usd: "0.000000000000", provider_request_id: null });
  });

  it("keeps money distinct and compares decimal charge evidence exactly", async () => {
    const id = await tenant(), attempt = await reserve(id);
    const evidence = { key: "charge", disposition: "COMPLETED" as const, inputTokens: 1, outputTokens: 2,
      moneyUsd: "9007199254740992.000000000001", evidence: { source: "fixture-charge-receipt" } };
    await settleLlmAttempt(id, attempt.id, evidence);
    await expect(settleLlmAttempt(id, attempt.id, { ...evidence, key: "different-charge", moneyUsd: "9007199254740992.000000000002" })).rejects.toThrow("EVIDENCE_CONFLICT");
    expect((await rows(id, "llm_usage_attempts"))[0].money_usd).toBe(evidence.moneyUsd);
    expect(await rows(id, "llm_calls")).toHaveLength(0);
  });

  it("enforces tenant separation and immutable owner/evidence identity", async () => {
    const id = await tenant(), foreign = await tenant(), attempt = await reserve(id);
    expect(await rows(foreign, "llm_usage_attempts")).toHaveLength(0);
    await expect(settleLlmAttempt(foreign, attempt.id, { key: "foreign", disposition: "UNKNOWN", inputTokens: null, outputTokens: null, evidence: {} })).rejects.toThrow("NOT_FOUND");
    await expect(withTenantClientTransaction(id, {}, client => client.query("UPDATE finnor_os.llm_usage_attempts SET run_id=$3 WHERE tenant_id=$1 AND id=$2", [id, attempt.id, randomUUID()]))).rejects.toThrow("IDENTITY_IMMUTABLE");
    await expect(withTenantClientTransaction(id, {}, client => client.query("DELETE FROM finnor_os.llm_invocation_runs WHERE tenant_id=$1", [id]))).rejects.toThrow();
    await expect(withTenantClientTransaction(id, {}, client => client.query("UPDATE finnor_os.llm_invocation_runs SET purpose='substituted' WHERE tenant_id=$1", [id]))).rejects.toThrow();
  });

  it("retains a committed unresolved attempt after a real worker exit following provider acceptance", async () => {
    const id = await tenant(); let accepted!: () => void;
    const observed = new Promise<void>(resolve => { accepted = resolve; });
    const baseUrl = await server((_body, _res) => { accepted(); });
    const modulePath = fileURLToPath(new URL("../../packages/tools/src/llm.ts", import.meta.url));
    const source = `import {registerProvider,resolveProvider,MistralProvider} from ${JSON.stringify(modulePath)};
      registerProvider('exit-fixture',()=>new MistralProvider('fixture-key','fixture-model',${JSON.stringify(baseUrl)}));
      await resolveProvider('exit-fixture').complete(${JSON.stringify({ ...opts(id), deadlineMs: 30_000 })});`;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source], { cwd: process.cwd(), env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let output = ""; child.stderr.on("data", chunk => { output += chunk; });
    const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
    try {
      await Promise.race([observed, exited.then(() => { throw new Error("Worker exited before acceptance: " + output); }),
        new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error("Worker acceptance timed out: " + output)), 15_000); timer.unref(); })]);
      const [held] = await rows(id, "llm_usage_attempts"); expect(held.disposition).toBe("RESERVED");
      child.kill("SIGKILL"); await exited;
      expect((await rows(id, "llm_usage_attempts"))[0]).toMatchObject({ id: held.id, disposition: "RESERVED", input_tokens: null, output_tokens: null, money_usd: null });
      expect(await rows(id, "llm_usage_settlements")).toHaveLength(0);
    } finally { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await exited; }
  }, 25_000);
});
