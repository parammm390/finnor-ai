// Server-side proxy between the public /centropy marketing page and the finnor-os API.
// The finnor-os backend requires a real Supabase bearer token in production (header-
// based demo auth is intentionally disabled there). Phase 1.4: private paths now
// forward the CALLER's own bearer token verbatim — the backend's own requireContext/
// canApprove RBAC is the sole authorizer, this file makes no authorization decisions
// beyond "is there a token at all" and "is this path on the allowlist". Only the
// non-tenant health/liveness path accepts anonymous requests.
import { ApiRequestError, readByteBody, readTextBody } from "@/lib/api/request"
import { setTimeout as wait } from "node:timers/promises"
import { NextRequest } from "next/server"
import { z } from "zod"
import { getServiceToken } from "@/lib/centropy/proxy-auth"
import { startupReadTimeout } from "@/lib/centropy/workspace-timeout"
import { resolveProductRoute, type ProductCapability } from "@/lib/centropy/capability-manifest"
import { CENTROPY_PROXY_READ_TIMEOUT_MS, CENTROPY_PROXY_W3_WORK_READ_TIMEOUT_MS, CENTROPY_PROXY_WRITE_TIMEOUT_MS } from "./proxy-config"
import { oauthRequestCookie, oauthResponseHeaders, oauthStartBody, oauthTransport } from "@/lib/centropy/oauth-transport"
import { isRequestOwnedRead, REQUEST_READ_DEADLINE_HEADER, REQUEST_READ_LOCK_RETRY, REQUEST_READ_LOCK_RETRY_HEADER } from "../../../../../finnor-os/packages/shared-types/src/request-read"

const readLockRetryDelayMs = 32

// Resolve this per request so a warmed serverless module cannot retain an old
// upstream URL after configuration changes, and so the boundary is easy to test.
function osApi(): string | undefined {
  return process.env.FINNOR_OS_API_URL ?? process.env.NEXT_PUBLIC_OS_API_URL
}

function isPublicGet(segments: string[]): boolean {
  const [a] = segments
  if (segments.length === 1 && a === "health") return true
  return false
}

// --- Boundary validation (§0.3.1): path segments and query params are constrained to
// a safe shape before anything downstream (the allowlist checks, the upstream fetch)
// ever sees them. The backend has its own zod schemas per route (e.g. AuditQuerySchema)
// — this is a proxy-layer floor, not a replacement for that.
const SegmentSchema = z.string().min(1).max(160).regex(/^[a-zA-Z0-9_-]+$/);
const QueryValueSchema = z.string().max(2_048).regex(/^[^\r\n]*$/);
const QueryKeySchema = z.string().min(1).max(40).regex(/^[a-zA-Z0-9_]+$/);

function validSegments(segments: string[]): boolean {
  return segments.length > 0 && segments.length <= 8 && segments.every((s) => SegmentSchema.safeParse(s).success);
}

function validQuery(url: URL): boolean {
  if (url.search.length > 32_768 || url.searchParams.size > 250) return false;
  for (const [key, value] of url.searchParams) {
    if (!QueryKeySchema.safeParse(key).success) return false;
    if (!QueryValueSchema.safeParse(value).success) return false;
  }
  return true;
}

// --- Per-IP rate limiting on the public (keyless) tier only. Best-effort: an
// in-memory sliding window scoped to one warm serverless instance, not a distributed
// guarantee — proportionate here because the public tier is aggregate-only, no PII,
// and this is defense-in-depth against abuse, not the primary auth control.
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 60;
const rateBuckets = new Map<string, { count: number; windowStart: number }>();

function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  const bucket = rateBuckets.get(ip);
  if (!bucket || now - bucket.windowStart > RATE_LIMIT_WINDOW_MS) {
    rateBuckets.set(ip, { count: 1, windowStart: now });
    return true;
  }
  bucket.count += 1;
  return bucket.count <= RATE_LIMIT_MAX;
}

function clientIp(req: NextRequest): string {
  return req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? req.headers.get("x-real-ip") ?? "unknown";
}

function proxyError(error: string, status: number): Response {
  return Response.json({ error }, { status, headers: { "cache-control": "no-store" } });
}

function hasBearer(req: NextRequest): string | null {
  const value = req.headers.get("authorization");
  return value && /^Bearer\s+\S+$/.test(value) ? value : null;
}

function hasTestKey(req: NextRequest): boolean {
  const configured = process.env.CENTROPY_ADMIN_KEY;
  return process.env.NODE_ENV !== "production" && process.env.CENTROPY_TEST_MODE === "1" && Boolean(configured) && req.headers.get("x-centropy-key") === configured;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error("Centropy proxy auth timed out")), timeoutMs);
      }),
    ]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

async function doForward(
  req: NextRequest,
  segments: string[],
  method: "GET" | "POST" | "PUT" | "DELETE",
  authorization?: string,
  capability?: ProductCapability | null,
): Promise<Response> {
  const upstreamBase = osApi();
  if (!upstreamBase) return proxyError("Centropy proxy is not configured", 500);

  let url: URL;
  try {
    url = new URL(`${upstreamBase}/api/${segments.join("/")}`);
  } catch {
    return proxyError("Centropy proxy is misconfigured", 500);
  }
  req.nextUrl.searchParams.forEach((v, k) => url.searchParams.append(k, v));

  const correlationId = crypto.randomUUID();
  const trace = process.env.FINNOR_Z0_MOUNT_READ_TRACE === "1"
    && segments.length === 2 && segments[0] === "company-brain" && method === "POST"
    && ["projection", "application-projection", "institution-read", "institution-sources"].includes(segments[1]!)
    ? { id: correlationId, startedAt: Date.now() } : null;
  const traced = (response: Response) => {
    response.headers.set("x-correlation-id", correlationId);
    if (trace) {
      response.headers.set("x-finnor-native-read-id", trace.id);
      console.info(JSON.stringify({ event: "Z0_MOUNT_PROXY_READ", ...trace, route: segments[1],
        status: response.status, elapsedMs: Date.now() - trace.startedAt }));
    }
    return response;
  };
  const controller = new AbortController();
  const connection = oauthTransport(req, method, segments);
  // OAuth callbacks consume one-time authorization state even though they use GET.
  const cancelOnDisconnect = method === "GET" && !connection
    && (capability?.classification === "READ" || isPublicGet(segments));
  const ownedRead = capability?.classification === "READ" && isRequestOwnedRead(method, segments);
  const signal = cancelOnDisconnect || ownedRead ? AbortSignal.any([controller.signal, req.signal]) : controller.signal;
  const localTimeout = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ? startupReadTimeout(method, segments.join("/")) : null
  const timeoutMs = localTimeout ?? (capability?.routePattern === "real-world-services/read" && capability.timeoutClass === "READ"
    ? CENTROPY_PROXY_W3_WORK_READ_TIMEOUT_MS
    : capability
    ? capability.timeoutClass === "WRITE" ? CENTROPY_PROXY_WRITE_TIMEOUT_MS : CENTROPY_PROXY_READ_TIMEOUT_MS
    : method === "GET" ? CENTROPY_PROXY_READ_TIMEOUT_MS : CENTROPY_PROXY_WRITE_TIMEOUT_MS);
  let handedOff = false;
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  const retryReadLock = ownedRead && (segments[0] === "works" || segments[1] === "projection");
  const deadlineAt = Date.now() + timeoutMs;
  const init: RequestInit = {
    method,
    headers: {
      ...(authorization ? { authorization } : {}),
      ...(trace ? { "x-finnor-native-read-id": trace.id } : {}),
      "x-correlation-id": correlationId,
      ...(ownedRead ? { [REQUEST_READ_DEADLINE_HEADER]: String(deadlineAt) } : {}),
      ...(retryReadLock ? { [REQUEST_READ_LOCK_RETRY_HEADER]: REQUEST_READ_LOCK_RETRY } : {}),
      "content-type": "application/json",
    },
    cache: "no-store",
    signal,
  };
  try {
    if (connection) {
      init.redirect = "manual";
      const cookie = oauthRequestCookie(req, connection);
      if (cookie) init.headers = { ...init.headers, cookie };
    }
    const compressedAllocation = method === "POST" && capability?.routePattern === "allocations/clear" &&
      req.headers.get("content-encoding")?.toLowerCase() === "gzip";
    const upload = method === "POST" && capability?.routePattern === "documents/:id/artifact/upload";
    const pdf = method === "POST" && capability?.routePattern === "capabilities/runs" && req.headers.get("content-type") === "application/octet-stream";
    if (upload || pdf) {
      const scope = url.searchParams;
      const keys = pdf ? ["uploadId","sha256"] : ["workId","inputId","expectedHead","sha256"];
      const length = req.headers.get("content-length");
      if (!req.body || req.headers.get("content-type") !== "application/octet-stream" ||
          req.headers.has("content-encoding") || !length || !/^[1-9][0-9]{0,9}$/.test(length) ||
          scope.size !== keys.length || keys.some(key => scope.getAll(key).length !== 1) ||
          !/^[0-9a-f]{64}$/.test(scope.get("sha256") ?? "")) return proxyError("Invalid upload", 400);
      // Same ceiling as ARTIFACT_LIMITS.bytes. Never decode Office content as text.
      if (Number(length) > 10_485_760) return proxyError("Upload too large", 413);
      const stop = AbortSignal.any([req.signal, controller.signal]);
      init.signal = stop;
      init.redirect = "error";
      const reader = req.body.getReader();
      const cancel = () => { void reader.cancel().catch(() => undefined); };
      stop.addEventListener("abort", cancel, { once: true });
      try {
        const bytes = new Uint8Array(Number(length));
        let offset = 0;
        for (;;) {
          stop.throwIfAborted();
          const part = await reader.read();
          if (part.done) break;
          if (offset + part.value.byteLength > bytes.byteLength) {
            cancel();
            return proxyError("Upload length mismatch", 400);
          }
          bytes.set(part.value, offset);
          offset += part.value.byteLength;
        }
        stop.throwIfAborted();
        if (offset !== bytes.byteLength) return proxyError("Upload length mismatch", 400);
        init.headers = { ...init.headers, "content-type":"application/octet-stream", "content-length":length };
        init.body = bytes.buffer;
      } finally {
        stop.removeEventListener("abort", cancel);
        reader.releaseLock();
      }
    } else if (compressedAllocation) {
      init.headers = { ...init.headers, "content-encoding": "gzip" };
      init.body = await readByteBody(req, 2 * 1024 * 1024);
    } else if (method === "POST" || method === "PUT" || method === "DELETE") {
      let body: string;
      if (segments.length === 2 && segments[0] === "company-brain" && [
        "z1-reserve-original-budget","z1-submit-shared-work","z1-read-shared-work",
        "z1-admit-shared-work","z1-project-original-work","z1-cancel-shared-work",
      ].includes(segments[1]!)) {
        const maximum = 134217728, reader = req.body?.getReader();
        if (!reader) return proxyError("JSON request body required", 400);
        const chunks: Uint8Array[] = []; let bytes = 0;
        const deadline = new AbortController(), timer = setTimeout(() => deadline.abort(), 5000);
        const expired = new Promise<never>((_resolve,reject) => deadline.signal.addEventListener("abort",() => {
          void reader.cancel().catch(() => undefined); reject(new Error("Z1 body deadline"));
        },{once:true}));
        try {
          for (;;) {
            const chunk = await Promise.race([reader.read(),expired]); if (chunk.done) break;
            bytes += chunk.value.byteLength;
            if (bytes > maximum) return proxyError("Request body too large", 413);
            chunks.push(chunk.value);
          }
          body = new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks));
        } catch { return proxyError("Bounded JSON body unavailable", 400); }
        finally { clearTimeout(timer); await reader.cancel().catch(() => undefined); reader.releaseLock(); }
      } else {
        body = await readTextBody(req, 2_000_000);
      }
      let parsed: unknown;
      try { parsed = JSON.parse(body.length > 0 ? body : "{}"); } catch { return proxyError("Invalid JSON body", 400); }
      init.body = connection?.step === "start" ? JSON.stringify(oauthStartBody(parsed, connection)) : body.length > 0 ? body : "{}";
    }
    let upstream = await fetch(url.toString(), init);
    if (retryReadLock && upstream.status === 503 && upstream.headers.get(REQUEST_READ_LOCK_RETRY_HEADER) === REQUEST_READ_LOCK_RETRY) {
      // The API has already returned the snapshot's connection. Keep the caller's
      // original deadline and retry once, with the ordinary locking behavior.
      await upstream.body?.cancel();
      await wait(readLockRetryDelayMs, undefined, { signal: init.signal ?? undefined });
      const retryHeaders = new Headers(init.headers);
      retryHeaders.delete(REQUEST_READ_LOCK_RETRY_HEADER);
      upstream = await fetch(url.toString(), { ...init, headers: retryHeaders });
    }
    const headers = new Headers({
      "content-type": upstream.headers.get("content-type") ?? "application/json",
      "cache-control": "no-store",
      ...(upstream.headers.get("content-disposition") ? { "content-disposition": upstream.headers.get("content-disposition")! } : {}),
    });
    if ([401,403].includes(upstream.status) && upstream.headers.get("x-finnor-identity-state") === "denied") headers.set("x-finnor-identity-state", "denied");
    if (upstream.headers.get("retry-after")) headers.set("retry-after", upstream.headers.get("retry-after")!);
    if (connection) oauthResponseHeaders(req, connection, upstream, headers);
    const digest = upstream.headers.get("x-finnor-document-sha256");
    if (method === "GET" && segments.length === 2 && segments[0] === "works" && upstream.status === 200 &&
        ["deal-memo", "deal-deck"].includes(url.searchParams.get("export") ?? "")) {
      const execution = upstream.headers.get("x-finnor-closing-query");
      if (execution && /^[0-9a-f-]{36}$/i.test(execution)) headers.set("x-finnor-closing-query", execution);
      if (digest && /^[a-f0-9]{64}$/.test(digest)) headers.set("x-finnor-document-sha256", digest);
      headers.set("x-content-type-options", "nosniff");
    }
    if (method === "GET" && segments.length === 2 && segments[0] === "documents" &&
        url.searchParams.has("versionId") && upstream.status === 200 && upstream.body && digest && /^[0-9a-f]{64}$/.test(digest)) {
      const reader = upstream.body.getReader();
      const finish = () => {
        clearTimeout(timeoutId);
        signal.removeEventListener("abort", abort);
      };
      const cancel = (reason: unknown) => {
        finish();
        void reader.cancel(reason).catch(() => {});
      };
      const abort = () => cancel(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) { abort(); signal.throwIfAborted(); }
      const stream = new ReadableStream<Uint8Array>({
        async pull(target) {
          try {
            signal.throwIfAborted();
            const result = await reader.read();
            signal.throwIfAborted();
            if (result.done) { finish(); target.close(); }
            else target.enqueue(result.value);
          } catch (error) { cancel(error); target.error(error); }
        },
        cancel,
      }, { highWaterMark: 0 });
      headers.set("x-finnor-document-sha256", digest);
      headers.set("x-content-type-options", "nosniff");
      const response = new Response(stream, { headers });
      handedOff = true;
      return traced(response);
    }
    // Keep the proxy byte-preserving even though active P8 projections are JSON.
    const body = [204, 205, 304].includes(upstream.status) ? null : await upstream.arrayBuffer();
    return traced(new Response(body, {
      status: upstream.status,
      headers,

    }));
  } catch (error) {
    if (error instanceof ApiRequestError) return traced(proxyError(error.message, error.status));
    if (controller.signal.aborted) {
      return traced(proxyError(`Centropy backend timed out after ${timeoutMs / 1000} seconds`, 504));
    }
    if (ownedRead && req.signal.aborted) return traced(proxyError("Read cancelled", 499));
    if (cancelOnDisconnect && req.signal.aborted) return traced(new Response(null, { status: 499 }));
    // Keep upstream failures as stable retryable boundary responses. Letting a
    // rejected fetch escape turns a recoverable outage into an opaque Next.js 500.
    return traced(proxyError("Centropy backend is unavailable", 502));
  } finally {
    if (!handedOff) clearTimeout(timeoutId);
  }
}

async function forwardPublic(req: NextRequest, segments: string[]): Promise<Response> {
  // finnor-os exposes /health without authentication. Do not make liveness
  // depend on the optional shared service-account credentials.
  if (segments.length === 1 && segments[0] === "health") return doForward(req, segments, "GET");
  let token: string;
  try {
    token = await withTimeout(getServiceToken(), CENTROPY_PROXY_READ_TIMEOUT_MS);
  } catch (error) {
    if (error instanceof Error && error.message === "Centropy proxy auth timed out") {
      return proxyError(`Centropy proxy auth timed out after ${CENTROPY_PROXY_READ_TIMEOUT_MS / 1000} seconds`, 504);
    }
    return proxyError("Centropy proxy auth unavailable", 502);
  }
  return doForward(req, segments, "GET", `Bearer ${token}`);
}

async function forwardTest(req: NextRequest, segments: string[], method: "GET" | "POST" | "PUT" | "DELETE", capability: ProductCapability): Promise<Response> {
  try {
    const token = await withTimeout(getServiceToken(), method === "GET" ? CENTROPY_PROXY_READ_TIMEOUT_MS : CENTROPY_PROXY_WRITE_TIMEOUT_MS);
    return doForward(req, segments, method, `Bearer ${token}`, capability);
  } catch (error) {
    if (error instanceof Error && error.message === "Centropy proxy auth timed out") {
      return proxyError(`Centropy proxy auth timed out after ${(method === "GET" ? CENTROPY_PROXY_READ_TIMEOUT_MS : CENTROPY_PROXY_WRITE_TIMEOUT_MS) / 1000} seconds`, 504);
    }
    return proxyError("Centropy test-mode owner session unavailable", 502);
  }
}

// Next 16's route contract supplies dynamic params asynchronously. Keep the
// exported handlers exact so generated production route types fail closed on drift.
type CentropyRouteContext = { params: Promise<{ path: string[] }> };

export async function GET(req: NextRequest, { params }: CentropyRouteContext): Promise<Response> {
  const segments = (await params).path;
  if (!validSegments(segments) || !validQuery(req.nextUrl)) return proxyError("Invalid request", 400);

  if (isPublicGet(segments)) {
    // "Public" means an anonymous caller is allowed to fall back to the narrowly
    // scoped service identity. It must not replace a real caller's identity: doing
    // so made authenticated Home reads resolve under another role/tenant.
    const callerAuth = hasBearer(req);
    if (callerAuth) return doForward(req, segments, "GET", callerAuth);
    if (!checkRateLimit(clientIp(req))) return proxyError("Rate limit exceeded — slow down and try again shortly.", 429);
    return forwardPublic(req, segments);
  }

  const capability = resolveProductRoute("GET", segments);
  if (!capability) return proxyError("Not found", 404);
  if (oauthTransport(req, "GET", segments)?.step === "callback") {
    if (!checkRateLimit(clientIp(req))) return proxyError("Rate limit exceeded — slow down and try again shortly.", 429);
    // Providers return the browser without a bearer header. The owner consumes
    // its one-time state (and Google's browser PKCE cookie) to authenticate it.
    return doForward(req, segments, "GET", undefined, capability);
  }
  if (hasTestKey(req)) return forwardTest(req, segments, "GET", capability);
  const auth = hasBearer(req);
  if (!auth) return proxyError("Sign in required", 401);
  return doForward(req, segments, "GET", auth, capability);
}

export async function POST(req: NextRequest, { params }: CentropyRouteContext): Promise<Response> {
  const segments = (await params).path;
  if (!validSegments(segments) || !validQuery(req.nextUrl)) return proxyError("Invalid request", 400);
  const capability = resolveProductRoute("POST", segments);
  if (!capability) return proxyError("Not found", 404);

  if (capability.routePattern !== "documents/:id/artifact/upload" && req.headers.get("content-type") !== "application/octet-stream" && hasTestKey(req)) return forwardTest(req, segments, "POST", capability);
  const auth = hasBearer(req);
  if (!auth) return proxyError("Sign in required", 401);
  return doForward(req, segments, "POST", auth, capability);
}

export async function PUT(req: NextRequest, { params }: CentropyRouteContext): Promise<Response> {
  const segments = (await params).path;
  if (!validSegments(segments) || !validQuery(req.nextUrl)) return proxyError("Invalid request", 400);
  const capability = resolveProductRoute("PUT", segments);
  if (!capability) return proxyError("Not found", 404);
  if (hasTestKey(req)) return forwardTest(req, segments, "PUT", capability);
  const auth = hasBearer(req);
  if (!auth) return proxyError("Sign in required", 401);
  return doForward(req, segments, "PUT", auth, capability);
}

export async function DELETE(req: NextRequest, { params }: CentropyRouteContext): Promise<Response> {
  const segments = (await params).path;
  if (!validSegments(segments) || !validQuery(req.nextUrl)) return proxyError("Invalid request", 400);
  const capability = resolveProductRoute("DELETE", segments);
  if (!capability) return proxyError("Not found", 404);
  if (hasTestKey(req)) return forwardTest(req, segments, "DELETE", capability);
  const auth = hasBearer(req);
  if (!auth) return proxyError("Sign in required", 401);
  return doForward(req, segments, "DELETE", auth, capability);
}
