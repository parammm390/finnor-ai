import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import {
  getPool, PHASE5_CUTOVER_PROTOCOL, queryWithExecutionDeadline, requireProductRuntimeAuthority,
  readProductRuntimeAuthority, type ProductRuntimeAuthoritySnapshot,
} from "@finnor/db";
import {
  bindVerifiedIdentityRow, cachedAsymmetricBearerIdentity, ensureSecretsLoaded, resolveTenantForVerifiedIdentity, verifyBearerToken,
  type AuthenticatedIdentityRow,
} from "@finnor/security";
import type { TenantContext } from "@finnor/shared-types";
import { AuthError, authIdentityError, bearerToken, enforceRateLimit, ipRateLimit, requireContext, resolveCorrelationId } from "./auth";
import { DEFAULT_LIMIT_PER_MINUTE, rateLimitWindowStart, secondsUntilWindowReset } from "./rate-limit";
import {
  currentDealCutsEnabled, prepareSignedCurrentDealCut, type CurrentDealCutRow, type CurrentDealRead,
} from "../../../packages/private-equity/src/company-brain-current-cut";

type SignedContext = { auth: TenantContext; currentCut?: CurrentDealRead | null };
type SignedDealRow = AuthenticatedIdentityRow & Partial<CurrentDealCutRow> & {
  count: number | null;
  ip_count: number;
  runtime_authority: ProductRuntimeAuthoritySnapshot | null;
};

const SIGNED_DEAL_QUERY = `WITH ip_charge AS (
   INSERT INTO finnor_os.api_rate_limits (bucket_key,window_started_at,count)
   SELECT $10::text,$4,1 WHERE $10::text IS NOT NULL
   ON CONFLICT (bucket_key,window_started_at)
   DO UPDATE SET count=finnor_os.api_rate_limits.count+1 RETURNING count
 ), ip AS MATERIALIZED (
   SELECT count FROM ip_charge UNION ALL SELECT 0 WHERE $10::text IS NULL
 ), identity AS MATERIALIZED (
   SELECT i.* FROM ip
   CROSS JOIN LATERAL finnor_os.resolve_authenticated_identity(CASE WHEN ip.count<=$11 THEN $1 END) i
 ), quota AS (
   INSERT INTO finnor_os.api_rate_limits (bucket_key,window_started_at,count)
   SELECT 'tenant:'||i.tenant_id::text,$4,1 FROM identity i
   WHERE i.employee_status='active' AND i.user_role IN ('owner','participant')
     AND ($2::text IS NULL OR (i.user_id::text=$2 AND i.tenant_id::text=$3))
   ON CONFLICT (bucket_key,window_started_at)
   DO UPDATE SET count=finnor_os.api_rate_limits.count+1 RETURNING count
 ), runtime AS MATERIALIZED (
   SELECT a.*,jsonb_build_object('epoch',a.epoch,'state',a.state,
     'activeProductVertical',a.active_product_vertical,'minimumCutoverProtocol',a.minimum_cutover_protocol,
     'waterIntakeFrozenAt',a.water_intake_frozen_at,'waterRetiredAt',a.water_retired_at) AS snapshot
   FROM finnor_os.product_runtime_authority a WHERE a.authority_key='product'
 )
 SELECT i.user_id AS id,i.tenant_id,i.user_role AS role,i.employee_status,i.authority_revision,
   q.count,ip.count AS ip_count,r.snapshot AS runtime_authority,c.*
 FROM ip LEFT JOIN identity i ON true LEFT JOIN quota q ON true LEFT JOIN runtime r ON true
 LEFT JOIN LATERAL finnor_os.read_company_brain_deal_cut(i.tenant_id,i.user_id,
   CASE WHEN q.count<=$5 AND r.epoch>=$6 AND r.minimum_cutover_protocol>=$6
     AND r.active_product_vertical='private_equity' AND r.state IN ('preparing','water_intake_frozen','water_retired')
     AND i.user_role='owner' THEN $7::uuid END,NULL,$8,$9) c ON true`;
const SIGNED_DEAL_QUERY_NAME = "brain-deal-" + createHash("sha256").update(SIGNED_DEAL_QUERY).digest("hex").slice(0, 20);

/** Charge the IP counter before a fresh provider verification. On proof
 * reuse, charge it in the same statement before resolving identity,
 * consuming the tenant quota, or reading the current graph cut. */
export async function requireCompanyBrainContext(req: Request, dealId: Promise<string | null>): Promise<SignedContext> {
  if (!currentDealCutsEnabled() || process.env.RATE_LIMIT_BACKEND === "redis"
    || (process.env.AUTH_DEV_BYPASS === "1" && process.env.NODE_ENV !== "production")) {
    return { auth: await requireContext(req) };
  }
  const root = await dealId;
  const limit = Number(process.env.RATE_LIMIT_PER_MINUTE ?? DEFAULT_LIMIT_PER_MINUTE);
  if (!root || !Number.isSafeInteger(limit) || limit < 0) return { auth: await requireContext(req) };

  await ensureSecretsLoaded();
  const correlationId = resolveCorrelationId(req);
  const token = bearerToken(req);
  const ip = ipRateLimit(req);
  const proof = Number.isSafeInteger(ip.limit) && ip.limit >= 0 ? cachedAsymmetricBearerIdentity(token) : undefined;
  if (!proof) await enforceRateLimit(ip.bucket, ip.limit);
  try {
    const identity = proof ?? await verifyBearerToken(token, { rememberAsymmetricProof: true });
    const current = prepareSignedCurrentDealCut(identity.email, root);
    let row: SignedDealRow | undefined;
    try {
      const result = await queryWithExecutionDeadline<SignedDealRow>(
        getPool(),
        {
          name: SIGNED_DEAL_QUERY_NAME,
          text: SIGNED_DEAL_QUERY,
          values: [identity.email, identity.provider === "workos" ? identity.principalId : null,
            identity.provider === "workos" ? identity.tenantId : null, rateLimitWindowStart(), limit, PHASE5_CUTOVER_PROTOCOL,
            root, current.format, current.knownBody, proof ? ip.bucket : null, proof ? ip.limit : 0],
        },
      );
      row = result.rows[0];
    } catch (error) {
      // A server error aborts the compound statement, including its tenant
      // increment and its bundled IP increment. Replay only the uncharged
      // counter when falling back with the same verified token.
      const state = (error as { code?: string })?.code;
      if (!state || !/^(P0001|42P01|42883|40001|40P01)$/.test(state)) throw error;
      channel("centropy.company-brain.revision").publish({ path: "current-cut-unavailable", code: state });
      if (proof) await enforceRateLimit(ip.bucket, ip.limit);
      const auth = await resolveTenantForVerifiedIdentity(identity);
      await enforceRateLimit(`tenant:${auth.tenantId}`, limit);
      await readProductRuntimeAuthority();
      return { auth: { ...auth, correlationId }, currentCut: null };
    }
    if (row && row.ip_count > (proof ? ip.limit : 0)) {
      throw new AuthError("Rate limit exceeded — slow down and try again shortly.", 429, { "Retry-After": String(secondsUntilWindowReset()) });
    }
    const auth = bindVerifiedIdentityRow(identity, row?.id ? row : undefined);
    if (row?.count == null || row.count > limit) {
      throw new AuthError("Rate limit exceeded — slow down and try again shortly.", 429, { "Retry-After": String(secondsUntilWindowReset()) });
    }
    requireProductRuntimeAuthority(row.runtime_authority);
    return { auth: { ...auth, correlationId }, currentCut: row.revision ? current.accept(row as CurrentDealCutRow) : null };
  } catch (error) {
    throw authIdentityError(error);
  }
}
