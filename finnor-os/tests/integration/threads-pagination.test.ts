import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { migrate } from "../../packages/db/migrate";
import {
  closePool, createEmployeeConversationThread, employeeBotRevisions, listEmployeeConversationThreads,
  tenants, users, withTenant,
} from "@finnor/db";
import { GET as readThread } from "../../apps/api/app/api/threads/[id]/route";
import { POST as submitTurn } from "../../apps/api/app/api/actions/route";
import { registerProvider } from "../../packages/orchestration/src/llm";
import { readVisual } from "../../packages/shared-types/src/interactive-visual";
import { GET as listBots, POST as saveBot } from "../../apps/api/app/api/bots/route";
import { POST as openThread } from "../../apps/api/app/api/threads/route";
import { GET as listThreads } from "../../apps/api/app/api/threads/route";

const DB_URL = process.env.DATABASE_URL ?? "postgres://finnor:finnor@localhost:5432/finnor";
const TENANT = randomUUID(), FOREIGN_TENANT = randomUUID();
const OWNER = randomUUID(), PEER = randomUUID(), FOREIGN_OWNER = randomUUID();

async function databaseAvailable() {
  const client = new pg.Client({ connectionString: DB_URL, connectionTimeoutMillis: 2_000 });
  try { await client.connect(); await client.end(); return true; }
  catch { return false; }
}

const available = await databaseAvailable();

function request(cursor?: string, employeeId = OWNER, tenantId = TENANT, limit = 7) {
  const url = new URL("http://localhost/api/threads");
  url.searchParams.set("limit", String(limit));
  if (cursor !== undefined) url.searchParams.set("cursor", cursor);
  return new Request(url, { headers: {
    "x-tenant-id": tenantId, "x-user-id": employeeId, "x-user-role": "owner",
  } });
}

describe.skipIf(!available)("employee Investigation history keyset pagination", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    process.env.AUTH_DEV_BYPASS = "1";
    await migrate(DB_URL);
    await withTenant(TENANT, db => db.insert(tenants).values({ id: TENANT, name: "Investigation paging" }));
    await withTenant(FOREIGN_TENANT, db => db.insert(tenants).values({ id: FOREIGN_TENANT, name: "Foreign paging" }));
    await withTenant(TENANT, db => db.insert(users).values([
      { id: OWNER, tenantId: TENANT, email: `page-owner-${OWNER}@example.test`, role: "owner" },
      { id: PEER, tenantId: TENANT, email: `page-peer-${PEER}@example.test`, role: "owner" },
    ]));
    await withTenant(FOREIGN_TENANT, db => db.insert(users).values({
      id: FOREIGN_OWNER, tenantId: FOREIGN_TENANT,
      email: `page-foreign-${FOREIGN_OWNER}@example.test`, role: "owner",
    }));
    for (let index = 0; index < 36; index++) {
      await createEmployeeConversationThread({
        tenantId: TENANT, ownerEmployeeId: OWNER, title: `Investigation ${index}`,
      });
    }
    await createEmployeeConversationThread({
      tenantId: TENANT, ownerEmployeeId: PEER, title: "Peer private Investigation",
    });
    await createEmployeeConversationThread({
      tenantId: FOREIGN_TENANT, ownerEmployeeId: FOREIGN_OWNER, title: "Foreign private Investigation",
    });
  });

  afterAll(async () => { await closePool(); });

  it("round-trips a private visual exactly once without creating Work or granting another user access", async () => {
    const provider = "visual-" + TENANT;
    const calls: string[] = [];
    let malformed = false;
    registerProvider(provider, () => ({ name: provider, contextWindowTokens: 8192,
      async complete(opts) {
        const { creativeRequest } = JSON.parse(opts.user);
        calls.push(creativeRequest);
        if (malformed) return '{"version":2,"program":"oops"}';
        const theme = creativeRequest.includes("astronauts") ? "Orbit" : "Underwater";
        return JSON.stringify({ version: 2, title: theme, description: "Choose a letter.",
          items: Array.from({ length: 26 }, (_, i) => ({ label: String.fromCharCode(i + 65), detail: theme + " " + i })),
          program: 'button("go", items[0].label); text(items[0].detail, 120, 55, 20, "#fff");' });
      } }));
    const prior = process.env.LLM_PROVIDER_ANSWER_TEXT;
    process.env.LLM_PROVIDER_ANSWER_TEXT = provider;
    try {
      const input = { instruction: "Visualize A to Z in a very funny way", channel: "text", instructionId: randomUUID(), idempotencyKey: randomUUID() };
      const send = (body = input) => submitTurn(new Request("http://localhost/api/actions", {
        headers: request(undefined, PEER).headers, method: "POST", body: JSON.stringify(body),
      }));
      const response = await send();
      const reply = await response.json();
      expect(response.status, JSON.stringify(reply).slice(0, 320)).toBe(201);
      expect(reply).toMatchObject({ conversationOnly: true, planned: [], answer: { readOnly: true } });
      expect((await (await send()).json()).threadId).toBe(reply.threadId);
      const params = Promise.resolve({ id: reply.threadId });
      const loaded = await (await readThread(request(undefined, PEER), { params })).json();
      expect(loaded.messages).toHaveLength(2);
      expect(loaded.thread.activeWorkId).toBeNull();
      const visual = readVisual(loaded.messages[1]);
      expect(visual).toMatchObject({ source: "generated", document: { version: 2, title: "Underwater" } });
      expect(calls).toEqual([input.instruction]);
      expect((await readThread(request(), { params })).status).toBe(404);
      expect((await readThread(request(undefined, FOREIGN_OWNER, FOREIGN_TENANT), { params })).status).toBe(404);
      const second = { ...input, instruction: "Visualize A-Z for astronauts", instructionId: randomUUID(), idempotencyKey: randomUUID() };
      const answer = await send(second);
      expect(answer.status).toBe(201);
      expect(readVisual((await answer.json()).assistantMessage)).toMatchObject({ source: "generated", document: { title: "Orbit" } });
      // Submitting the exact same prompt again is different from replaying
      // an accepted turn. A malformed result must not resurrect a sample.
      const fresh = { ...input, instructionId: randomUUID(), idempotencyKey: randomUUID() };
      malformed = true;
      const failed = await send(fresh);
      expect(failed.status).toBe(503);
      expect(await failed.json()).toMatchObject({ code: "visual_unavailable" });
      malformed = false;
      expect((await send(fresh)).status).toBe(201);
      expect(calls).toEqual([input.instruction, second.instruction, input.instruction, input.instruction]);
    } finally {
      if (prior === undefined) delete process.env.LLM_PROVIDER_ANSWER_TEXT;
      else process.env.LLM_PROVIDER_ANSWER_TEXT = prior;
    }
  });

  it("keeps custom bots private, rejects conflicting edits and pins each conversation to a saved revision", async () => {
    const headers = request(undefined, PEER).headers;
    const post = (body: unknown, auth = headers) => new Request("http://localhost/api/bots",
      { headers: auth, method: "POST", body: JSON.stringify(body) });
    const packId = "general_operator_objective";
    const definition = { packId, name: "Exhibit reconciliation", brief: "Review the open diligence requests.",
      check: "open_requests", finish: "amber", casing: "relay", size: "small", archived: false };
    const id = randomUUID(), other = randomUUID();
    const write = (key: string, name: string, expectedRevision = 0) =>
      saveBot(post({ id: key, expectedRevision, definition: { ...definition, name } }));
    expect((await write(id, definition.name)).status).toBe(201);
    expect((await write(other, "Contract follow-up")).status).toBe(201);
    expect((await (await listBots(request(undefined, PEER))).json()).bots).toHaveLength(2);
    expect((await (await listBots(request())).json()).bots).toHaveLength(0);
    expect((await (await listBots(request(undefined, FOREIGN_OWNER, FOREIGN_TENANT))).json()).bots).toHaveLength(0);
    const message = (key: string, revision = 1) => ({ bot: { packId, requestId: randomUUID(), instance: { id: key, revision } } });
    expect((await openThread(post(message(id), request().headers))).status).toBe(409);
    const first = message(id);
    const response = await openThread(post(first));
    expect(response.status).toBe(201);
    const thread = (await response.json()).thread;
    expect(thread).toMatchObject({ botId: id, botRevision: 1, botPackId: packId });
    expect((await (await openThread(post(first))).json()).thread.id).toBe(thread.id);
    expect((await openThread(post(message(other)))).status).toBe(201);
    const all = await listThreads(new Request("http://localhost/api/threads?botsOnly=true", { headers }));
    expect((await all.json()).threads.map((t: { botId: string }) => t.botId).sort()).toEqual([id, other].sort());
    const template = await listThreads(new Request("http://localhost/api/threads?botPackId=" + packId, { headers }));
    expect((await template.json()).threads).toEqual([]);
    const edits = await Promise.all([write(id, "First edit", 1), write(id, "Concurrent edit", 1)]);
    expect(edits.map(result => result.status).sort()).toEqual([200, 409]);
    expect((await openThread(post(message(id)))).status).toBe(409);
    const page = await listThreads(new Request("http://localhost/api/threads?botId=" + id, { headers }));
    expect((await page.json()).threads).toEqual([expect.objectContaining({ id: thread.id, botRevision: 1 })]);
    expect((await saveBot(post({ id, expectedRevision: 2, definition: { ...definition, archived: true } }))).status).toBe(200);
    expect((await openThread(post(message(id, 3)))).status).toBe(409);
    expect((await saveBot(post({ id, expectedRevision: 3, definition: { ...definition, grant: "autopilot" } }))).status).toBe(400);
  });

  it("pages past a hundred responsibilities and returns only the newest revision of each", async () => {
    const ids = Array.from({ length: 103 }, () => randomUUID()).sort();
    const rows = ids.flatMap(botId => [1, 2].map(revision => ({
      tenantId: TENANT, ownerEmployeeId: OWNER, botId, revision,
      definition: { name: "Closing " + revision, brief: "Verify closing.", archived: false, check: null,
        packId: "deal_to_verified_closing_readiness" as const, casing: "dial" as const, finish: "rose" as const, size: "small" as const },
    })));
    await withTenant(TENANT, db => db.insert(employeeBotRevisions).values(rows), OWNER);
    const page = async (cursor = "") => (await listBots(new Request("http://localhost/api/bots" + cursor, { headers: request().headers }))).json();
    const first = await page();
    expect(first.nextCursor).toBe(ids[99]);
    const second = await page("?cursor=" + first.nextCursor);
    expect(second.nextCursor).toBeNull();
    expect([...first.bots, ...second.bots]).toEqual(ids.map(id => expect.objectContaining({ id, name: "Closing 2", revision: 2 })));
  });

  it("recovers all 36 threads without duplicates or omissions, preserving canonical descending order", async () => {
    const expected = (await listEmployeeConversationThreads(TENANT, OWNER, 100)).map(thread => thread.id);
    expect(expected).toHaveLength(36);
    const actual: string[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; page < 8; page++) {
      const response = await listThreads(request(cursor ?? undefined));
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const body = await response.json() as {
        threads: Array<{ id: string }>;
        nextCursor: string | null;
      };
      expect(body.threads.length).toBeGreaterThan(0);
      expect(body.threads.length).toBeLessThanOrEqual(7);
      actual.push(...body.threads.map(thread => thread.id));
      if (!body.nextCursor) break;
      expect(seenCursors.has(body.nextCursor)).toBe(false);
      seenCursors.add(body.nextCursor);
      cursor = body.nextCursor;
    }
    expect(actual).toEqual(expected);
    expect(new Set(actual).size).toBe(36);
  });

  it("rejects malformed cursors instead of treating them as page 1", async () => {
    for (const invalid of ["", "not-a-cursor", "x".repeat(513), "%%%"]) {
      const response = await listThreads(request(invalid));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "Invalid Investigations page cursor" });
    }
    expect((await listThreads(request(undefined, OWNER, TENANT, 0))).status).toBe(400);
  });

  it("never treats another employee's or tenant's cursor as a share grant", async () => {
    const first = await listThreads(request());
    expect(first.status).toBe(200);
    const { nextCursor } = await first.json() as { nextCursor: string };
    expect(nextCursor).toBeTruthy();
    const peerPage = await listThreads(request(nextCursor, PEER));
    const foreignPage = await listThreads(request(nextCursor, FOREIGN_OWNER, FOREIGN_TENANT));
    expect(peerPage.status).toBe(200);
    expect(foreignPage.status).toBe(200);
    expect((await peerPage.json()).threads).toEqual([]);
    expect((await foreignPage.json()).threads).toEqual([]);
    expect((await listThreads(request(undefined, PEER))).status).toBe(200);
  });
});
