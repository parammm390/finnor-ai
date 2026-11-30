import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { tenantIntegrations, withTenant } from "@finnor/db";
import { z } from "zod";
import { brokerResponseBytes } from "../../governed-execution/src/broker-io";

export const ELIGIBILITY_TEST_PROVIDER = "eligibility_distribution_test";
export const ELIGIBILITY_TEST_TOOL = "dispatch_eligibility_distribution_test";
const minor = z.string().regex(/^(0|[1-9]\d{0,29})$/);
const key = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
export const rebateScopeSchema = z.object({
  operatingEntityId: key, servicePeriodStart: z.iso.date(), servicePeriodEndExclusive: z.iso.date(),
}).strict().refine(scope => scope.servicePeriodStart < scope.servicePeriodEndExclusive);
export const eligibilityProviderRequest = z.object({
  effectId: z.uuid(), effectHash: z.string().regex(/^[a-f0-9]{64}$/),
  decisionDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  contractId: key,
  currency: z.string().regex(/^[A-Z]{3}$/), grossMinor: minor, costMinor: minor,
  rebateScope: rebateScopeSchema.optional(),
}).strict();
export const eligibilityProviderInput = eligibilityProviderRequest.extend({
  providerProfileDigest: z.string().regex(/^[a-f0-9]{64}$/),
});
const awardSchema = z.discriminatedUnion("status", [
  eligibilityProviderRequest.omit({ rebateScope: true }).extend({ status: z.literal("exercised") }),
  eligibilityProviderRequest.extend({
    status: z.literal("credit_posted"), rebateScope: rebateScopeSchema, postedCreditMinor: minor, creditPostedOn: z.iso.date(),
  }),
]);

export function eligibilityProviderOrigin(config: unknown): string | null {
  const origin = config && typeof config === "object" && "origin" in config ? config.origin : null;
  if (typeof origin !== "string" || process.env.NODE_ENV === "production"
      || origin !== process.env.FINNOR_DISPOSABLE_ELIGIBILITY_PROVIDER_ORIGIN) return null;
  try {
    const url = new URL(origin), database = new URL(process.env.DATABASE_URL ?? "");
    return url.protocol === "http:" && url.hostname === "127.0.0.1" && url.origin === origin
      && ["127.0.0.1", "localhost", "[::1]"].includes(database.hostname) ? origin : null;
  } catch { return null; }
}

export const eligibilityProviderProfileDigest = (origin: string) => createHash("sha256").update(origin).digest("hex");

async function providerOrigin(tenantId: string, integrationId: string, profileDigest: string) {
  const [row] = await withTenant(tenantId, db => db.select({ config: tenantIntegrations.config }).from(tenantIntegrations).where(and(
    eq(tenantIntegrations.tenantId, tenantId), eq(tenantIntegrations.id, integrationId),
    eq(tenantIntegrations.binding, ELIGIBILITY_TEST_PROVIDER), eq(tenantIntegrations.mode, "emulator"),
  )).limit(1));
  const origin = eligibilityProviderOrigin(row?.config);
  if (!origin || eligibilityProviderProfileDigest(origin) !== profileDigest) throw new Error("Exact disposable eligibility provider profile is unavailable");
  return origin;
}

export async function dispatchEligibilityTestProvider(tenantId: string, integrationId: string, input: z.infer<typeof eligibilityProviderInput>) {
  const { providerProfileDigest, ...request } = input;
  const origin = await providerOrigin(tenantId, integrationId, providerProfileDigest);
  const response = await fetch(`${origin}/operations`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request),
    redirect: "error", signal: AbortSignal.timeout(3000),
  });
  if (!response.ok || !response.body) throw new Error("Disposable eligibility provider did not acknowledge the exercise");
  const receipt = JSON.parse((await brokerResponseBytes(response, 4096)).toString()) as Record<string, unknown>;
  if (receipt.acknowledged !== true) throw new Error("Disposable eligibility provider acknowledgement is unresolved");
  return { acknowledged: true };
}

export async function readEligibilityTestProvider(tenantId: string, integrationId: string, effectId: string, profileDigest: string) {
  const origin = await providerOrigin(tenantId, integrationId, profileDigest);
  const response = await fetch(`${origin}/operations/${encodeURIComponent(effectId)}`, {
    redirect: "error", signal: AbortSignal.timeout(3000),
  });
  if (!response.ok || !response.body) return;
  const parsed = awardSchema.safeParse(JSON.parse((await brokerResponseBytes(response, 4096)).toString()));
  if (!parsed.success) return;
  if (parsed.data.status === "credit_posted" &&
      (parsed.data.creditPostedOn < parsed.data.rebateScope.servicePeriodEndExclusive
      || parsed.data.creditPostedOn > new Date().toISOString().slice(0, 10))) return;
  return parsed.data;
}
