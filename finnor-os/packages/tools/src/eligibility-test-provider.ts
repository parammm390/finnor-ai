import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { withTenant } from "@finnor/db";
import { z } from "zod";
import { sha256 } from "../../planning/src/canonical";
import { supplierInvocationDeadline } from "../../db/standing-settlement";
import { exactInstant } from "../../db/keyset";
import { supplierRight, type SupplierAttempt } from "./supplier-acceptance";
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
export const awardSchema = z.discriminatedUnion("status", [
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

// Pin both requests and readbacks to the original, committed send. A profile
// withdrawal can stop a new send but must never erase a historical witness key.
async function destination(tenantId: string, integrationId: string, effectId: string, profileDigest: string) {
  const rows = await withTenant(tenantId, async db => (await db.execute<SupplierAttempt & {
    config: unknown; terms: unknown; requestHash: string; effectHash: string; profile: string;
  }>(sql`
    SELECT t.config,e.semantic_hash AS "effectHash",e.effect #>> '{delta,values,providerProfileDigest}' AS profile,
      e.effect #> '{delta,values,supplierRight}' AS terms, o.request_hash AS "requestHash",
      p.id AS "attemptId",i.id AS "invocationId",${exactInstant(sql`i.request_may_have_left_at`)} AS "dispatchedAt",
      ${supplierInvocationDeadline("i")} AS deadline
    FROM finnor_os.tenant_integrations t
    JOIN finnor_os.external_operations o ON o.tenant_id=t.tenant_id AND o.integration_id=t.id AND o.provider=t.binding
    JOIN finnor_os.business_effects e ON e.tenant_id=o.tenant_id AND e.id=o.business_effect_id AND e.domain_action_id=o.domain_action_id
    JOIN finnor_os.provider_operation_attempts p ON p.tenant_id=o.tenant_id AND p.external_operation_id=o.id
    JOIN finnor_os.provider_invocations i ON i.tenant_id=p.tenant_id AND i.provider_operation_attempt_id=p.id
      AND i.provider=o.provider AND i.integration_id=t.id AND i.request_hash=o.request_hash
    LEFT JOIN finnor_os.standing_settlement_commitments c ON c.tenant_id=e.tenant_id AND c.effect_id=e.id
    WHERE t.tenant_id=${tenantId}::uuid AND t.id=${integrationId}::uuid AND e.id=${effectId}::uuid
      AND t.binding=${ELIGIBILITY_TEST_PROVIDER} AND t.mode='emulator' AND i.request_may_have_left_at IS NOT NULL LIMIT 2
  `)).rows);
  const row = rows[0];
  const origin = eligibilityProviderOrigin(row?.config);
  if (rows.length !== 1 || !row || !origin || row.profile !== profileDigest || eligibilityProviderProfileDigest(origin) !== profileDigest) {
    throw new Error("Exact disposable eligibility provider dispatch is unavailable");
  }
  const right = row.terms === null ? null : supplierRight.parse(row.terms);
  if (right && (!row.deadline || row.dispatchedAt >= row.deadline)) {
    throw new Error("Conditional dispatch has no valid committed acceptance window");
  }
  return { row, right, endpoint: origin + (right ? "/conditional-operations" : "/operations") };
}

export async function dispatchEligibilityTestProvider(tenantId: string, integrationId: string, input: z.infer<typeof eligibilityProviderInput>) {
  const { providerProfileDigest, ...request } = input;
  const { row, right, endpoint } = await destination(tenantId, integrationId, request.effectId, providerProfileDigest);
  if (row.effectHash !== request.effectHash || row.requestHash !== createHash("sha256").update(JSON.stringify(input)).digest("hex")) {
    throw new Error("Disposable request differs from the authorized invocation");
  }
  const headers: Record<string, string> = { "content-type": "application/json", "idempotency-key": request.effectId };
  if (right) {
    // The conditional endpoint must atomically consume the revision or
    // permanently close this key. Never retry on the unconditional endpoint.
    headers["if-match"] = '"' + sha256(right) + '"';
    headers["x-attempt-id"] = row.attemptId;
    headers["x-invocation-id"] = row.invocationId;
    headers["x-accept-before"] = row.deadline;
    if (right.schema === "finnor.conditional-rebate.v2") headers["x-dispatched-at"] = row.dispatchedAt;
    headers["x-request-digest"] = sha256(request);
  }
  const response = await fetch(endpoint, {
    method: "POST", headers, body: JSON.stringify(request),
    redirect: "error", signal: AbortSignal.timeout(3000),
  });
  if (!response.ok || !response.body) throw new Error("Disposable eligibility provider did not acknowledge the exercise");
  const receipt = JSON.parse((await brokerResponseBytes(response, 4096)).toString()) as Record<string, unknown>;
  if (receipt.acknowledged !== true) throw new Error("Disposable eligibility provider acknowledgement is unresolved");
  return { acknowledged: true };
}

export async function readEligibilityTestProvider(tenantId: string, integrationId: string, effectId: string, profileDigest: string) {
  const { right, endpoint } = await destination(tenantId, integrationId, effectId, profileDigest);
  const response = await fetch(`${endpoint}/${encodeURIComponent(effectId)}`, {
    redirect: "error", signal: AbortSignal.timeout(3000),
  });
  if (!response.ok || !response.body) return;
  const body: unknown = JSON.parse((await brokerResponseBytes(response, 4096)).toString());
  // The settlement transaction authenticates the witness against its own
  // committed marker before accepting either positive or negative evidence.
  if (right) return z.record(z.string(), z.unknown()).safeParse(body).data;
  const parsed = awardSchema.safeParse(body);
  if (!parsed.success) return;
  if (parsed.data.status === "credit_posted" &&
      (parsed.data.creditPostedOn < parsed.data.rebateScope.servicePeriodEndExclusive
      || parsed.data.creditPostedOn > new Date().toISOString().slice(0, 10))) return;
  return parsed.data;
}
