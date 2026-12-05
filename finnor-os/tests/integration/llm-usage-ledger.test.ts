import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { closePool, withTenantClientTransaction } from "@finnor/db";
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
      await handler(JSON.parse(Buffer.concat(chunks).toString("utf8")), res, req);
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
    let accepted!: () => void, release!: () => void;
    const observed = new Promise<void>(resolve => { accepted = resolve; });
    const response = new Promise<void>(resolve => { release = resolve; });
    const provider = native(await server(async (_body, res) => {
      requests++;
      if (requests === 1) { accepted(); await response; reply(res, null, null, "rollover-unknown-usage"); }
      else reply(res, 2, 1);
    }));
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
      complete = provider.complete({ ...opts(id), deadlineAt });
      await Promise.race([observed, complete.then(() => { throw new Error("Provider returned before the held response"); })]);
      [held] = await rows(id, "llm_usage_attempts");
      expect(held).toMatchObject({ disposition: "RESERVED", applicable_token_cap: "50", input_tokens: null, money_usd: null });
      expect(held!.accepted_at.toISOString()).toBe(acceptedAt.toISOString());
      vi.unstubAllGlobals();
      if (fallback) await admin.query("REVOKE INSERT ON finnor_os.llm_usage_settlements FROM finnor_app");
      release();
      await expect(complete).resolves.toBe("ok");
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
    await expect(provider.complete(opts(id))).rejects.toBeInstanceOf(LLMBudgetUnknownUsageError);
    expect(requests).toBe(1);
    await expect(provider.complete({ ...opts(id), urgent: true })).resolves.toBe("ok");
    expect(requests).toBe(2);
    await settleLlmAttempt(id, String(held!.id), { key: "provider-late-usage", disposition: "COMPLETED", inputTokens: 12, outputTokens: 6,
      providerRequestId: "rollover-unknown-usage", evidence: { source: "independent-late-provider-usage" } });
    const filled = (await rows(id, "llm_calls")).find(row => row.id === logical.id)!;
    expect(filled.created_at.toISOString()).toBe(logical.created_at.toISOString());
    expect(await readLlmAdmission(id)).toMatchObject({ used: 21, unknown: 0 });
    expect(await readLlmAdmission(id, acceptedAt)).toMatchObject({ used: 0, unknown: 0 });
    const original = (await rows(id, "llm_usage_attempts")).find(row => row.id === held!.id)!;
    expect(original.accepted_at.toISOString().slice(0, 10)).toBe(acceptedDay);
    expect(original.applicable_token_cap).toBe("50");
    await expect(provider.complete(opts(id))).resolves.toBe("ok");
    expect(requests).toBe(3);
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
