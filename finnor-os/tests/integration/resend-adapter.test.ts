// A3.T5 acceptance: the Resend adapter enforces its recipient allowlist and daily
// volume cap BEFORE ever making a real network call, and agrees with the real
// Postgres-backed circuit breaker on repeated real-call failure. Real Postgres for
// claimBudget/circuit breaker state (not mocked); fetch is stubbed (never a real
// network call to Resend in tests).

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import pg from "pg";
import { migrate } from "../../packages/db/migrate";
import { adminDb, apiRateLimits, providerCircuitState, closePool } from "@finnor/db";
import { eq, like } from "drizzle-orm";
import {
  sendResendEmail,
  isAllowlistedRecipient,
  setResendFetchForTesting,
  resendProviderStatus,
} from "../../packages/tools/src/resend";
import { budgetUsage, claimBudget } from "../../packages/tools/src/provider-budget";
import { circuitSnapshot } from "../../packages/tools/src/provider-circuit-breaker";
import { createCredentialContextForTesting } from "@finnor/security";

const DB_URL = process.env.DATABASE_URL ?? "postgres://finnor:finnor@localhost:5432/finnor";
const TENANT = "00000000-0000-4000-8000-0000000000ed";

function resendContext() {
  return createCredentialContextForTesting(TENANT, "resend", {
    apiKey: "test-key-not-real",
    fromAddress: "Finnor <notifications@finnorai.com>",
    allowlistOwnerEmail: "owner@example.com",
  });
}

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

describe.skipIf(!available)("Resend adapter (A3.T5)", () => {
  const originalApiKey = process.env.RESEND_API_KEY;
  const originalOwner = process.env.RESEND_ALLOWLIST_OWNER_EMAIL;
  const originalCap = process.env.RESEND_DAILY_CAP;

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    await migrate(DB_URL);
    process.env.RESEND_API_KEY = "test-key-not-real";
    process.env.RESEND_ALLOWLIST_OWNER_EMAIL = "owner@example.com";
  });
  afterAll(async () => {
    if (originalApiKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = originalApiKey;
    if (originalOwner === undefined) delete process.env.RESEND_ALLOWLIST_OWNER_EMAIL;
    else process.env.RESEND_ALLOWLIST_OWNER_EMAIL = originalOwner;
    if (originalCap === undefined) delete process.env.RESEND_DAILY_CAP;
    else process.env.RESEND_DAILY_CAP = originalCap;
    setResendFetchForTesting(null);
    await closePool();
  });
  beforeEach(async () => {
    await adminDb().delete(apiRateLimits).where(like(apiRateLimits.bucketKey, `budget:${TENANT}:resend:%`));
    await adminDb().delete(apiRateLimits).where(like(apiRateLimits.bucketKey, `budget-reservation:${TENANT}:resend:%`));
    await adminDb().delete(providerCircuitState).where(eq(providerCircuitState.provider, `tenant:${TENANT}:resend`));
    setResendFetchForTesting(null);
  });

  it("allowlists *@finnorai.com and the configured owner address only", () => {
    expect(isAllowlistedRecipient("someone@finnorai.com", resendContext())).toBe(true);
    expect(isAllowlistedRecipient("OWNER@EXAMPLE.COM", resendContext())).toBe(true); // case-insensitive
    expect(isAllowlistedRecipient("random.customer@gmail.com", resendContext())).toBe(false);
  });

  it("blocks a non-allowlisted recipient with an honest, non-throwing result — never a real network call", async () => {
    let calls = 0;
    setResendFetchForTesting((async () => {
      calls++;
      throw new Error("should never be called");
    }) as unknown as typeof fetch);

    const result = await sendResendEmail({ tenantId: TENANT, to: "a.real.customer@gmail.com", subject: "hi", html: "<p>hi</p>" }, resendContext());
    expect(result).toEqual({ sent: false, blocked: true, reason: expect.stringMatching(/not on the pre-launch allowlist/) });
    expect(calls).toBe(0);
  });

  it("sends for real (stubbed fetch) to an allowlisted address and returns the provider's message id", async () => {
    setResendFetchForTesting((async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.to).toEqual(["someone@finnorai.com"]);
      expect(body.from).toMatch(/finnorai\.com/);
      return new Response(JSON.stringify({ id: "resend_msg_123" }), { status: 200 });
    }) as unknown as typeof fetch);

    const result = await sendResendEmail({ tenantId: TENANT, to: "someone@finnorai.com", subject: "Test", html: "<p>Test</p>" }, resendContext());
    expect(result).toEqual({ sent: true, messageId: "resend_msg_123" });
  });

  it("enforces the daily volume cap — the (cap+1)th allowlisted send is blocked, none of them touch the real call once over cap", async () => {
    process.env.RESEND_DAILY_CAP = "2";
    let calls = 0;
    setResendFetchForTesting((async () => {
      calls++;
      return new Response(JSON.stringify({ id: `msg_${calls}` }), { status: 200 });
    }) as unknown as typeof fetch);

    const r1 = await sendResendEmail({ tenantId: TENANT, to: "someone@finnorai.com", subject: "1", html: "1" }, resendContext());
    const r2 = await sendResendEmail({ tenantId: TENANT, to: "someone@finnorai.com", subject: "2", html: "2" }, resendContext());
    const r3 = await sendResendEmail({ tenantId: TENANT, to: "someone@finnorai.com", subject: "3", html: "3" }, resendContext());
    expect(r1.sent).toBe(true);
    expect(r2.sent).toBe(true);
    expect(r3).toEqual({ sent: false, blocked: true, reason: expect.stringMatching(/daily Resend send cap reached/) });
    expect(calls).toBe(2); // the 3rd never reached the real call
    delete process.env.RESEND_DAILY_CAP; // don't leak this test's cap into later tests
  });

  it("agrees with a real open circuit breaker after repeated real-call failures — refuses further attempts", async () => {
    setResendFetchForTesting((async () => new Response("server error", { status: 500 })) as unknown as typeof fetch);

    for (let i = 0; i < 3; i++) {
      await expect(sendResendEmail({ tenantId: TENANT, to: "someone@finnorai.com", subject: "x", html: "x" }, resendContext())).rejects.toThrow();
    }
    const snap = await circuitSnapshot("resend", TENANT);
    expect(snap.state).toBe("open");

    await Promise.all(Array.from({ length: 12 }, () =>
      expect(sendResendEmail({ tenantId: TENANT, to: "someone@finnorai.com", subject: "x", html: "x" }, resendContext()))
        .rejects.toThrow(/degraded/)));
    expect(await budgetUsage(TENANT, "resend", "email")).toBe(3);
    await adminDb().update(providerCircuitState).set({ openedAt: new Date(Date.now() - 61_000) })
      .where(eq(providerCircuitState.provider, `tenant:${TENANT}:resend`));
    setResendFetchForTesting(async () => Response.json({ id: "recovered" }));
    const result = await sendResendEmail({ tenantId: TENANT, to: "someone@finnorai.com", subject: "new", html: "x" }, resendContext());
    expect(result).toEqual({ sent: true, messageId: "recovered" });
    expect((await circuitSnapshot("resend", TENANT)).state).toBe("closed");
    expect(await budgetUsage(TENANT, "resend", "email")).toBe(4);
  });

  it("keeps a lost reply charged and never repeats the handoff", async () => {
    const recipients: string[][] = [];
    setResendFetchForTesting(async (_url, init) => {
      recipients.push(JSON.parse(String(init?.body)).to);
      throw new Error("reply lost");
    });
    await expect(sendResendEmail({ tenantId: TENANT, to: "owner@example.com", subject: "x", html: "x" }, resendContext()))
      .rejects.toThrow("reply lost");
    expect(recipients).toEqual([["owner@example.com"]]);
    expect(await budgetUsage(TENANT, "resend", "email")).toBe(1);
  });

  it("never bills a fraction for a refused all-or-nothing claim", async () => {
    expect(await claimBudget(TENANT, "resend", "email", 2, 3)).toEqual({ allowed: false, used: 0, cap: 2 });
    expect(await claimBudget(TENANT, "resend", "email", 2, 2)).toEqual({ allowed: true, used: 2, cap: 2 });
  });

  it("reports configured:true only when RESEND_API_KEY is set", () => {
    expect(resendProviderStatus(resendContext()).configured).toBe(true);
    expect(resendProviderStatus(null).configured).toBe(false);
  });
});
