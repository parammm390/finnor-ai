// B1 EXIT GATE: "SSE event within 2s of a Dealer Zero action (curl pasted)". This test
// is the real, local equivalent — a genuine http.Server (the actual createSseGateway(),
// not a mock), a genuine EventSource-shaped SSE client reading raw response bytes, a
// real jarvis_events LISTEN connection, and a real domain_actions insert (which fires
// migration 0037's trigger). Also proves tenant scoping (a second tenant's connection
// receives nothing) and the 401 path when no credentials are presented.
//
// Auth uses AUTH_DEV_BYPASS, the same standing convention every other integration test
// in this repo already uses for identity — not a shortcut invented for this test.

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import pg from "pg";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { migrate } from "../../packages/db/migrate";
import { getPool, closePool, adminDb, tenants, domainActions } from "@finnor/db";
import { startCentropyEventListener, stopCentropyEventListener, onCentropyEvent } from "../../apps/worker/src/sse/listener";
import { createSseGateway } from "../../apps/worker/src/sse/gateway";
import { ownedHttp } from "../../scripts/v5/owned-http.mts";

const DB_URL = process.env.DATABASE_URL ?? "postgres://finnor:finnor@localhost:5432/finnor";

async function dbUp(): Promise<boolean> {
  const c = new pg.Client({ connectionString: DB_URL, connectionTimeoutMillis: 2000 });
  try {
    await c.connect();
    await c.end();
    return true;
  } catch {
    return false;
  }
}
const available = await dbUp();

function connectSse(port: number, tenantId: string, lastEventId?: string, bearer?: string): Promise<{
  req: http.ClientRequest; chunks: string[]; response: http.IncomingMessage;
}> {
  return new Promise((resolve, reject) => {
    const chunks: string[] = [];
    const req = http.get(
      { host: "127.0.0.1", port, path: "/events", headers: {
        ...(bearer ? { authorization: "Bearer " + bearer } : { "x-tenant-id": tenantId }),
        ...(lastEventId ? { "last-event-id": lastEventId } : {}),
      } },
      (res) => {
        if (res.statusCode !== 200) {
          reject(new Error(`Expected 200, got ${res.statusCode}`));
          return;
        }
        res.on("data", (chunk) => chunks.push(chunk.toString("utf8")));
        resolve({ req, chunks, response: res });
      },
    );
    req.on("error", reject);
  });
}

function operationalFrames(chunks: string[]): Array<{ id: string; data: Record<string, unknown> }> {
  return chunks.join("").split("\n\n").flatMap((frame) => {
    if (!frame.includes("event: operational_delta")) return [];
    const id = frame.split("\n").find((line) => line.startsWith("id: "))?.slice(4);
    const data = frame.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
    return id && data ? [{ id, data: JSON.parse(data) as Record<string, unknown> }] : [];
  });
}

describe.skipIf(!available)("B1.T2 — SSE gateway", () => {
  let server: http.Server;
  let port: number;
  let tenantId: string;
  let otherTenantId: string;

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    process.env.AUTH_DEV_BYPASS = "1";
    vi.stubEnv("NODE_ENV", "test");
    await migrate(DB_URL);

    const [tenant] = await adminDb().insert(tenants).values({ name: "B1.T2 SSE gateway test tenant" }).returning();
    tenantId = tenant!.id;
    const [otherTenant] = await adminDb().insert(tenants).values({ name: "B1.T2 SSE gateway other tenant" }).returning();
    otherTenantId = otherTenant!.id;

    await startCentropyEventListener();
    server = createSseGateway();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
  });

  afterAll(async () => {
    server.close();
    await stopCentropyEventListener();
    await closePool();
  });

  it("rejects a request with no credentials", async () => {
    await new Promise<void>((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port, path: "/events" }, (res) => {
          expect(res.statusCode).toBe(401);
          resolve();
        })
        .on("error", reject);
    });
  });

  it("streams a durable safe delta to the connected tenant within 2s, and not to another tenant", async () => {
    const [own, other] = await Promise.all([connectSse(port, tenantId), connectSse(port, otherTenantId)]);
    // Give both SSE connections a moment to register their onCentropyEvent subscriber
    // before the write happens, same as a real client's connect-then-listen race.
    await new Promise((r) => setTimeout(r, 100));

    const start = Date.now();
    const [action] = await adminDb()
      .insert(domainActions)
      .values({ tenantId, actionType: "test_action", payload: {}, status: "draft" })
      .returning();

    const deadline = Date.now() + 2000;
    let received: Record<string, unknown> | null = null;
    while (Date.now() < deadline && !received) {
      received = operationalFrames(own.chunks).find((frame) =>
        Array.isArray(frame.data.entityRefs) && frame.data.entityRefs.some((ref) => (ref as { entityId?: unknown }).entityId === action!.id),
      )?.data ?? null;
      if (!received) await new Promise((r) => setTimeout(r, 25));
    }
    const elapsedMs = Date.now() - start;

    expect(received).not.toBeNull();
    expect(received!.changeType).toBe("domain_actions.insert");
    expect(received).not.toHaveProperty("tenantId");
    expect(received).not.toHaveProperty("payload");
    expect(elapsedMs).toBeLessThan(2000);

    // Tenant isolation: the other tenant's stream must never see this event.
    expect(other.chunks.join("")).not.toContain(action!.id);
    own.req.destroy();
    other.req.destroy();
  });

  it("replays a delta written while disconnected and rejects another tenant's cursor", async () => {
    const first = await connectSse(port, tenantId);
    const [seen] = await adminDb().insert(domainActions).values({ tenantId, actionType: "cursor_seed", payload: {}, status: "draft" }).returning();
    const deadline = Date.now() + 2000;
    let cursor: string | undefined;
    while (Date.now() < deadline && !cursor) {
      cursor = operationalFrames(first.chunks).find((frame) => JSON.stringify(frame.data.entityRefs).includes(seen!.id))?.id;
      if (!cursor) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(cursor).toBeTruthy();
    first.req.destroy();

    const [missed] = await adminDb().insert(domainActions).values({ tenantId, actionType: "cursor_replay", payload: {}, status: "draft" }).returning();
    const resumed = await connectSse(port, tenantId, cursor);
    let replayed = false;
    while (Date.now() < deadline + 2000 && !replayed) {
      replayed = operationalFrames(resumed.chunks).some((frame) => JSON.stringify(frame.data.entityRefs).includes(missed!.id));
      if (!replayed) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(replayed).toBe(true);
    resumed.req.destroy();

    await new Promise<void>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/events", headers: { "x-tenant-id": otherTenantId, "last-event-id": cursor! } }, (res) => {
        expect(res.statusCode).toBe(409);
        resolve();
      }).on("error", reject);
    });
  });

  it("refuses signed participants before registering a stream or checking a cursor", async () => {
    const admin = new pg.Client({ connectionString: DB_URL });
    await admin.connect();
    const original = { ...process.env };
    let issuer: Awaited<ReturnType<typeof ownedHttp>> | undefined;
    try {
      const id = randomUUID();
      await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role) VALUES ($1,$2,$3,'participant')",
        [id, tenantId, id + "@example.test"]);
      process.env.FINNOR_AUTH_PROVIDER = "supabase";
      issuer = await ownedHttp(resolve(import.meta.dirname, "../../.."), admin);
      const token = await issuer.issue(id);
      for (const cursor of ["", "invalid"]) {
        const response = await fetch("http://127.0.0.1:" + port + "/events", {
          headers: { authorization: "Bearer " + token, "last-event-id": cursor }, signal: AbortSignal.timeout(5000),
        });
        try {
          expect(response.status).toBe(403);
          expect(await response.json()).toEqual({ error: "Workspace unavailable" });
        } finally { if (!response.bodyUsed) await response.body?.cancel(); }
      }
      expect((await admin.query("SELECT 1 FROM finnor_os.auth_delivery_sessions WHERE principal_id=$1", [id])).rowCount).toBe(0);
    } finally {
      await issuer?.close();
      await admin.end();
      for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
      Object.assign(process.env, original);
    }
  });

  it("fences suspension and the exact ended session while authorized signed streams keep their sockets", async () => {
    const admin = new pg.Client({ connectionString: DB_URL });
    await admin.connect();
    const keys = ["AUTH_DEV_BYPASS", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "FINNOR_AUTH_PROVIDER",
      "RATE_LIMIT_PER_MINUTE", "RATE_LIMIT_IP_PER_MINUTE"];
    const env = new Map(keys.map(key => [key, process.env[key]]));
    let issuer: Awaited<ReturnType<typeof ownedHttp>> | undefined;
    const opened: Awaited<ReturnType<typeof connectSse>>[] = [];
    try {
      process.env.FINNOR_AUTH_PROVIDER = "supabase";
      const [suspended, active, foreign] = [randomUUID(), randomUUID(), randomUUID()];
      await admin.query(`INSERT INTO finnor_os.users(id,tenant_id,email,role)
        VALUES ($1,$3,$4,'owner'),($2,$3,$5,'owner'),($6,$7,$8,'owner')`,
        [suspended, active, tenantId, suspended + "@example.test", active + "@example.test",
          foreign, otherTenantId, foreign + "@example.test"]);
      issuer = await ownedHttp(resolve(import.meta.dirname, "../../.."), admin);
      const [suspendedToken, activeToken] = await Promise.all([issuer.issue(suspended), issuer.issue(active)]);
      const old = await connectSse(port, tenantId, undefined, suspendedToken);
      opened.push(old);
      const peer = await connectSse(port, tenantId, undefined, activeToken);
      opened.push(peer);
      const foreignStream = await connectSse(port, otherTenantId, undefined, await issuer.issue(foreign));
      opened.push(foreignStream);
      const saw = (stream: typeof old, id: string) =>
        operationalFrames(stream.chunks).some(frame => JSON.stringify(frame.data.entityRefs).includes(id));
      const emit = async () => (await adminDb().insert(domainActions).values({
        tenantId, actionType: "signed_viewer_probe", payload: {}, status: "draft",
      }).returning())[0]!.id;
      const before = await emit();
      await vi.waitFor(() => expect(saw(old, before) && saw(peer, before)).toBe(true), { timeout: 2000 });
      const cursor = operationalFrames(old.chunks).at(-1)!.id;
      await expect(connectSse(port, tenantId, cursor.split(":")[0] + ":9223372036854775807", activeToken))
        .rejects.toThrow("400");
      // Only the current assignee may see this Work besides its creator. Both
      // use real bearer sessions, and the earlier cursor remains in retention.
      const workId = randomUUID();
      await admin.query(`INSERT INTO finnor_os.works(id,tenant_id,initial_channel,initial_instruction,created_by,current_owner_id)
        VALUES($1,$2,'text','Private Work',$3,$4)`, [workId, tenantId, active, suspended]);
      await vi.waitFor(() => expect(saw(old, workId) && saw(peer, workId)).toBe(true), { timeout: 2000 });
      await stopCentropyEventListener();
      try {
        await admin.query("UPDATE finnor_os.works SET current_owner_id=created_by WHERE id=$1", [workId]);
        const action = (await adminDb().insert(domainActions).values({
          tenantId, workId, actionType: "scoped_wake", payload: {}, status: "draft",
        }).returning())[0]!.id;
        await vi.waitFor(() => expect(saw(peer, action)).toBe(true), { timeout: 5000 });
        expect(saw(old, action)).toBe(false);
        expect(old.chunks.join("")).toContain("event: invalidate");
        expect(peer.chunks.join("")).not.toContain("event: invalidate");
        const resumed = await connectSse(port, tenantId, cursor, suspendedToken);
        opened.push(resumed);
        const marker = await emit();
        await vi.waitFor(() => expect(saw(resumed, marker)).toBe(true), { timeout: 5000 });
        expect(resumed.chunks.join("")).not.toContain(workId);
        expect(resumed.chunks.join("")).not.toContain(action);
        await admin.query("UPDATE finnor_os.users SET status='suspended' WHERE id=$1", [suspended]);
        await expect(connectSse(port, tenantId, cursor, suspendedToken)).rejects.toThrow("403");
      } finally {
        await startCentropyEventListener();
      }
      // Revocation has no operational-delta cue. Let the durable check catch it
      // while the active peer continues using the same socket.
      await vi.waitFor(() => expect(old.response.destroyed).toBe(true), { timeout: 2000 });
      const after = await emit();
      await vi.waitFor(() => expect(saw(peer, after)).toBe(true), { timeout: 2000 });
      expect(saw(old, after)).toBe(false);
      expect(peer.response.destroyed).toBe(false);
      await expect(connectSse(port, tenantId, undefined, suspendedToken)).rejects.toThrow("403");

      // The same employee has two separately signed provider sessions. The
      // real end-delivery handler writes the tombstone for only the latest one.
      issuer.sessions.delete(active);
      const endedToken = await issuer.issue(active);
      const ending = await connectSse(port, tenantId, undefined, endedToken);
      opened.push(ending);
      const beforeEnd = await emit();
      await vi.waitFor(() => expect(saw(ending, beforeEnd) && saw(peer, beforeEnd)).toBe(true), { timeout: 2000 });
      const ended = await issuer.call(active, "live-controls", { operation: "end-delivery", input: {} });
      expect(ended).toEqual({ status: 200, body: { deliveryEnded: true, effectsCancelled: false, responsibilityRetained: true } });
      await vi.waitFor(() => expect(ending.response.destroyed).toBe(true), { timeout: 2000 });
      await expect(connectSse(port, tenantId, undefined, endedToken)).rejects.toThrow("403");
      const afterEnd = await emit();
      await vi.waitFor(() => expect(saw(peer, afterEnd)).toBe(true), { timeout: 2000 });
      expect(saw(ending, afterEnd)).toBe(false);
      expect(saw(foreignStream, afterEnd)).toBe(false);
      expect(peer.response.destroyed).toBe(false);
      expect(foreignStream.response.destroyed).toBe(false);

      // Effective times are changes even when no further transaction commits.
      const timedRole = randomUUID();
      await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,$3,'Timed review')",
        [timedRole, tenantId, timedRole]);
      await admin.query(`INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,effective_from,expires_at)
        VALUES($1,$2,$3,clock_timestamp(),clock_timestamp()+interval '2 seconds')`, [tenantId, active, timedRole]);
      const invalidations = () => peer.chunks.join("").split("event: invalidate").length - 1;
      const prior = invalidations();
      await vi.waitFor(() => expect(invalidations()).toBeGreaterThan(prior), { timeout: 1800 });
      const granted = invalidations();
      await vi.waitFor(() => expect(invalidations()).toBeGreaterThan(granted), { timeout: 3500 });
      expect(peer.response.destroyed).toBe(false);
      expect(foreignStream.chunks.join("")).not.toContain("event: invalidate");
      const beforePolicy = invalidations();
      await admin.query(`INSERT INTO finnor_os.domain_policies(tenant_id,action_type,policy,requires_confirmation)
        VALUES($1,$2,'{}',true)`, [tenantId,randomUUID()]);
      await vi.waitFor(() => expect(invalidations()).toBeGreaterThan(beforePolicy), {timeout:3000});
      expect(foreignStream.chunks.join("")).not.toContain("event: invalidate");
      // A new cursor admission has to learn about a future boundary even
      // when neither a new commit nor a notification follows that time.
      await stopCentropyEventListener();
      try {
        const effective = new Date(Date.now() + 1_600);
        await admin.query(`INSERT INTO finnor_os.domain_policies(tenant_id,action_type,policy,requires_confirmation,effective_from)
          VALUES($1,$2,'{}',true,$3)`, [tenantId,randomUUID(),effective]);
        const reconnected = await connectSse(port, tenantId, cursor, activeToken);
        opened.push(reconnected);
        expect(Date.now()).toBeLessThan(+effective);
        await vi.waitFor(() => expect(reconnected.chunks.join("")).toContain("event: invalidate"), {timeout:5000});
        const lag = Date.now() - +effective;
        expect(lag).toBeGreaterThanOrEqual(0);
        expect(lag).toBeLessThan(5000);
        expect(reconnected.response.destroyed).toBe(false);
        expect(foreignStream.chunks.join("")).not.toContain("event: invalidate");
        console.info("L1 policy reconnect", JSON.stringify({effectiveLagMs:lag,listener:false}));
      } finally { await startCentropyEventListener(); }
    } finally {
      for (const stream of opened) stream.req.destroy();
      await issuer?.close();
      await admin.end();
      for (const [key, value] of env) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it.each([1, 3, 7])("retries a split signed checkpoint during handoff and %i interleaved commits", async (commits) => {
    const admin = new pg.Client({ connectionString: DB_URL });
    await admin.connect();
    const original = { ...process.env };
    const streams: Awaited<ReturnType<typeof connectSse>>[] = [];
    let issuer: Awaited<ReturnType<typeof ownedHttp>> | undefined;
    const query = pg.Client.prototype.query;
    const changes = Array.from({ length: commits }, () => {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      return { action: randomUUID(), gate, release };
    });
    try {
      const creator = randomUUID(), prior = randomUUID(), work = randomUUID();
      await admin.query(`INSERT INTO finnor_os.users(id,tenant_id,email,role)
        VALUES ($1,$3,$4,'owner'),($2,$3,$5,'owner')`,
        [creator, prior, tenantId, creator + "@example.test", prior + "@example.test"]);
      await admin.query(`INSERT INTO finnor_os.works(id,tenant_id,initial_channel,initial_instruction,created_by,current_owner_id)
        VALUES($1,$2,'text','Concurrent handoff',$3,$4)`, [work, tenantId, creator, prior]);
      process.env.FINNOR_AUTH_PROVIDER = "supabase";
      issuer = await ownedHttp(resolve(import.meta.dirname, "../../.."), admin);
      const token = await issuer.issue(creator);
      streams.push(await connectSse(port, tenantId, undefined, token));
      streams.push(await connectSse(port, tenantId, undefined, await issuer.issue(prior)));
      const [peer, old] = [streams[0]!, streams[1]!];
      const marker = (await adminDb().insert(domainActions).values({
        tenantId, actionType: "signed_checkpoint_marker", payload: {}, status: "draft",
      }).returning())[0]!.id;
      await vi.waitFor(() => expect(streams.every(s => s.chunks.join("").includes(marker))).toBe(true), { timeout: 2000 });
      const cursor = operationalFrames(peer.chunks).at(-1)!.id;
      await stopCentropyEventListener();
      let applied = 0;
      let committed = 0;
      // Only order the two real database queries. Leave all results, policies,
      // row security, bearer validation and the HTTP response untouched.
      pg.Client.prototype.query = function(this: pg.Client, ...args: unknown[]) {
        const send = () => Reflect.apply(query, this, args);
        const q = args[0] as {text?: string; values?: unknown[]};
        const change = changes[applied];
        if (!change || !String(q?.text ?? q).includes("SELECT state.scope, state.last_seq")) return send();
        const values = JSON.stringify(q?.values ?? args[1] ?? []);
        if (values.includes(creator)) return change.gate.then(send);
        if (!values.includes(prior)) return send();
        return Promise.resolve(send()).then(async row => {
          await admin.query("BEGIN");
          if (applied === 0) await admin.query("UPDATE finnor_os.works SET current_owner_id=created_by WHERE id=$1", [work]);
          await admin.query(`INSERT INTO finnor_os.domain_actions(id,tenant_id,work_id,action_type,payload,status)
            VALUES ($1,$2,$3,'signed_checkpoint_split','{}','draft')`, [change.action, tenantId, work]);
          await admin.query("COMMIT");
          if (!applied) committed = performance.now();
          applied++;
          return row;
        }).finally(change.release);
      } as typeof query;
      const resumed = await connectSse(port, tenantId, cursor, token);
      streams.push(resumed);
      expect(applied).toBe(commits);
      await vi.waitFor(() => {
        for (const stream of [peer, resumed]) {
          for (const { action } of changes) expect(stream.chunks.join("")).toContain(action);
        }
        expect(old.chunks.join("")).toContain("event: invalidate");
      }, { timeout: 5000 });
      const lagMs = performance.now() - committed;
      expect(lagMs).toBeLessThan(5000);
      expect(old.chunks.join("")).not.toContain(work);
      for (const { action } of changes) expect(old.chunks.join("")).not.toContain(action);
      expect(streams.every(s => !s.response.destroyed)).toBe(true);
      for (const stream of [peer, resumed]) {
        for (const { action } of changes) {
          expect(operationalFrames(stream.chunks).filter(f => JSON.stringify(f.data).includes(action))).toHaveLength(1);
        }
      }
      console.info("L1 split checkpoint", JSON.stringify({ lagMs, skewed: applied === commits, commits, sockets: streams.length }));
    } finally {
      pg.Client.prototype.query = query;
      for (const change of changes) change.release();
      for (const stream of streams) stream.req.destroy();
      await startCentropyEventListener();
      await issuer?.close();
      await admin.end();
      for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
      Object.assign(process.env, original);
    }
  });

  it("withdraws a pre-admission Work without a later delta, notification or peer disruption", async () => {
    const admin = new pg.Client({ connectionString: DB_URL });
    await admin.connect();
    const original = { ...process.env };
    const streams: Awaited<ReturnType<typeof connectSse>>[] = [];
    let issuer: Awaited<ReturnType<typeof ownedHttp>> | undefined;
    try {
      const creator = randomUUID(), holder = randomUUID(), work = randomUUID();
      await admin.query(`INSERT INTO finnor_os.users(id,tenant_id,email,role)
        VALUES ($1,$3,$4,'owner'),($2,$3,$5,'owner')`,
        [creator,holder,tenantId,creator+"@example.test",holder+"@example.test"]);
      await admin.query(`INSERT INTO finnor_os.works(id,tenant_id,initial_channel,initial_instruction,created_by,current_owner_id)
        VALUES($1,$2,'text','Quiet handoff',$3,$4)`, [work, tenantId, creator, holder]);
      process.env.FINNOR_AUTH_PROVIDER = "supabase";
      issuer = await ownedHttp(resolve(import.meta.dirname, "../../.."), admin);
      for (const id of [creator, holder]) streams.push(await connectSse(port, tenantId, undefined, await issuer.issue(id)));
      const peer = streams[0]!, prior = streams[1]!;
      const position = async () => (await admin.query(
        "SELECT last_seq FROM finnor_os.tenant_operational_delta_cursors WHERE tenant_id=$1", [tenantId])).rows[0].last_seq;
      const before = await position();
      await stopCentropyEventListener();
      try {
        await admin.query("UPDATE finnor_os.works SET current_owner_id=created_by WHERE id=$1", [work]);
        await vi.waitFor(() => expect(prior.chunks.join("")).toContain("event: invalidate"), { timeout: 5000 });
        expect(await position()).toBe(before);
        expect(prior.chunks.join("")).not.toContain(work);
        expect(peer.chunks.join("")).not.toContain("event: invalidate");
        expect(peer.response.destroyed).toBe(false);
        expect(prior.response.destroyed).toBe(false);
      } finally { await startCentropyEventListener(); }
    } finally {
      for (const stream of streams) stream.req.destroy();
      await issuer?.close();
      await admin.end();
      for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
      Object.assign(process.env, original);
    }
  });

  it("fails closed on a stalled database with the HTTP socket open and resumes from the observed cursor", async () => {
    const lock = new pg.Client({ connectionString: DB_URL });
    await lock.connect();
    const old = await connectSse(port, tenantId);
    try {
      await adminDb().insert(domainActions).values({ tenantId, actionType: "before_stall", payload: {}, status: "draft" });
      await vi.waitFor(() => expect(operationalFrames(old.chunks)).toHaveLength(1), { timeout: 2000 });
      const cursor = operationalFrames(old.chunks)[0]!.id;
      await lock.query("BEGIN");
      await lock.query("LOCK finnor_os.tenant_operational_delta_cursors IN ACCESS EXCLUSIVE MODE");
      await lock.query("SELECT pg_current_xact_id()");
      await vi.waitFor(() => expect(old.response.destroyed).toBe(true), { timeout: 5000 });
      await lock.query("ROLLBACK");
      const [missed] = await adminDb().insert(domainActions).values({
        tenantId, actionType: "after_stall", payload: {}, status: "draft",
      }).returning();
      const resumed = await connectSse(port, tenantId, cursor);
      try {
        await vi.waitFor(() => expect(resumed.chunks.join("")).toContain(missed!.id), { timeout: 5000 });
        expect(operationalFrames(resumed.chunks)).toHaveLength(1);
      } finally { resumed.req.destroy(); }
    } finally {
      old.req.destroy();
      await lock.end();
    }
  });
});
