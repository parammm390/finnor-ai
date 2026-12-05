import http, { type IncomingMessage, type ClientRequest, type Server } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  authenticate: vi.fn(), read: vi.fn(), ready: vi.fn(),
  subscriptions: new Set<(event: unknown) => void>(),
  beats: [] as { meta: { draining: boolean; activeSseConnections: number } }[],
  revocations: [] as unknown[][],
  log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));
vi.mock("@finnor/security", () => ({
  resolveTenantFromBearerToken: fixture.authenticate,
  AuthVerificationError: class extends Error { constructor(message: string, public status: number) { super(message); } },
}));
vi.mock("@finnor/db", () => ({
  CURRENT_MIGRATION_HEAD: "fixture.sql", readOperationalDeltas: fixture.read,
  parseWorkloadClass: (value: string) => value,
  workerHeartbeat: { id: "id" },
  adminDb: () => ({ insert: () => ({ values: (row: { meta: { draining: boolean; activeSseConnections: number } }) => ({
    onConflictDoUpdate: async () => { fixture.beats.push(structuredClone(row)); },
  }) }) }),
  getPool: () => ({ query: async (_sql: string, values: unknown[]) => {
    fixture.revocations.push(values); return { rows: [], rowCount: 1 };
  } }),
  recordCutoverCompatibleHeartbeats: fixture.ready,
}));
vi.mock("@finnor/tools", () => ({
  getLogger: () => fixture.log, describeLLMReadiness: () => ({ configured: true }),
  getRuntimeReleaseMetadata: () => ({ commitSha: "a".repeat(40), buildId: "fixture", version: "fixture", environment: "test", source: "test" }),
}));
vi.mock("../../apps/worker/src/queue", () => ({ workerConcurrency: () => 3 }));
vi.mock("../../apps/worker/src/sse/listener", () => ({
  onCentropyEvent: (listener: (event: unknown) => void) => {
    fixture.subscriptions.add(listener);
    return () => { fixture.subscriptions.delete(listener); };
  },
}));

import { activeSseConnectionCount, createSseGateway, drainSseConnections } from "../../apps/worker/src/sse/gateway";
import { startHeartbeat } from "../../apps/worker/src/heartbeat";

const identity = { tenantId: "00000000-0000-4000-8000-000000000001", userId: "00000000-0000-4000-8000-000000000002", role: "owner" };
const emptyPage = { status: "ok", cursor: "cursor-0", deltas: [], hasMore: false };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function until(predicate: () => boolean) {
  const end = performance.now() + 3_000;
  while (!predicate()) {
    if (performance.now() >= end) throw new Error("Expected realtime condition was not observed");
    await delay(2);
  }
}

describe("realtime drain preserves connection evidence until actual close", () => {
  let server: Server;
  let port: number;
  const requests: ClientRequest[] = [];
  const responses: IncomingMessage[] = [];
  const controllers: AbortController[] = [];

  beforeEach(async () => {
    vi.stubEnv("AUTH_DEV_BYPASS", "0");
    vi.stubEnv("HEALTHCHECK_PING_URL", "");
    fixture.authenticate.mockReset().mockResolvedValue(identity);
    fixture.read.mockReset().mockResolvedValue(emptyPage);
    fixture.ready.mockReset().mockResolvedValue(undefined);
    fixture.subscriptions.clear(); fixture.beats = []; fixture.revocations = [];
    server = createSseGateway();
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
  });
  afterEach(async () => {
    for (const response of responses.splice(0)) response.destroy();
    for (const request of requests.splice(0)) request.destroy();
    for (const controller of controllers.splice(0)) controller.abort();
    await drainSseConnections();
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    vi.unstubAllEnvs();
  });
  const open = (path = "/events") => new Promise<IncomingMessage>((resolve, reject) => {
    const request = http.get({ hostname: "127.0.0.1", port, path, headers: { authorization: "Bearer fixture-token" } }, response => {
      responses.push(response); resolve(response);
    });
    request.on("error", reject); requests.push(request);
  });
  const consume = (response: IncomingMessage) => new Promise<string>((resolve, reject) => {
    let text = "";
    response.setEncoding("utf8"); response.on("data", chunk => { text += chunk; });
    response.on("end", () => resolve(text)); response.on("error", reject); response.resume();
  });

  it("sends reconnect, cleans up subscriptions, and closes new admission and health", async () => {
    const stream = await open();
    expect(stream.statusCode).toBe(200);
    const ended = consume(stream);
    expect(activeSseConnectionCount()).toBe(1);
    expect(fixture.subscriptions.size).toBe(1);
    await drainSseConnections();
    expect(await ended).toContain("event: reconnect");
    expect(activeSseConnectionCount()).toBe(0);
    expect(fixture.subscriptions.size).toBe(0);
    const refused = await open();
    expect(refused.statusCode).toBe(503);
    expect(refused.headers["retry-after"]).toBe("1");
    await consume(refused);
    const health = await open("/healthz");
    expect(health.statusCode).toBe(503);
    expect(JSON.parse(await consume(health))).toMatchObject({ ok: false });
  });

  it("rejects authentication that completes after drain starts", async () => {
    const authentication = deferred<typeof identity>();
    fixture.authenticate.mockReturnValueOnce(authentication.promise);
    const response = open();
    await until(() => fixture.authenticate.mock.calls.length === 1);
    await drainSseConnections();
    authentication.resolve(identity);
    const refused = await response;
    expect(refused.statusCode).toBe(503); await consume(refused);
    expect(activeSseConnectionCount()).toBe(0);
    expect(fixture.subscriptions.size).toBe(0);
  });

  it("rejects initial replay that completes after drain starts", async () => {
    const replay = deferred<typeof emptyPage>();
    fixture.read.mockReturnValueOnce(replay.promise);
    const response = open();
    await until(() => fixture.read.mock.calls.length === 1);
    await drainSseConnections();
    replay.resolve(emptyPage);
    const refused = await response;
    expect(refused.statusCode).toBe(503); await consume(refused);
    expect(activeSseConnectionCount()).toBe(0);
    expect(fixture.subscriptions.size).toBe(0);
  });

  it("records positive draining evidence before a stalled real response closes, then a final zero", async () => {
    fixture.read.mockResolvedValueOnce({ ...emptyPage, deltas: [{ cursor: "large-delta", payload: "x".repeat(8 * 1024 * 1024) }] });
    const stream = await open();
    stream.pause();
    await until(() => activeSseConnectionCount() === 1);
    const controller = new AbortController(); controllers.push(controller);
    const heartbeat = startHeartbeat(60_000, controller.signal, { workloadClass: "REALTIME", ownsScheduler: () => false });
    await until(() => fixture.beats.length > 0);
    let drained = false;
    const draining = heartbeat.markDraining().then(() => { drained = true; });
    await until(() => fixture.beats.some(row => row.meta.draining && row.meta.activeSseConnections === 1) && fixture.revocations.length > 0);
    await delay(25);
    expect(drained).toBe(false);
    expect(activeSseConnectionCount()).toBe(1);
    expect(fixture.beats.filter(row => row.meta.draining).every(row => row.meta.activeSseConnections > 0)).toBe(true);
    const ended = consume(stream);
    await draining;
    await ended;
    expect(activeSseConnectionCount()).toBe(0);
    expect(fixture.subscriptions.size).toBe(0);
    expect(fixture.beats.at(-1)?.meta).toMatchObject({ draining: true, activeSseConnections: 0 });
  });
});
