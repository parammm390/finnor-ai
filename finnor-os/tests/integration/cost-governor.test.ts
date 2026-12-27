import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { withTenantClientTransaction, modelBudgetEnvelopeTx, reserveModelBudgetTx, settleModelBudgetTx } from "@finnor/db";
import { migrate } from "../../packages/db/migrate";
import { closePool, decisionReceipts, domainActions, llmCalls, tenantLlmBudgets, withTenant } from "@finnor/db";
import { eq } from "drizzle-orm";
import { LLMBudgetDeferredError, LLMBudgetUnknownUsageError, registerProvider, resolveProvider, type LLMProvider } from "@finnor/tools";
import { openReceipt } from "@finnor/workflow-runtime";

const DB_URL = process.env.DATABASE_URL ?? "postgres://finnor:finnor@localhost:5432/finnor";
const TENANT_ID = "00000000-0000-4000-8000-0000000000b5";

async function dbUp() {
  const client = new pg.Client({ connectionString: DB_URL, connectionTimeoutMillis: 2000 });
  try { await client.connect(); await client.end(); return true; } catch { return false; }
}
const available = await dbUp();

class UsageProvider implements LLMProvider {
  name = "test-cost-provider";
  lastUsage = { model: "test-model", inputTokens: 10, outputTokens: 5 };
  async complete() { return '{"ok":true}'; }
}

describe.skipIf(!available)("B5 cost governor", () => {
  // A fresh database applies the full migration history before the first test.
  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    process.env.LLM_INPUT_USD_PER_MILLION = "2";
    process.env.LLM_OUTPUT_USD_PER_MILLION = "4";
    await migrate(DB_URL);
    const admin = new pg.Client({ connectionString: DB_URL }); await admin.connect();
    await admin.query("INSERT INTO finnor_os.tenants (id, name) VALUES ($1, 'B5 Cost Governor') ON CONFLICT (id) DO NOTHING", [TENANT_ID]);
    await admin.query("DELETE FROM finnor_os.tenant_llm_budgets WHERE tenant_id = $1", [TENANT_ID]);
    await admin.query("DELETE FROM finnor_os.llm_calls WHERE tenant_id = $1", [TENANT_ID]);
    await admin.end();
    registerProvider("test-cost", () => new UsageProvider());
  }, 60_000);

  afterAll(async () => { await closePool(); });

  it("admits a bounded physical request only against committed shared tenant room", async () => {
    const tenant = randomUUID();
    const admin = new pg.Client({ connectionString: DB_URL }); await admin.connect();
    try {
      await admin.query("INSERT INTO finnor_os.tenants(id,name) VALUES ($1,'B5 physical replay')",[tenant]);
      const setLimit = async (n: number) => {
        await admin.query("DELETE FROM finnor_os.llm_calls WHERE tenant_id=$1",[tenant]);
        await admin.query(`INSERT INTO finnor_os.tenant_llm_budgets(tenant_id,daily_token_budget)
          VALUES($1,$2) ON CONFLICT(tenant_id) DO UPDATE SET daily_token_budget=excluded.daily_token_budget`, [tenant,n]);
      };
      let starts = 0;
      const names = [randomUUID(),randomUUID()];
      for (const name of names) registerProvider(name, () => ({
        name, lastUsage: { model: name, inputTokens: 60, outputTokens: 30 },
        async complete() { starts++; return "ok"; },
      }), () => true, () => 60);
      const run = (name: string) => resolveProvider(name).complete({ tenantId: tenant, model: name, traceId: randomUUID(),
        system: "test", user: "input", maxOutputTokens: 30 });
      for (const limit of [120,180]) {
        starts = 0;
        await setLimit(limit);
        const outcomes = await Promise.allSettled(names.map(run));
        const allowed = limit === 120 ? 1 : 2;
        assert.equal(starts,allowed);
        for (const o of outcomes) if (o.status === "rejected") assert.ok(o.reason instanceof LLMBudgetDeferredError);
        const envelope = await withTenantClientTransaction(tenant,{},c=>modelBudgetEnvelopeTx(c,tenant));
        assert.equal(envelope.used,90*allowed);
        assert.equal(envelope.held,0);
        assert.equal(envelope.available,limit-90*allowed);
      }
      await setLimit(120);
      const take = () => withTenantClientTransaction(tenant,{},c => reserveModelBudgetTx(c,{
        tenantId:tenant, provider:"test", model:"red", parent:"parent", purpose:"planning", upperTokens:90,
        deadlineAt:Date.now()+8000, urgent:false,
      }));
      const intent = await take();
      assert.ok(intent.state === "held");
      await admin.query("UPDATE finnor_os.llm_calls SET created_at=created_at-interval '1 day' WHERE id=$1",[intent.hold.id]);
      assert.equal((await take()).state,"deferred");
      const settle = () => withTenantClientTransaction(tenant,{},c=>settleModelBudgetTx(c,intent.hold,
        { status:"completed", inputTokens:40, outputTokens:20, costUsd:null }));
      assert.deepEqual((await Promise.all([settle(),settle()])).sort(),["replay","settled"]);
      const after = await withTenantClientTransaction(tenant,{},c=>modelBudgetEnvelopeTx(c,tenant));
      assert.equal(after.held,0);
      assert.equal(after.used,0);
      assert.equal(after.available,120);
    } finally {
      await admin.query("DELETE FROM finnor_os.llm_calls WHERE tenant_id=$1",[tenant]);
      await admin.query("DELETE FROM finnor_os.tenant_llm_budgets WHERE tenant_id=$1",[tenant]);
      await admin.query("DELETE FROM finnor_os.tenants WHERE id=$1",[tenant]);
      await admin.end();
    }
  });

  it("persists provider-reported tokens and configured cost", async () => {
    const [action] = await withTenant(TENANT_ID, (db) => db.insert(domainActions).values({ tenantId: TENANT_ID, actionType: "record_finding", payload: {}, status: "draft" }).returning());
    const provider = resolveProvider("test-cost");
    await provider.complete({ system: "stable policy", user: "hello", tenantId: TENANT_ID, actionId: action!.id, traceId: "b5-ledger", purpose: "planning" });
    const [row] = await withTenant(TENANT_ID, (db) => db.select().from(llmCalls).where(eq(llmCalls.traceId, "b5-ledger")));
    expect(row?.inputTokens).toBe(10);
    expect(row?.outputTokens).toBe(5);
    expect(row?.costUsd).toBeCloseTo(0.00004);
    const { receiptId } = await openReceipt({ tenantId: TENANT_ID, domainActionId: action!.id, objective: "Costed decision", evidence: [], policyApplied: null, riskTier: "low", proposedAction: {}, approval: { required: false } });
    const [receipt] = await withTenant(TENANT_ID, (db) => db.select().from(decisionReceipts).where(eq(decisionReceipts.id, receiptId)));
    expect(receipt?.llmCostUsd).toBeCloseTo(0.00004);
  });

  it("defers a non-urgent call at a forced hard cap without calling the provider", async () => {
    const [action] = await withTenant(TENANT_ID, (db) => db.insert(domainActions).values({ tenantId: TENANT_ID, actionType: "record_finding", payload: {}, status: "draft" }).returning());
    await withTenant(TENANT_ID, (db) => db.insert(tenantLlmBudgets).values({ tenantId: TENANT_ID, dailyTokenBudget: 0, softLimitPercent: 80 }).onConflictDoUpdate({ target: tenantLlmBudgets.tenantId, set: { dailyTokenBudget: 0 } }));
    await expect(resolveProvider("test-cost").complete({ system: "x", user: "y", tenantId: TENANT_ID, actionId: action!.id, traceId: "b5-hard-cap", purpose: "critic" })).rejects.toBeInstanceOf(LLMBudgetDeferredError);
    const [row] = await withTenant(TENANT_ID, (db) => db.select().from(llmCalls).where(eq(llmCalls.traceId, "b5-hard-cap")));
    expect(row?.status).toBe("deferred");
    const [receipt] = await withTenant(TENANT_ID, (db) => db.select().from(decisionReceipts).where(eq(decisionReceipts.domainActionId, action!.id)));
    expect((receipt?.failure as { errorKind?: string } | null)?.errorKind).toBe("config");
  });

  it("treats completed calls with unknown token usage as unknown, never as zero", async () => {
    await withTenant(TENANT_ID, (db) => db.insert(tenantLlmBudgets)
      .values({ tenantId: TENANT_ID, dailyTokenBudget: 1_000, softLimitPercent: 80 })
      .onConflictDoUpdate({ target: tenantLlmBudgets.tenantId, set: { dailyTokenBudget: 1_000 } }));
    await withTenant(TENANT_ID, (db) => db.insert(llmCalls).values({
      tenantId: TENANT_ID, traceId: "b5-unknown-usage", purpose: "critic",
      provider: "unknown-usage-fixture", model: "unknown", status: "completed",
      inputTokens: null, outputTokens: null, costUsd: null, detail: {},
    }));
    await expect(resolveProvider("test-cost").complete({
      system: "x", user: "y", tenantId: TENANT_ID, traceId: "b5-unknown-guard", purpose: "critic",
    })).rejects.toBeInstanceOf(LLMBudgetUnknownUsageError);
    const [unknown] = await withTenant(TENANT_ID, (db) => db.select().from(llmCalls).where(eq(llmCalls.traceId, "b5-unknown-usage")));
    expect(unknown?.inputTokens).toBeNull();
    expect(unknown?.outputTokens).toBeNull();
    expect(unknown?.costUsd).toBeNull();
    const [deferred] = await withTenant(TENANT_ID, (db) => db.select().from(llmCalls).where(eq(llmCalls.traceId, "b5-unknown-guard")));
    expect(deferred?.status).toBe("deferred");
  });
});
