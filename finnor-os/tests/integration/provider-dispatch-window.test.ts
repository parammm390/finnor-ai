import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { closePool, providerInvocations, withTenant } from "@finnor/db";
import { migrate } from "../../packages/db/migrate";
import { seed, SEED_TENANT_ID as tenantId } from "../../packages/db/seed";
import {
  claimOwnedExternalOperation, markProviderRequestMayHaveLeft, prepareProviderInvocation,
  recordProviderInvocationFailure, type ExternalOperationContract,
} from "../../packages/tools/src/idempotent-call";

const url = process.env.DATABASE_URL;
const local = url && process.env.NODE_ENV === "test" && ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
const provider = "deterministic_fault_provider";
async function fixture() {
  const key = randomUUID(), requestHash = createHash("sha256").update(key).digest("hex");
  const contract: ExternalOperationContract = {
    protocolVersion: 2, verification: "readback", sourceTruthRequired: false,
    retrySafety: "provider_idempotent", idempotency: { mode: "provider_key", scope: "window", ttlMs: 2_000 },
  };
  async function claim() {
    const result = await claimOwnedExternalOperation(tenantId, { type: "system_job", key },
      key, requestHash, provider, undefined, undefined, contract);
    if (!result.claimed) throw Error("Expected eligible original operation");
    return { providerOperationAttemptId: result.providerOperationAttemptId, tenantId, provider, requestHash,
      providerIdempotencyKey: result.operation.providerIdempotencyKey!,
      providerIdempotencyScope: result.operation.providerIdempotencyScope!,
      providerIdempotencyExpiresAt: result.operation.providerIdempotencyExpiresAt! };
  }
  return claim;
}

describe.skipIf(!local)("provider invocation at the last local write", () => {
  beforeAll(async () => { await migrate(url); await seed(url); });
  afterAll(closePool);

  it("refuses an ambiguous retry when the destination guarantee expires inside admission", async () => {
    const claim = await fixture();
    const initial = await claim();
    const first = await prepareProviderInvocation(initial, 1);
    await markProviderRequestMayHaveLeft(tenantId, first);
    await recordProviderInvocationFailure(initial, first, { kind: "lost", message: "unknown", definitePreDispatch: false });
    const retry = await claim();
    const next = await prepareProviderInvocation(retry, 1);
    await expect(markProviderRequestMayHaveLeft(tenantId, next, undefined, async client => {
      await client.query("SELECT pg_sleep(greatest(0, extract(epoch from $1::timestamptz-clock_timestamp()))+0.01)",
        [retry.providerIdempotencyExpiresAt]);
    })).rejects.toThrow(/safe-repeat window/);
    for (const id of [first, next]) {
      const [row] = await withTenant(tenantId, db => db.select().from(providerInvocations).where(eq(providerInvocations.id, id)));
      expect(row?.outcome).toBe(id === first ? "unknown_outcome" : "prepared");
      expect(Boolean(row?.requestMayHaveLeftAt)).toBe(id === first);
    }
  });

  it.each(["requestHash", "provider", "providerIdempotencyKey"] as const)("refuses a different %s", async field => {
    const initial = await (await fixture())();
    const changed = { ...initial, [field]: "f".repeat(64) };
    const id = await prepareProviderInvocation(changed, 1);
    await expect(markProviderRequestMayHaveLeft(tenantId, id)).rejects.toThrow(/fence/);
  });
});

it("preserves a closed-key read without hashing nonexistent credit fields or authorizing replay", async () => {
  const { observeDelegatedEffect } = await import("../../packages/orchestration/src/external-observation");
  const businessEffectId = randomUUID();
  const read = { tenantId, businessEffectId, integrationId: randomUUID(), externalId: businessEffectId,
    provider: "eligibility_distribution_test" as const, externalObjectType: "portfolio_service_rebate_credit",
    evidence: { mechanism: "read_after_write" as const }, observedAt: new Date().toISOString(),
    expected: { effectId: businessEffectId, status: "credit_posted", postedCreditMinor: "3200" } };
  const negative = { effectId: businessEffectId, status: "closed_unaccepted", reason: "withdrawn", keyPermanentlyClosed: true };
  expect(observeDelegatedEffect({ ...read, observed: negative })).toMatchObject({
    classification: "divergent", observed: negative, mismatches: [{ path: "status", observed: "closed_unaccepted" }],
  });
  expect(observeDelegatedEffect({ ...read, observed: { effectId: businessEffectId } }).classification).toBe("unknown");
});
