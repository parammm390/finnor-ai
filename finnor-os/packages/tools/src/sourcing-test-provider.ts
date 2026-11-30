import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { tenantIntegrations, withTenant } from "@finnor/db";
import { z } from "zod";
import { brokerResponseBytes } from "../../governed-execution/src/broker-io";

/** Disposable loopback receiver for a non-binding test indication. It is never a
 * counterparty, banker or issuer and it confers no exclusivity. */
export const SOURCING_TEST_PROVIDER = "sourcing_indication_test";
export const SOURCING_TEST_TOOL = "submit_sourcing_indication_test";
const minor = z.string().regex(/^(0|[1-9]\d{0,29})$/);
export const sourcingProviderRequest = z.object({
  effectId: z.uuid(), effectHash: z.string().regex(/^[a-f0-9]{64}$/),
  decisionDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  opportunityId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
  currency: z.string().regex(/^[A-Z]{3}$/), indicatedValueMinor: minor,
  indication: z.literal("non_binding_test_only"), exclusivity: z.literal("evidence_hold"),
}).strict();
export const sourcingProviderInput = sourcingProviderRequest.extend({
  providerProfileDigest: z.string().regex(/^[a-f0-9]{64}$/),
});
const receiptSchema = sourcingProviderRequest.extend({ status: z.literal("received") });

export function sourcingProviderOrigin(config: unknown): string | null {
  const origin = config && typeof config === "object" && "origin" in config ? config.origin : null;
  if (typeof origin !== "string" || process.env.NODE_ENV === "production"
      || origin !== process.env.FINNOR_DISPOSABLE_SOURCING_PROVIDER_ORIGIN) return null;
  try {
    const url = new URL(origin), database = new URL(process.env.DATABASE_URL ?? "");
    return url.protocol === "http:" && url.hostname === "127.0.0.1" && url.origin === origin
      && ["127.0.0.1", "localhost", "[::1]"].includes(database.hostname) ? origin : null;
  } catch { return null; }
}

export const sourcingProviderProfileDigest = (origin: string) => createHash("sha256").update(`sourcing:${origin}`).digest("hex");

async function providerOrigin(tenantId: string, integrationId: string, profileDigest: string) {
  const [row] = await withTenant(tenantId, db => db.select({ config: tenantIntegrations.config }).from(tenantIntegrations).where(and(
    eq(tenantIntegrations.tenantId, tenantId), eq(tenantIntegrations.id, integrationId),
    eq(tenantIntegrations.binding, SOURCING_TEST_PROVIDER), eq(tenantIntegrations.mode, "emulator"),
  )).limit(1));
  const origin = sourcingProviderOrigin(row?.config);
  if (!origin || sourcingProviderProfileDigest(origin) !== profileDigest) throw new Error("Exact disposable sourcing provider profile is unavailable");
  return origin;
}

export async function dispatchSourcingTestProvider(tenantId: string, integrationId: string, input: z.infer<typeof sourcingProviderInput>) {
  const { providerProfileDigest, ...request } = input;
  const origin = await providerOrigin(tenantId, integrationId, providerProfileDigest);
  const response = await fetch(`${origin}/operations`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request),
    redirect: "error", signal: AbortSignal.timeout(3000),
  });
  if (!response.ok || !response.body) throw new Error("Disposable sourcing provider did not acknowledge the indication");
  const receipt = JSON.parse((await brokerResponseBytes(response, 4096)).toString()) as Record<string, unknown>;
  if (receipt.acknowledged !== true) throw new Error("Disposable sourcing provider acknowledgement is unresolved");
  return { acknowledged: true };
}

export async function readSourcingTestProvider(tenantId: string, integrationId: string, effectId: string, profileDigest: string) {
  const origin = await providerOrigin(tenantId, integrationId, profileDigest);
  const response = await fetch(`${origin}/operations/${encodeURIComponent(effectId)}`, {
    redirect: "error", signal: AbortSignal.timeout(3000),
  });
  if (!response.ok || !response.body) return;
  const parsed = receiptSchema.safeParse(JSON.parse((await brokerResponseBytes(response, 4096)).toString()));
  return parsed.success ? parsed.data : undefined;
}
