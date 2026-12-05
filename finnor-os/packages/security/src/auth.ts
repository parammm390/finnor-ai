// Supabase-JWT verification + tenant resolution (§17), extracted out of
// apps/api/lib/auth.ts so B1.T2's SSE gateway (apps/worker, a plain Node HTTP server,
// not a Next.js Request) can authenticate callers the exact same way — one Supabase
// client + one users-table lookup, not two copies of the same logic. apps/api/lib/
// auth.ts's requireContext() now calls into resolveTenantFromBearerToken() below for
// the bearer-token path; its dev-bypass branch, rate limiting, and Sentry tagging stay
// there since those are Next.js-Request-specific concerns, not identity verification.
//
// Deviation from CENTROPY-MAESTRO-PLAN.md §5 B1's "Read: packages/security (JWT verify)"
// line: this logic did not actually live here before B1 — it was inlined inside
// apps/api/lib/auth.ts's requireContext(). Moved here rather than duplicated, which is
// what "Read: packages/security (JWT verify)" implied should already be true.

import { AuthUnknownError, createClient, isAuthRetryableFetchError, type SupabaseClient } from "@supabase/supabase-js";
import { createHash, createPublicKey, verify, type JsonWebKey, type KeyObject } from "node:crypto";
import { getPool, queryWithExecutionDeadline, executionDeadlineMilliseconds } from "@finnor/db";
import type { TenantContext } from "@finnor/shared-types";

import { verifyWorkOSIdentity } from "./workos-auth";

export class AuthVerificationError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

export type IdentityContext = Omit<TenantContext, "correlationId">;

let authClient: SupabaseClient | null = null;
let authClientConfig = "";
// Shorter than auth-js's ten-minute JWKS lifetime. A new provider key lookup
// invalidates these proofs immediately, including one that fails.
const ASYMMETRIC_PROOF_KEY_AGE_MS = 9 * 60_000;
const MAX_BEARER_PROOFS = 128;
type SupabaseIdentity = { provider: "supabase"; email: string; deliverySession?: TenantContext["deliverySession"] };
type ObservedKeys = { request: object; observedAt: number; keys: Map<string, KeyObject> };
let observedKeys: ObservedKeys | undefined;
const bearerProofs = new Map<string, { keys: ObservedKeys; expiresAt: number; identity: SupabaseIdentity }>();

const tokenDigest = (token: string) => createHash("sha256").update(token).digest("hex");

/** Reuse only an immutable token proven under the same current provider
 * keyset. Session status, tenant binding and quota remain database checks. */
export function cachedAsymmetricBearerIdentity(token: string): SupabaseIdentity | undefined {
  if ((process.env.FINNOR_AUTH_PROVIDER ?? "supabase") !== "supabase" || !observedKeys || token.length > 16_384
    || authClientConfig !== `${process.env.SUPABASE_URL}\u0000${process.env.SUPABASE_SERVICE_ROLE_KEY}`) return;
  const now = Date.now();
  if (now < observedKeys.observedAt || now >= observedKeys.observedAt + ASYMMETRIC_PROOF_KEY_AGE_MS) return;
  const proof = bearerProofs.get(tokenDigest(token));
  if (proof?.keys === observedKeys && now < proof.expiresAt) return proof.identity;
}

function rememberAsymmetricBearer(token: string, identity: SupabaseIdentity, alg: string | undefined, kid: string | undefined, exp: number | undefined) {
  const keys = observedKeys;
  const publicKey = alg === "ES256" && kid ? keys?.keys.get(kid) : undefined;
  if (!keys || !publicKey || !exp || !Number.isSafeInteger(exp) || token.length > 16_384) return;
  const [header, payload, signature] = token.split(".");
  // getClaims can fall back to the provider's user endpoint and concurrent
  // refreshes can change the captured epoch. Bind the proof to this key.
  if (!header || !payload || !signature || !verify("sha256", Buffer.from(`${header}.${payload}`),
    { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"))) return;
  if (bearerProofs.size >= MAX_BEARER_PROOFS) bearerProofs.delete(bearerProofs.keys().next().value!);
  bearerProofs.set(tokenDigest(token), { keys, expiresAt: exp * 1000, identity });
}

function supabaseAuthClient(url: string, key: string): SupabaseClient {
  // Reuse one client so auth-js can reuse its cached JWKS. Creating a client for
  // every API read forced a remote /user verification for every Home poll and
  // multiplied one browser session into dozens of auth round trips.
  const config = `${url}\u0000${key}`;
  if (!authClient || authClientConfig !== config) {
    observedKeys = undefined;
    bearerProofs.clear();
    const keySetUrl = `${url.replace(/\/$/, "")}/auth/v1/.well-known/jwks.json`;
    authClient = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { fetch: async (input, init) => {
        // Resolve the active request deadline on each invocation. The cached
        // client/JWKS must not cache one caller's deadline for another caller.
        const milliseconds = executionDeadlineMilliseconds();
        const fetchUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const keyRequest = fetchUrl === keySetUrl && authClientConfig === config
          ? { request: {}, observedAt: Date.now(), keys: new Map<string, KeyObject>() } : null;
        if (keyRequest) observedKeys = keyRequest;
        let response: Response;
        if (milliseconds === null) response = await fetch(input, init);
        else {
          const parent = init?.signal ?? (input instanceof Request ? input.signal : null);
          const timeout = AbortSignal.timeout(milliseconds);
          response = await fetch(input, { ...init, signal: parent ? AbortSignal.any([parent, timeout]) : timeout });
        }
        if (keyRequest && response.ok && observedKeys?.request === keyRequest.request) {
          try {
            const received = await response.clone().json() as { keys?: Array<JsonWebKey & { kid?: string }> };
            for (const jwk of received.keys ?? []) {
              if (jwk.kid && jwk.kty === "EC" && jwk.crv === "P-256" && (jwk.alg === undefined || jwk.alg === "ES256")) {
                keyRequest.keys.set(jwk.kid, createPublicKey({ format: "jwk", key: jwk }));
              }
            }
          } catch {
            keyRequest.keys.clear();
          }
        }
        return response;
      } },
    });
    authClientConfig = config;
  }
  return authClient;
}

/** Verifies a Supabase-issued bearer token and returns the caller's email. Throws
 *  AuthVerificationError (never a bare Error) so every caller can map it to the right
 *  HTTP status without knowing anything about Supabase's own error shape. */
type VerifiedIdentity = SupabaseIdentity
  | { provider: "workos"; email: string; principalId: string; tenantId: string; deliverySession: NonNullable<TenantContext["deliverySession"]> };

export async function verifyBearerToken(token: string, options?: { rememberAsymmetricProof?: boolean }): Promise<VerifiedIdentity> {
  const provider = process.env.FINNOR_AUTH_PROVIDER ?? "supabase";
  if (provider === "workos") {
    try { return { provider: "workos", ...await verifyWorkOSIdentity(token) }; }
    catch { throw new AuthVerificationError("Invalid, unavailable or unlinked WorkOS identity", 401); }
  }
  if (provider !== "supabase") throw new AuthVerificationError("Authentication provider is not configured", 500);
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new AuthVerificationError("Auth is not configured (SUPABASE_URL / key missing)", 500);
  const supabase = supabaseAuthClient(url, key);
  // getClaims verifies asymmetric Supabase JWTs locally after a cached JWKS fetch;
  // it still falls back to the Auth server for symmetric signing. Either path
  // cryptographically validates expiry/signature—this is not decode-and-trust.
  const { data, error } = await supabase.auth.getClaims(token);
  if (error && (isAuthRetryableFetchError(error) || error instanceof AuthUnknownError
    || error.status === 408 || error.status === 429 || (error.status ?? 0) >= 500)) {
    throw new AuthVerificationError("Authentication verification temporarily unavailable", 503);
  }
  const email = data?.claims.email;
  if (error || typeof email !== "string" || !email) throw new AuthVerificationError("Invalid or expired token", 401);
  const claims = data!.claims;
  const subject = claims.sub;
  const sessionId = claims.session_id;
  const expires = claims.exp;
  const deliverySession = typeof subject === "string" && subject.length <= 256
    && typeof sessionId === "string" && /^[a-f0-9-]{36}$/i.test(sessionId)
    && typeof expires === "number" && Number.isSafeInteger(expires)
    && expires * 1000 > Date.now()
    ? { subject, sessionId, expiresAt: new Date(expires * 1000).toISOString() } : undefined;
  const identity: SupabaseIdentity = { provider: "supabase", email, ...(deliverySession ? { deliverySession } : {}) };
  if (options?.rememberAsymmetricProof) rememberAsymmetricBearer(token, identity, data!.header.alg, data!.header.kid, expires);
  return identity;
}

/** Identity → tenant lookup. Outside any withTenant() scope deliberately — tenant
 *  identity is not yet known at this point, it's the bootstrap step. */
export type AuthenticatedIdentityRow = {
  id: string;
  tenant_id: string;
  role: string;
  employee_status: string;
  authority_revision: number;
};

function identityContext(row: AuthenticatedIdentityRow | undefined): IdentityContext | null {
  if (!row) return null;
  if (row.employee_status !== "active") throw new AuthVerificationError("Employee access is suspended", 403);
  if (row.role !== "owner" && row.role !== "participant")
    throw new AuthVerificationError("Product identity is unavailable", 403);
  return { userId: row.id, employeeId: row.id, tenantId: row.tenant_id, role: row.role,
    authorityRevision: Number(row.authority_revision ?? 1) };
}

export async function resolveTenantContextByEmail(email: string): Promise<IdentityContext | null> {
  // The lookup happens before we know which tenant GUC to set. Under the restricted
  // production finnor_app role, direct users-table reads are therefore correctly
  // RLS-empty. The migration's narrowly granted SECURITY DEFINER function returns
  // only this already Supabase-verified email's mapping.
  const { rows } = await queryWithExecutionDeadline<AuthenticatedIdentityRow>(getPool(),
    `SELECT user_id AS id, tenant_id, user_role AS role, employee_status, authority_revision
     FROM finnor_os.resolve_authenticated_identity($1)`,
    [email],
  );
  return identityContext(rows[0]);
}

/** Bearer token → tenant context in one call. No Next.js Request dependency, so any
 *  Node HTTP surface (Next.js route handlers, apps/worker's SSE gateway) can use it. */
export async function resolveTenantFromBearerToken(token: string): Promise<IdentityContext> {
  return resolveTenantForVerifiedIdentity(await verifyBearerToken(token));
}

export async function resolveTenantForVerifiedIdentity(identity: VerifiedIdentity): Promise<IdentityContext> {
  return bindVerifiedIdentity(identity, await resolveTenantContextByEmail(identity.email));
}

export function bindVerifiedIdentityRow(identity: VerifiedIdentity, row: AuthenticatedIdentityRow | undefined): IdentityContext {
  return bindVerifiedIdentity(identity, identityContext(row));
}

function bindVerifiedIdentity(identity: VerifiedIdentity, ctx: IdentityContext | null): IdentityContext {
  if (!ctx) throw new AuthVerificationError("User has no tenant — contact your administrator", 403);
  if (identity.provider === "workos" && (ctx.userId !== identity.principalId || ctx.tenantId !== identity.tenantId)) {
    throw new AuthVerificationError("Identity is not linked to this FINNOR account", 403);
  }
  return { ...ctx, ...(identity.deliverySession ? { deliverySession: identity.deliverySession } : {}) };
}
