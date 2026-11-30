import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { migrate } from "../../packages/db/migrate";
import { closePool, withTenant, tenants, users, receiveWork, transitionWork } from "@finnor/db";
import { emitInstructionEvent } from "../../packages/orchestration/src/instruction-trace";
import { GET as getStream } from "../../apps/api/app/api/stream/route";
import { GET as getEventPage } from "../../apps/api/app/api/instructions/[id]/events/route";

const DB_URL = process.env.DATABASE_URL ?? "postgres://finnor:finnor@localhost:5432/finnor";
const TENANT_ID = "00000000-0000-4000-8000-0000000000ec";
const EMPLOYEE_ID = randomUUID();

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

function req(url: string, headers: Record<string, string> = {}): Request {
  return new Request(`http://localhost${url}`, {
    headers: { "x-tenant-id": TENANT_ID, "x-user-id": EMPLOYEE_ID, "x-user-role": "owner", ...headers },
    signal: AbortSignal.timeout(8_000),
  });
}

interface SseFrame {
  id: string | null;
  event: string | null;
  data: Record<string, unknown> | null;
}

async function* readFrames(res: Response): AsyncGenerator<SseFrame> {
  const reader = res.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const parts = buf.split("\n\n");
      buf = parts.pop() ?? "";
      for (const part of parts) {
        if (!part.trim() || part.startsWith(":")) continue;
        const lines = part.split("\n");
        const data = lines.find((line) => line.startsWith("data: "));
        yield {
          id: lines.find((line) => line.startsWith("id: "))?.slice(4) ?? null,
          event: lines.find((line) => line.startsWith("event: "))?.slice(7) ?? null,
          data: data ? JSON.parse(data.slice(6)) : null,
        };
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

describe.skipIf(!available)("GET /api/stream?instructionId= (P3.T9)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    process.env.AUTH_DEV_BYPASS = "1";
    await migrate(DB_URL);
    await withTenant(TENANT_ID, (db) => db.insert(tenants).values({ id: TENANT_ID, name: "Stream Route Test Dealer" }).onConflictDoNothing());
    await withTenant(TENANT_ID, (db) => db.insert(users).values({
      id: EMPLOYEE_ID, tenantId: TENANT_ID, email: `stream-${EMPLOYEE_ID}@example.test`, role: "owner",
    }));
  });
  afterAll(async () => {
    await closePool();
  });

  it("400s when instructionId is missing", async () => {
    const res = await getStream(req("/api/stream"));
    expect(res.status).toBe(400);
  });

  it("404s for an unknown instructionId", async () => {
    const res = await getStream(req(`/api/stream?instructionId=${randomUUID()}`));
    expect(res.status).toBe(404);
  });

  it("keeps a new instruction active while its Work still holds the previous completion state", async () => {
    const prior = await receiveWork({ tenantId: TENANT_ID, userId: EMPLOYEE_ID, instruction: "Review the first version", channel: "text" });
    await transitionWork(TENANT_ID, prior.workId, "completed", "test_previous_instruction_finished");
    const next = await receiveWork({ tenantId: TENANT_ID, userId: EMPLOYEE_ID, workId: prior.workId, instruction: "Review the next version", channel: "text" });
    const request = req("/api/instructions/" + next.instructionId + "/events");
    const response = await getEventPage(request, { params: Promise.resolve({ id: next.instructionId }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ events: [], lifecycle: { workId: prior.workId, status: "received" } });
  });

  it("keeps streaming after an action completes and drains the trace at Work completion", async () => {
    const id = randomUUID();
    const work = await receiveWork({ tenantId: TENANT_ID, userId: EMPLOYEE_ID, instructionId: id, instruction: "Review the prepared materials", channel: "text" });
    await transitionWork(TENANT_ID, work.workId, "executing", "test_execution_begun");
    await emitInstructionEvent(TENANT_ID, id, "received");
    await emitInstructionEvent(TENANT_ID, id, "completed", { actionId: randomUUID() });

    const res = await getStream(req(`/api/stream?instructionId=${id}`));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");

    const frames: SseFrame[] = [];
    let appended = false;
    for await (const frame of readFrames(res)) {
      frames.push(frame);
      if (frame.event === "lifecycle" && frame.data?.status === "executing" && frame.data?.after === 2 && !appended) {
        appended = true;
        const actionId = randomUUID();
        await emitInstructionEvent(TENANT_ID, id, "executing", { actionId });
        await emitInstructionEvent(TENANT_ID, id, "completed", { actionId });
        await transitionWork(TENANT_ID, work.workId, "completed", "test_execution_finished");
      }
    }
    const trace = frames.filter((frame) => frame.id !== null);
    expect(appended).toBe(true);
    expect(trace.map((f) => f.data?.phase)).toEqual(["received", "completed", "executing", "completed"]);
    expect(trace.map((f) => f.id)).toEqual(["1", "2", "3", "4"]);
    expect(frames.at(-1)).toMatchObject({ event: "lifecycle", data: { workId: work.workId, status: "completed", complete: true, after: 4 } });
    const output = process.env.FINNOR_TEST_EVIDENCE_DIR;
    if (output) {
      await mkdir(output, { recursive: true });
      await writeFile(resolve(output, "native-instruction-stream.json"), JSON.stringify({
        inputs: { instructionId: id, workId: work.workId },
        steps: ["Receive Work with a synthetic author", "Record first action completion", "Open native stream",
          "Record second action only after first action appears", "Record canonical Work completion", "Read stream to EOF"],
        observed: frames,
        rerun: "vitest run tests/integration/stream-route.test.ts on a disposable migrated database",
      }, null, 2));
    }
  });

  it("Last-Event-ID resumes from that seq — no duplicate frames on reconnect", async () => {
    const id = randomUUID();
    const work = await receiveWork({ tenantId: TENANT_ID, userId: EMPLOYEE_ID, instructionId: id, instruction: "Resume check", channel: "text" });
    await emitInstructionEvent(TENANT_ID, id, "received");
    await emitInstructionEvent(TENANT_ID, id, "context_retrieved", {});
    await emitInstructionEvent(TENANT_ID, id, "planning");
    await emitInstructionEvent(TENANT_ID, id, "failed", {});
    await transitionWork(TENANT_ID, work.workId, "failed", "test_execution_failed");

    const res = await getStream(req(`/api/stream?instructionId=${id}`, { "last-event-id": "2" }));
    const frames = [];
    for await (const frame of readFrames(res)) if (frame.id !== null) frames.push(frame);
    // Only seq 3 (planning) and seq 4 (failed) — seq 1/2 were already seen before
    // this reconnect, never redelivered.
    expect(frames.map((f) => f.data?.phase)).toEqual(["planning", "failed"]);
    expect(frames.map((f) => f.id)).toEqual(["3", "4"]);
  });
});
