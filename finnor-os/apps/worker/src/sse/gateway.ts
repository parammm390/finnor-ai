// Tenant-wide SSE gateway. Postgres NOTIFY is the existing shared wake signal;
// correctness comes from the tenant-scoped operational_deltas ledger, never from
// process memory or NOTIFY delivery. Business rows remain behind authenticated APIs.

import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { Role, TenantContext } from "@finnor/shared-types";
import { resolveTenantFromBearerToken, AuthVerificationError } from "@finnor/security";
import { getLogger, getRuntimeReleaseMetadata } from "@finnor/tools";
import { onCentropyEvent } from "./listener";
import { TenantDeltaFanout, FANOUT_LIMITS } from "./fanout";

type IdentityContext = Omit<TenantContext, "correlationId">;

const HEARTBEAT_MS = 15_000;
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
      return { tenantId, userId, role };
    }
  }
  const authHeader = req.headers.authorization;
  const token = typeof authHeader === "string" && authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : undefined;
  if (!token) throw new AuthVerificationError("Missing bearer token", 401);
  return resolveTenantFromBearerToken(token);
}

function statusForError(error: unknown): number {
  if (error instanceof AuthVerificationError) return error.status;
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
  authenticate(req, url)
    .then(async (ctx) => {
      if (disconnected || res.destroyed) return;
      const lastHeader = req.headers["last-event-id"];
      const lastEventId = typeof lastHeader === "string" ? lastHeader : undefined;
      const tail = getTail(ctx.tenantId);
      let admission: Awaited<ReturnType<TenantDeltaFanout["prepare"]>>;
      try {
        // Cursor format, scope, retention and high-water are checked against a
        // durable checkpoint before any HTTP 200 headers can be sent.
        admission = await tail.prepare(lastEventId);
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
      const message = error instanceof Error ? error.message : "Realtime unavailable";
      res.writeHead(statusForError(error), { "content-type": "application/json", ...corsHeaders(req.headers.origin) });
      res.end(JSON.stringify({ error: message }));
    });
}

export function createSseGateway(): http.Server {
  // One tail per tenant/protocol compatibility scope per gateway instance.
  // The tenant UUID is not shared across principals; the durable scope UUID
  // is checked at every admission and when a tail's checkpoint changes.
  const tails = new Map<string, TenantDeltaFanout>();
  const getTail = (tenantId: string): TenantDeltaFanout => {
    const current = tails.get(tenantId);
    if (current) return current;
    const tail = new TenantDeltaFanout(
      tenantId,
      () => { if (tails.get(tenantId) === tail) tails.delete(tenantId); },
      (error) => getLogger().error({
        tenantId,
        error: error instanceof Error ? error.message : String(error),
      }, "[sse] durable tenant tail reconciliation failed"),
    );
    tails.set(tenantId, tail);
    return tail;
  };
  const releaseIdle = (tail: TenantDeltaFanout): void => {
    if (tail.subscriberCount) return;
    if (tails.get(tail.tenantId) === tail) tails.delete(tail.tenantId);
    tail.dispose();
  };
  const unsubscribe = onCentropyEvent((event) => {
    if (event.kind === "operational_delta") tails.get(event.tenantId)?.wake();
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
    for (const tail of tails.values()) tail.dispose();
    tails.clear();
  });
  return server;
}
