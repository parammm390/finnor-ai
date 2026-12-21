// Phase 4 (§4.4): the durable, Postgres-backed circuit breaker and per-tenant daily
// budget — real behavior against real Postgres, not mocked. Distinct from the older
// in-process provider-health.ts (Phase 13, LLM-fallback signal only).

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import pg from "pg";
import { migrate } from "../../packages/db/migrate";
import { withTenant, adminDb, providerCircuitState, apiRateLimits, tenants, tenantSettings, closePool } from "@finnor/db";
import { eq, like } from "drizzle-orm";
import { isCircuitOpen, recordProviderFailure, recordProviderSuccess, circuitSnapshot, withCircuitBreaker } from "../../packages/tools/src/provider-circuit-breaker";
import { claimBudget, budgetUsage } from "../../packages/tools/src/provider-budget";

import { reserveDispatchTx } from "../../packages/orchestration/src/capabilities/submission-budget";
import { assertCurrentClaim } from "../../packages/orchestration/src/capabilities/job-claim";

const DB_URL = process.env.DATABASE_URL ?? "postgres://finnor:finnor@localhost:5432/finnor";
const TEST_PROVIDER = "test_provider_4_4";
const TEST_PROVIDER_KEY = `system:${TEST_PROVIDER}`;
const TEST_TENANT = "00000000-0000-4000-8000-0000000000f8";

async function dbUp(): Promise<boolean> {
  const c = new pg.Client({ connectionString: DB_URL, connectionTimeoutMillis: 2000 });
  try {
    await c.connect();
    await c.end();
    return true;
  } catch {
    return false;
  }
}
const available = await dbUp();

describe.skipIf(!available)("Phase 4 §4.4: durable circuit breaker + per-tenant budget", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    await migrate(DB_URL);
  }, 30_000);
  afterAll(async () => {
    await closePool();
  });
  beforeEach(async () => {
    await adminDb().delete(providerCircuitState).where(eq(providerCircuitState.provider, TEST_PROVIDER_KEY));
    await adminDb().delete(apiRateLimits).where(like(apiRateLimits.bucketKey, `budget:${TEST_TENANT}:%`));
  });

  it("removes only the opted-in workspace's Steel daily quota and still counts each read once", async () => {
    vi.stubEnv("FINNOR_STEEL_MAX_RUNS_PER_TENANT_DAY", undefined);
    const [selected, other] = await adminDb().insert(tenants).values([
      { name: "Approved browser usage" }, { name: "Default browser usage" },
    ]).returning({ id: tenants.id });
    const approved = selected!.id, standard = other!.id, acceptedDay = new Date();
    const config = { enabled: true, provider: "steel" };
    const read = (tenantId: string, id = crypto.randomUUID()) => withTenant(tenantId, db =>
      reserveDispatchTx(db, { tenantId, id, kind: "public_browser", acceptedDay }, { publicBrowserDailyReads: "unlimited" }));
    try {
      await adminDb().insert(tenantSettings).values([
        { tenantId: approved, computerConfig: { ...config, publicBrowserDailyReads: "unlimited" } },
        { tenantId: standard, computerConfig: config },
      ]);
      await read(standard);
      await expect(read(standard)).rejects.toThrow("PROVIDER_DAILY_SUBMISSION_LIMIT");
      const id = crypto.randomUUID();
      const receipts = (await Promise.all([read(approved, id), read(approved, id), read(approved)])).flat();
      expect(receipts.map(row => row.kind).sort()).toEqual(["reservation_replay", "reserve", "reserve"]);
      expect(await budgetUsage(approved, "steel", "capability_submissions")).toBe(2);
      vi.stubEnv("FINNOR_STEEL_MAX_RUNS_PER_TENANT_DAY", "2");
      await expect(read(approved)).rejects.toThrow("PROVIDER_DAILY_SUBMISSION_LIMIT");
      vi.stubEnv("FINNOR_STEEL_MAX_RUNS_PER_TENANT_DAY", undefined);
      await adminDb().update(tenantSettings).set({ computerConfig: config }).where(eq(tenantSettings.tenantId, approved));
      await expect(read(approved)).rejects.toThrow("PROVIDER_DAILY_SUBMISSION_LIMIT");
    } finally { vi.unstubAllEnvs(); }
  });

  it("allows a question after indexing and reserves each document atomically across competing checkpoints", async () => {
    vi.stubEnv("FINNOR_PAGEINDEX_MAX_RUNS_PER_TENANT_DAY", "1");
    vi.stubEnv("FINNOR_PAGEINDEX_MAX_DOCUMENT_CHATS_PER_TENANT_DAY", "1");
    try {
      const tenantId = crypto.randomUUID(), acceptedDay = new Date();
      const index = () => withTenant(tenantId, db => reserveDispatchTx(db,
        { tenantId, acceptedDay, id: crypto.randomUUID(), kind: "pageindex_index" }, {}));
      const ask = (id: string, documentChats = 1) => withTenant(tenantId, db => reserveDispatchTx(db,
        { tenantId, acceptedDay, id, kind: "pageindex_retrieve", documentChats }, {}));
      await index();
      await expect(ask(crypto.randomUUID(), 2)).rejects.toThrow("PROVIDER_DAILY_SUBMISSION_LIMIT");
      expect(await budgetUsage(tenantId, "pageindex", "document_chats")).toBe(0);
      const id = crypto.randomUUID();
      const receipts = await Promise.all([ask(id), ask(id)]);
      expect(receipts.flat().map(f => f.kind).sort()).toEqual(["reservation_replay", "reserve"]);
      await expect(ask(crypto.randomUUID())).rejects.toThrow("PROVIDER_DAILY_SUBMISSION_LIMIT");
      await expect(index()).rejects.toThrow("PROVIDER_DAILY_SUBMISSION_LIMIT");
      expect(await budgetUsage(tenantId, "pageindex", "document_chats")).toBe(1);
      expect(await budgetUsage(tenantId, "pageindex", "capability_submissions")).toBe(1);
    } finally { vi.unstubAllEnvs(); }
  });

  it("does not charge a sandbox when the job loses its claim before dispatch", async () => {
    const tenantId = crypto.randomUUID();
    const input = { tenantId, id: crypto.randomUUID(), kind: "modal_execute" as const, acceptedDay: new Date() };
    await expect(withTenant(tenantId, async db => {
      await reserveDispatchTx(db, input, {});
      await assertCurrentClaim(db, { jobId: crypto.randomUUID(), claimToken: crypto.randomUUID(),
        claimFence: 1, workerId: "departed" }, tenantId);
    })).rejects.toThrow("CAPABILITY_STALE_JOB_CLAIM");
    expect(await budgetUsage(tenantId, "modal", "capability_submissions")).toBe(0);
    const replay = await withTenant(tenantId, db => reserveDispatchTx(db, input, {}));
    expect(replay[0]?.kind).toBe("reserve");
  });

  it("charges the parent and physical sandbox together once under competing deliveries", async () => {
    vi.stubEnv("FINNOR_MODAL_MAX_RUNS_PER_TENANT_DAY", "1");
    vi.stubEnv("FINNOR_SHINKA_MAX_RUNS_PER_TENANT_DAY", "3");
    try {
      const tenantId = crypto.randomUUID();
      const input = { tenantId, id: crypto.randomUUID(), kind: "shinka_evolve" as const, acceptedDay: new Date() };
      const state = { sandboxes: [{ physicalId: crypto.randomUUID(), state: { phase: "dispatching" } }] };
      const compete = () => withTenant(tenantId, db => reserveDispatchTx(db, input, state));
      const granted = await Promise.all([compete(), compete(), compete()]);
      expect(granted.flat().filter(f => f.kind === "reserve").map(f => f.provider)).toEqual(["shinka","modal"]);
      expect(granted.flat().filter(f => f.kind === "reservation_replay")).toHaveLength(4);
      await expect(withTenant(tenantId, db => reserveDispatchTx(db, { ...input, id: crypto.randomUUID() }, state)))
        .rejects.toThrow("MODAL_DAILY_SANDBOX_LIMIT");
      expect(await budgetUsage(tenantId, "shinka", "capability_submissions")).toBe(1);
      expect(await budgetUsage(tenantId, "modal", "capability_submissions")).toBe(1);
    } finally { vi.unstubAllEnvs(); }
  });

  it("never reserves an extra VM for stdin or an observation on the same run", async () => {
    const tenantId = crypto.randomUUID();
    const input = { tenantId, id: crypto.randomUUID(), kind: "shinka_evolve" as const, acceptedDay: new Date() };
    const replay = await withTenant(tenantId, db => reserveDispatchTx(db, input, {
      sandboxes: [{ physicalId: crypto.randomUUID(), state: { phase: "accepted", sandboxId: "sb1", stage: "input_may_have_left" } }],
    }));
    expect(replay.map(f => f.provider)).toEqual(["shinka"]);
    expect(await budgetUsage(tenantId, "modal", "capability_submissions")).toBe(0);
  });

  it("closed by default; stays closed on success", async () => {
    expect(await isCircuitOpen(TEST_PROVIDER)).toBe(false);
    await recordProviderSuccess(TEST_PROVIDER);
    expect(await isCircuitOpen(TEST_PROVIDER)).toBe(false);
  });

  it("opens after 3 real consecutive failures, not before", async () => {
    await recordProviderFailure(TEST_PROVIDER);
    expect(await isCircuitOpen(TEST_PROVIDER)).toBe(false);
    await recordProviderFailure(TEST_PROVIDER);
    expect(await isCircuitOpen(TEST_PROVIDER)).toBe(false);
    const third = await recordProviderFailure(TEST_PROVIDER);
    expect(third.state).toBe("open");
    expect(await isCircuitOpen(TEST_PROVIDER)).toBe(true);
  });

  it("a success after opening closes it again and resets the failure count", async () => {
    await recordProviderFailure(TEST_PROVIDER);
    await recordProviderFailure(TEST_PROVIDER);
    await recordProviderFailure(TEST_PROVIDER);
    expect(await isCircuitOpen(TEST_PROVIDER)).toBe(true);
    await recordProviderSuccess(TEST_PROVIDER);
    expect(await isCircuitOpen(TEST_PROVIDER)).toBe(false);
    const snap = await circuitSnapshot(TEST_PROVIDER);
    expect(snap.consecutiveFailures).toBe(0);
  });

  it("withCircuitBreaker refuses to even attempt the call while open — zero real calls made while degraded", async () => {
    let realCalls = 0;
    const failing = () => {
      realCalls++;
      return Promise.reject(new Error("real provider down"));
    };
    for (let i = 0; i < 3; i++) {
      await expect(withCircuitBreaker(TEST_PROVIDER, failing)).rejects.toThrow();
    }
    expect(realCalls).toBe(3); // each of the first 3 genuinely attempted the real call
    expect(await isCircuitOpen(TEST_PROVIDER)).toBe(true);

    await expect(withCircuitBreaker(TEST_PROVIDER, failing)).rejects.toThrow(/degraded/);
    expect(realCalls).toBe(3); // the 4th call never touched the real provider at all
  });

  it("half-open recovery (A3.T3): once the cooldown has elapsed, the next call is let through as a probe — success closes it, failure re-opens and restarts the cooldown", async () => {
    await recordProviderFailure(TEST_PROVIDER);
    await recordProviderFailure(TEST_PROVIDER);
    await recordProviderFailure(TEST_PROVIDER);
    expect(await isCircuitOpen(TEST_PROVIDER)).toBe(true);

    // Still well within the 60s cooldown — must keep refusing, zero real calls.
    let realCalls = 0;
    await expect(withCircuitBreaker(TEST_PROVIDER, async () => { realCalls++; return "ok"; })).rejects.toThrow(/degraded/);
    expect(realCalls).toBe(0);

    // Simulate the cooldown having elapsed — same technique as heartbeat.test.ts's
    // direct last_beat_at manipulation, not a fake timer: real DB state, real clock.
    await adminDb()
      .update(providerCircuitState)
      .set({ openedAt: new Date(Date.now() - 61_000) })
      .where(eq(providerCircuitState.provider, TEST_PROVIDER_KEY));

    // A failing probe: real call attempted (breaker let it through), then re-opens
    // and re-stamps openedAt so the cooldown genuinely restarts rather than admitting
    // another probe on the very next call.
    await expect(withCircuitBreaker(TEST_PROVIDER, async () => { realCalls++; throw new Error("still down"); })).rejects.toThrow("still down");
    expect(realCalls).toBe(1);
    const afterFailedProbe = await circuitSnapshot(TEST_PROVIDER);
    expect(afterFailedProbe.state).toBe("open");
    expect(Date.now() - afterFailedProbe.openedAt!.getTime()).toBeLessThan(5_000); // freshly re-stamped, not the old 61s-ago value

    await expect(withCircuitBreaker(TEST_PROVIDER, async () => { realCalls++; return "ok"; })).rejects.toThrow(/degraded/);
    expect(realCalls).toBe(1); // cooldown restarted — immediately refused again, no second probe yet

    // Elapse the (restarted) cooldown again and let a probe succeed this time.
    await adminDb()
      .update(providerCircuitState)
      .set({ openedAt: new Date(Date.now() - 61_000) })
      .where(eq(providerCircuitState.provider, TEST_PROVIDER_KEY));
    const result = await withCircuitBreaker(TEST_PROVIDER, async () => { realCalls++; return "recovered"; });
    expect(result).toBe("recovered");
    expect(realCalls).toBe(2);
    expect(await isCircuitOpen(TEST_PROVIDER)).toBe(false);
  });

  it("admits exactly one half-open probe across concurrent worker processes", async () => {
    await recordProviderFailure(TEST_PROVIDER);
    await recordProviderFailure(TEST_PROVIDER);
    await recordProviderFailure(TEST_PROVIDER);
    await adminDb().update(providerCircuitState)
      .set({ openedAt: new Date(Date.now() - 61_000) })
      .where(eq(providerCircuitState.provider, TEST_PROVIDER_KEY));

    let releaseProbe!: () => void;
    let probeStarted!: () => void;
    const release = new Promise<void>((resolve) => { releaseProbe = resolve; });
    const started = new Promise<void>((resolve) => { probeStarted = resolve; });
    let realCalls = 0;
    const first = withCircuitBreaker(TEST_PROVIDER, async () => {
      realCalls++;
      probeStarted();
      await release;
      return "recovered";
    });
    await started;
    const second = withCircuitBreaker(TEST_PROVIDER, async () => {
      realCalls++;
      return "should-not-run";
    });
    await expect(second).rejects.toThrow(/probe already in flight/i);
    expect(realCalls).toBe(1);
    releaseProbe();
    await expect(first).resolves.toBe("recovered");
    expect(await isCircuitOpen(TEST_PROVIDER)).toBe(false);
  });

  it("claimBudget enforces a real daily cap per tenant+provider+metric, independent metrics don't interfere", async () => {
    const first = await claimBudget(TEST_TENANT, TEST_PROVIDER, "call", 2);
    expect(first).toEqual({ allowed: true, used: 1, cap: 2 });
    const second = await claimBudget(TEST_TENANT, TEST_PROVIDER, "call", 2);
    expect(second).toEqual({ allowed: true, used: 2, cap: 2 });
    const third = await claimBudget(TEST_TENANT, TEST_PROVIDER, "call", 2);
    expect(third.allowed).toBe(false);
    expect(third.used).toBe(2); // refused capacity is never consumed

    // A different metric on the same provider+tenant has its own independent cap.
    const otherMetric = await claimBudget(TEST_TENANT, TEST_PROVIDER, "sms", 5);
    expect(otherMetric).toEqual({ allowed: true, used: 1, cap: 5 });

    expect(await budgetUsage(TEST_TENANT, TEST_PROVIDER, "call")).toBe(2);
  });
});
