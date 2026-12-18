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

import { get as httpGet, type IncomingMessage } from "node:http";
import { get as httpsGet } from "node:https";
import { text } from "node:stream/consumers";
import { AuthUnknownError, createClient, isAuthRetryableFetchError, type SupabaseClient } from "@supabase/supabase-js";
import { checkRequestRead, executionDeadlineMilliseconds, getPool, queryWithExecutionDeadline, requestReadBudget } from "@finnor/db";
import { REQUEST_READ_TIMEOUT_MS, type TenantContext } from "@finnor/shared-types";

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

// Node's native HTTP parser avoids a background Wasm compilation on the
// first abandoned read. Keep per-token verification on the configured origin.
// The Supabase client still owns JWT verification and response interpretation.
async function readAuthUser(endpoint: URL, request: Request, origin: string): Promise<Response> {
  if (endpoint.origin !== origin || request.method !== "GET") throw new Error("Unexpected identity request");
  const get = endpoint.protocol === "https:" ? httpsGet : httpGet;
  const requestHeaders: Record<string, string> = Object.create(null);
  request.headers.forEach((value, key) => { requestHeaders[key] = value; });
  requestHeaders["accept-encoding"] = "identity";
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get(endpoint, { signal: request.signal, headers: requestHeaders }, resolve).once("error", reject);
  });
  const status = response.statusCode;
  if (status !== 200 && (!status || status < 400 || status > 599)) {
    response.destroy();
    throw new Error("Unexpected identity response");
  }
  const headers = new Headers();
  for (const [name, value] of Object.entries(response.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  return new Response(await text(response), { status, headers });
}

function supabaseAuthClient(url: string, key: string): SupabaseClient {
  // Reuse one client so auth-js can reuse its cached JWKS. Creating a client for
  // every API read forced a remote /user verification for every Home poll and
  // multiplied one browser session into dozens of auth round trips.
  const config = `${url}\u0000${key}`;
  if (!authClient || authClientConfig !== config) {
    authClient = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { fetch: async (input, init) => {
        // Resolve the active request deadline on each invocation. The cached
        // client/JWKS must not cache one caller's deadline for another caller.
        const milliseconds = executionDeadlineMilliseconds();
        if (milliseconds === null) return fetch(input, init);
        const parent = init?.signal ?? (input instanceof Request ? input.signal : null);
        const endpoint = new URL(input instanceof Request ? input.url : input);
        // Per-token verification belongs to this caller. A cached JWKS refresh
        // can also supply a different caller's identity verification.
        const owned = requestReadBudget();
        const user = owned && endpoint.pathname.endsWith("/auth/v1/user");
        const deadline = user ? owned.signal : AbortSignal.timeout(owned ? REQUEST_READ_TIMEOUT_MS : milliseconds);
        const signal = parent ? AbortSignal.any([deadline, parent]) : deadline;
        if (user) return readAuthUser(endpoint, new Request(input, { ...init, signal }), new URL(url).origin);
        return fetch(input, { ...init, signal });
      } },
    });
    authClientConfig = config;
  }
  return authClient;
}

/** Verifies a Supabase-issued bearer token and returns the caller's email. Throws
 *  AuthVerificationError (never a bare Error) so every caller can map it to the right
 *  HTTP status without knowing anything about Supabase's own error shape. */
type VerifiedIdentity = { provider: "supabase"; email: string; expiresAt?: number; deliverySession?: TenantContext["deliverySession"] }
  | { provider: "workos"; email: string; principalId: string; tenantId: string; deliverySession: NonNullable<TenantContext["deliverySession"]> };

export async function verifyBearerToken(token: string): Promise<VerifiedIdentity> {
  const provider = process.env.FINNOR_AUTH_PROVIDER ?? "supabase";
  if (provider === "workos") {
    try { return { provider: "workos", ...await verifyWorkOSIdentity(token) }; }
    catch {
      checkRequestRead();
      throw new AuthVerificationError("Invalid, unavailable or unlinked WorkOS identity", 401);
    }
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
  checkRequestRead();
  if (error && (isAuthRetryableFetchError(error) || error instanceof AuthUnknownError
    || error.status === 408 || error.status === 429 || (error.status ?? 0) >= 500)) {
    throw new AuthVerificationError("Authentication verification temporarily unavailable", 503);
  }
  const email = data?.claims.email;
  if (error || typeof email !== "string" || !email) throw new AuthVerificationError("Invalid or expired token", 401);
  const claims = data!.claims;
  const subject = claims.sub;
  const sessionId = claims.session_id;
  const expiresAt = typeof claims.exp === "number" && Number.isSafeInteger(claims.exp) ? claims.exp * 1000 : undefined;
  const deliverySession = typeof subject === "string" && subject.length > 0 && subject.length <= 256
    && typeof sessionId === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(sessionId)
    && expiresAt !== undefined && expiresAt > Date.now() && Number.isFinite(new Date(expiresAt).getTime())
    ? { subject, sessionId, expiresAt: new Date(expiresAt).toISOString() } : undefined;
  return { provider: "supabase", email, expiresAt, ...(deliverySession ? { deliverySession } : {}) };
}

/** Identity → tenant lookup. Outside any withTenant() scope deliberately — tenant
 *  identity is not yet known at this point, it's the bootstrap step. */
export async function resolveTenantContextByEmail(email: string): Promise<IdentityContext | null> {
  // The lookup happens before we know which tenant GUC to set. Under the restricted
  // production finnor_app role, direct users-table reads are therefore correctly
  // RLS-empty. The migration's narrowly granted SECURITY DEFINER function returns
  // only this already Supabase-verified email's mapping.
  const { rows } = await queryWithExecutionDeadline(getPool(),
    `SELECT user_id AS id, tenant_id, user_role AS role, employee_status, authority_revision
     FROM finnor_os.resolve_authenticated_identity($1)`,
    [email],
  );
  const row = rows[0];
  if (!row) return null;
  if (row.employee_status !== "active") throw new AuthVerificationError("Employee access is suspended", 403);
  if (row.role !== "owner" && row.role !== "participant")
    throw new AuthVerificationError("Product identity is unavailable", 403);
  return {
    userId: row.id,
    employeeId: row.id,
    tenantId: row.tenant_id,
    role: row.role,
    authorityRevision: Number(row.authority_revision ?? 1),
  };
}

/** Bearer token → tenant context in one call. No Next.js Request dependency, so any
 *  Node HTTP surface (Next.js route handlers, apps/worker's SSE gateway) can use it. */
export async function resolveTenantFromBearerToken(token: string): Promise<IdentityContext> {
  return (await resolveBoundTenantIdentity(token)).context;
}

/** A streaming caller needs to recheck the same identity on later read cuts. */
export async function resolveBoundTenantIdentity(token: string): Promise<{ context: IdentityContext; email: string; expiresAt?: number }> {
  const identity = await verifyBearerToken(token);
  const ctx = await resolveTenantContextByEmail(identity.email);
  if (!ctx) throw new AuthVerificationError("User has no tenant — contact your administrator", 403);
  if (identity.provider === "workos" && (ctx.userId !== identity.principalId || ctx.tenantId !== identity.tenantId)) {
    throw new AuthVerificationError("Identity is not linked to this FINNOR account", 403);
  }
  return {
    context: { ...ctx, ...(identity.deliverySession ? { deliverySession: identity.deliverySession } : {}) },
    email: identity.email,
    expiresAt: identity.provider === "workos" ? Date.parse(identity.deliverySession.expiresAt) : identity.expiresAt,
  };
}
