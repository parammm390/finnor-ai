// Tenant-wide SSE gateway. Postgres NOTIFY is the existing shared wake signal;
// correctness comes from the tenant-scoped operational_deltas ledger, never from
// process memory or NOTIFY delivery. Business rows remain behind authenticated APIs.

import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { Role, TenantContext } from "@finnor/shared-types";
import { resolveBoundTenantIdentity, AuthVerificationError, assertDeliverySessionTx } from "@finnor/security";
import { getLogger, getRuntimeReleaseMetadata } from "@finnor/tools";
import { readOperationalDeltaSnapshot, readOperationalWatchProof, withTenantClientTransaction, withDatabaseExecutionDeadline } from "@finnor/db";
import { onCentropyEvent } from "./listener";
import { TenantDeltaFanout, StreamViewerError, FANOUT_LIMITS, type StreamViewer } from "./fanout";

type IdentityContext = Omit<TenantContext, "correlationId"> & { viewer?: StreamViewer };

const activeSseResponses = new Set<ServerResponse>();

export function activeSseConnectionCount(): number { return activeSseResponses.size; }

/** ALB deregistration cannot by itself make a persistent SSE request finish.
 * Tell clients to reconnect using their durable cursor, then close locally. */
export function drainSseConnections(): void {
  for (const response of activeSseResponses) {
    if (!response.destroyed) {
      if (response.writableLength >= FANOUT_LIMITS.writableBytes) response.destroy();
      else {
        response.write("event: reconnect\ndata: {}\n\n");
        response.end();
      }
    }
  }
}

function workerCapabilities(): string[] {
  return (process.env.FINNOR_WORKER_CAPABILITIES ?? "jobs,orchestration,computer,event-wake,connection-health,realtime,sse")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

function allowedOrigins(): string[] {
  const configured = process.env.CENTROPY_SSE_ALLOWED_ORIGINS?.trim()
    || process.env.JARVIS_SSE_ALLOWED_ORIGINS?.trim()
    || "http://localhost:3000,https://finnorai.com";
  return configured
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
}

function corsHeaders(requestOrigin: string | undefined): Record<string, string> {
  const origins = allowedOrigins();
  const origin = requestOrigin && origins.includes(requestOrigin) ? requestOrigin : origins[0]!;
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, OPTIONS",
    "access-control-allow-headers": "authorization,last-event-id",
    "access-control-max-age": "86400",
    vary: "origin",
  };
}

async function authenticate(req: IncomingMessage, url: URL): Promise<IdentityContext> {
  if (process.env.AUTH_DEV_BYPASS === "1" && process.env.NODE_ENV !== "production") {
    const tenantId = (req.headers["x-tenant-id"] as string | undefined) ?? url.searchParams.get("tenantId") ?? undefined;
    if (tenantId) {
      const userId = (req.headers["x-user-id"] as string | undefined) ?? url.searchParams.get("userId") ?? "00000000-0000-4000-8000-0000000000aa";
      const role = ((req.headers["x-user-role"] as string | undefined) ?? url.searchParams.get("role") ?? "owner") as Role;
      if (role !== "owner") throw new AuthVerificationError("Workspace unavailable", 403);
      return { tenantId, userId, role };
    }
  }
  const authHeader = req.headers.authorization;
  const token = typeof authHeader === "string" && authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : undefined;
  if (!token) throw new AuthVerificationError("Missing bearer token", 401);
  const { context, email, expiresAt } = await resolveBoundTenantIdentity(token);
  if (context.role !== "owner") throw new AuthVerificationError("Workspace unavailable", 403);
  if (!context.deliverySession || !Number.isFinite(expiresAt)) {
    throw new AuthVerificationError("A verified delivery session is required", 401);
  }
  // Register or renew the verified transport only. An ended session can
  // never return by refreshing the JWT; a different session stays live.
  try {
    await withTenantClientTransaction(context.tenantId, { userId: context.userId },
      client => assertDeliverySessionTx(context, client, true));
  } catch (error) {
    if (error instanceof AuthVerificationError) throw new StreamViewerError();
    throw error;
  }
  return {
    ...context,
    viewer: {
      userId: context.userId,
      role: context.role,
      email,
      expiresAt,
      session: context.deliverySession ? {
        id: context.deliverySession.sessionId,
        subject: context.deliverySession.subject,
      } : undefined,
    },
  };
}

function statusForError(error: unknown): number {
  if (error instanceof AuthVerificationError) return error.status;
  if (error instanceof StreamViewerError) return 403;
  const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : null;
  if (code === "scope_mismatch") return 409;
  if (code === "invalid_cursor") return 400;
  return 503;
}

function handleEvents(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  getTail: (tenantId: string) => TenantDeltaFanout,
  releaseIdle: (tail: TenantDeltaFanout) => void,
): void {
  let disconnected = false;
  res.once("close", () => {
    disconnected = true;
    activeSseResponses.delete(res);
  });
  withDatabaseExecutionDeadline(performance.now() + FANOUT_LIMITS.readMillis, () => authenticate(req, url))
    .then(async (ctx) => {
      if (disconnected || res.destroyed) return;
      const lastHeader = req.headers["last-event-id"];
      const lastEventId = typeof lastHeader === "string" ? lastHeader : undefined;
      const tail = getTail(ctx.tenantId);
      let admission: Awaited<ReturnType<TenantDeltaFanout["prepare"]>>;
      try {
        // Cursor format, scope, retention and high-water are checked against a
        // durable checkpoint before any HTTP 200 headers can be sent.
        admission = await tail.prepare(lastEventId, ctx.viewer);
      } catch (error) {
        releaseIdle(tail);
        throw error;
      }
      if (disconnected || res.destroyed) {
        releaseIdle(tail);
        return;
      }
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
        ...corsHeaders(req.headers.origin),
      });
      res.write(": connected\n\n");
      activeSseResponses.add(res);
      // Register first, then re-read the shared durable tail. A NOTIFY dropped
      // between admission and subscribe is repaired by read-after-subscribe.
      tail.attach(res, admission);
    })
    .catch((error) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (disconnected || res.destroyed) return;
      const message = statusForError(error) === 503 ? "Realtime unavailable" : (error as Error).message;
      res.writeHead(statusForError(error), { "content-type": "application/json", ...corsHeaders(req.headers.origin) });
      res.end(JSON.stringify({ error: message }));
    });
}

export function createSseGateway(): http.Server {
  // One tail per tenant/protocol compatibility scope per gateway instance.
  // Subscriber visibility is checked separately within the shared tenant tail.
  const tails = new Map<string, TenantDeltaFanout>();
  let pollTimer: NodeJS.Timeout | null = null;
  let pollInFlight = false;
  async function applyPoll(snapshot: string | null): Promise<void> {
    type Request = NonNullable<ReturnType<TenantDeltaFanout["pollRequest"]>>;
    // Bound statement input while sharing the same committed check across
    // busy unrelated tenants. Oversize tails keep their scoped reader.
    const batches: Array<Array<{ tail: TenantDeltaFanout; request: Request }>> = [];
    const scoped: typeof batches[number] = [];
    const maxViewers = 512;
    let batch: (typeof batches)[number] = [];
    let viewers = 0;
    for (const tail of tails.values()) {
      const request = tail.pollRequest(snapshot);
      if (!request) continue;
      if (!snapshot || !request.checkpoint.batchProof || request.viewers.length > maxViewers) {
        scoped.push({ tail, request });
        continue;
      }
      if (viewers + request.viewers.length > maxViewers) {
        batches.push(batch);
        batch = [];
        viewers = 0;
      }
      batch.push({ tail, request });
      viewers += request.viewers.length;
    }
    if (batch.length) batches.push(batch);
    await Promise.all(batches.map(async group => {
      if (group.length === 1) {
        scoped.push(group[0]!);
        return;
      }
      try {
        const proof = await readOperationalWatchProof(group.map(entry => entry.request),
          performance.now() + FANOUT_LIMITS.pollMillis / 3);
        group.forEach(({ tail, request }, index) =>
          tail.applyWatchProof(request, proof.snapshot, proof.active[index]!, proof.unchanged.has(index)));
      } catch {
        scoped.push(...group);
      }
    }));
    // Leave room for notifications and fresh admissions. A delayed fallback
    // must never apply an earlier proof over a newer checkpoint.
    let index = 0;
    const reconcileScope = async () => {
      while (index < scoped.length) {
        const { tail } = scoped[index++]!;
        await tail.wake();
      }
    };
    await Promise.all([reconcileScope(), reconcileScope()]);
  }

  function reconcile(): void {
    for (const tail of tails.values()) tail.checkLiveness();
    if (!activeTails() || pollInFlight) return;
    pollInFlight = true;
    // Retain the one-second recovery cadence. A slow or unavailable proof
    // must fall through to the original scoped reads, including after failover.
    void readOperationalDeltaSnapshot(performance.now() + FANOUT_LIMITS.pollMillis / 10)
      .then(applyPoll, () => applyPoll(null))
      .finally(() => { pollInFlight = false; });
  }
  function activeTails(): boolean {
    for (const tail of tails.values()) if (tail.subscriberCount) return true;
    return false;
  }
  function removeTail(tail: TenantDeltaFanout): void {
    if (tails.get(tail.tenantId) !== tail) return;
    tails.delete(tail.tenantId);
    if (!tails.size && pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }
  const getTail = (tenantId: string): TenantDeltaFanout => {
    const current = tails.get(tenantId);
    if (current) return current;
    const tail = new TenantDeltaFanout(
      tenantId,
      () => removeTail(tail),
      (error) => getLogger().error({
        tenantId,
        error: error instanceof Error ? error.name : "WatchFailure",
      }, "[sse] durable tenant tail reconciliation failed"),
    );
    tails.set(tenantId, tail);
    if (!pollTimer) {
      pollTimer = setInterval(reconcile, FANOUT_LIMITS.pollMillis);
      pollTimer.unref();
    }
    return tail;
  };
  const releaseIdle = (tail: TenantDeltaFanout): void => {
    if (tail.inUse) return;
    removeTail(tail);
    tail.dispose();
  };
  const unsubscribe = onCentropyEvent((event) => {
    if (event.kind === "operational_delta") void tails.get(event.tenantId)?.wake(true);
  });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://internal");
    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders(req.headers.origin));
      res.end();
      return;
    }
    if (req.method === "GET" && url.pathname === "/healthz") {
      const release = getRuntimeReleaseMetadata("finnor-worker");
      const capabilities = workerCapabilities();
      const target = process.env.FINNOR_WORKER_RUNTIME === "ec2" && !process.env.ECS_CONTAINER_METADATA_URI_V4
        ? "ec2" : process.env.ECS_CONTAINER_METADATA_URI_V4 ? "legacy" : null;
      res.writeHead(200, {
        "content-type": "application/json",
        "cache-control": "no-store, max-age=0",
        "x-finnor-commit-sha": release.commitSha,
        "x-finnor-build-id": release.buildId,
        "x-finnor-environment": release.environment,
        "x-finnor-version": release.version,
      });
      res.end(JSON.stringify({ ok: true, realtime: true, capabilities, release, target }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/events") {
      handleEvents(req, res, url, getTail, releaseIdle);
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });
  server.on("close", () => {
    unsubscribe();
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
    for (const tail of tails.values()) tail.dispose();
    tails.clear();
  });
  return server;
}
