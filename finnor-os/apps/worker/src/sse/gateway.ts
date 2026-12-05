// Tenant-wide SSE gateway. Postgres NOTIFY is the existing shared wake signal;
// correctness comes from the tenant-scoped operational_deltas ledger, never from
// process memory or NOTIFY delivery. Business rows remain behind authenticated APIs.

import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { Role, TenantContext } from "@finnor/shared-types";
import { readOperationalDeltas } from "@finnor/db";
import { resolveTenantFromBearerToken, AuthVerificationError } from "@finnor/security";
import { getLogger, getRuntimeReleaseMetadata } from "@finnor/tools";
import { onCentropyEvent, type CentropyEvent } from "./listener";

type IdentityContext = Omit<TenantContext, "correlationId">;
type DeltaPage = Awaited<ReturnType<typeof readOperationalDeltas>>;

const HEARTBEAT_MS = 15_000;
const activeSseResponses = new Set<ServerResponse>();
type GatewayState = { draining: boolean };
const gateways = new Set<GatewayState>();
const drainWaiters = new Set<() => void>();

export function activeSseConnectionCount(): number { return activeSseResponses.size; }

/** ALB deregistration cannot by itself make a persistent SSE request finish.
 * Close admission, tell clients to reconnect using their durable cursor, and
 * resolve only after response close cleanup observes zero clients.
 * A timeout or a heartbeat expiry is never evidence of a disconnected client. */
export function drainSseConnections(): Promise<void> {
  for (const gateway of gateways) gateway.draining = true;
  const drained = activeSseResponses.size === 0 ? Promise.resolve()
    : new Promise<void>((resolve) => { drainWaiters.add(resolve); });
  for (const response of activeSseResponses) {
    if (!response.destroyed && !response.writableEnded) {
      try {
        response.write("event: reconnect\ndata: {}\n\n");
        response.end();
      } catch { response.destroy(); }
    }
  }
  return drained;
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

function refuseDraining(res: ServerResponse, requestOrigin: string | undefined): void {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(503, { "content-type": "application/json", "retry-after": "1", ...corsHeaders(requestOrigin) });
  res.end(JSON.stringify({ error: "Realtime worker is draining; reconnect using the same cursor" }));
}

function handleEvents(req: IncomingMessage, res: ServerResponse, url: URL, gateway: GatewayState): void {
  if (gateway.draining) { refuseDraining(res, req.headers.origin); return; }
  authenticate(req, url)
    .then(async (ctx) => {
      if (gateway.draining) { refuseDraining(res, req.headers.origin); return; }
      if (res.destroyed || res.writableEnded) return;
      const lastHeader = req.headers["last-event-id"];
      const lastEventId = typeof lastHeader === "string" ? lastHeader : undefined;
      // Resolve/validate before response headers so malformed and cross-tenant
      // cursors fail closed with an ordinary HTTP response.
      let pendingInitial: DeltaPage | null = await readOperationalDeltas(ctx.tenantId, lastEventId);

      // Authentication and initial replay can straddle shutdown. Check admission
      // again before this request becomes a persistent, counted response.
      if (gateway.draining) { refuseDraining(res, req.headers.origin); return; }
      if (res.destroyed || res.writableEnded) return;

      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
        ...corsHeaders(req.headers.origin),
      });
      res.write(": connected\n\n");
      activeSseResponses.add(res);

      let cursor = pendingInitial.cursor;
      let closed = false;
      let draining = false;
      let drainAgain = false;

      const writePage = (page: DeltaPage) => {
        if (closed || gateway.draining || res.destroyed || res.writableEnded) return;
        cursor = page.cursor;
        if (page.status === "resync_required") {
          res.write(`id: ${page.cursor}\n`);
          res.write("event: resync\n");
          res.write(`data: ${JSON.stringify({ status: page.status, cursor: page.cursor })}\n\n`);
          return;
        }
        for (const delta of page.deltas) {
          cursor = delta.cursor;
          res.write(`id: ${delta.cursor}\n`);
          res.write("event: operational_delta\n");
          res.write(`data: ${JSON.stringify(delta)}\n\n`);
        }
      };

      const drain = async () => {
        if (closed || gateway.draining) return;
        if (draining) { drainAgain = true; return; }
        draining = true;
        try {
          do {
            drainAgain = false;
            if (pendingInitial) {
              writePage(pendingInitial);
              pendingInitial = null;
            }
            let page = await readOperationalDeltas(ctx.tenantId, cursor);
            writePage(page);
            while (!closed && !gateway.draining && page.status === "ok" && page.hasMore) {
              page = await readOperationalDeltas(ctx.tenantId, cursor);
              writePage(page);
            }
            // This read happens after subscription and therefore closes the
            // read-before-LISTEN race even when the initial page was empty.
          } while (drainAgain && !closed && !gateway.draining);
        } catch (error) {
          getLogger().error({ tenantId: ctx.tenantId, error: error instanceof Error ? error.message : String(error) }, "[sse] durable delta drain failed");
          if (!closed && !gateway.draining) res.write(`event: resync\ndata: ${JSON.stringify({ status: "resync_required" })}\n\n`);
        } finally {
          draining = false;
        }
      };

      const unsubscribe = onCentropyEvent((event: CentropyEvent) => {
        if (event.tenantId === ctx.tenantId && event.kind === "operational_delta") void drain();
      });
      void drain();

      const heartbeat = setInterval(() => {
        if (!gateway.draining && !res.destroyed && !res.writableEnded) res.write(": heartbeat\n\n");
      }, HEARTBEAT_MS);
      const cleanup = () => {
        if (closed) return;
        closed = true;
        activeSseResponses.delete(res);
        clearInterval(heartbeat);
        unsubscribe();
        if (activeSseResponses.size === 0) {
          for (const resolve of drainWaiters) resolve();
          drainWaiters.clear();
        }
      };
      res.on("close", cleanup);
      // An error invalidates this stream; observe its actual close before
      // removing the positive connection evidence used by scale-in safety.
      res.on("error", () => res.destroy());
    })
    .catch((error) => {
      if (res.headersSent || res.destroyed || res.writableEnded) return;
      const message = error instanceof Error ? error.message : "Realtime unavailable";
      res.writeHead(statusForError(error), { "content-type": "application/json", ...corsHeaders(req.headers.origin) });
      res.end(JSON.stringify({ error: message }));
    });
}

export function createSseGateway(): http.Server {
  const gateway: GatewayState = { draining: false };
  gateways.add(gateway);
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
      res.writeHead(gateway.draining ? 503 : 200, {
        "content-type": "application/json",
        "cache-control": "no-store, max-age=0",
        "x-finnor-commit-sha": release.commitSha,
        "x-finnor-build-id": release.buildId,
        "x-finnor-environment": release.environment,
        "x-finnor-version": release.version,
      });
      res.end(JSON.stringify({ ok: !gateway.draining, realtime: true, capabilities, release }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/events") {
      handleEvents(req, res, url, gateway);
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });
  server.on("close", () => gateways.delete(gateway));
  return server;
}
