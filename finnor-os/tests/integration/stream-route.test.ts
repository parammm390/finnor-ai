import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { migrate } from "../../packages/db/migrate";
import { closePool, withTenant, tenants, users, receiveWork, handoffWork, transitionWork, instructionSessions, MAX_INSTRUCTION_EVENT_PAGE } from "@finnor/db";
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

async function recordObservation(name: string, observation: unknown) {
  const output = process.env.FINNOR_TEST_EVIDENCE_DIR;
  if (!output) return;
  await mkdir(output, { recursive: true });
  await writeFile(resolve(output, name), JSON.stringify(observation, null, 2) + "\n");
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

  it("waits for an in-flight submission and then streams its atomic planning event", async () => {
    const instructionId = randomUUID();
    const url = `/api/stream?instructionId=${instructionId}`;
    expect((await getStream(req(url))).status).toBe(404);
    const opening = getStream(req(`${url}&awaitIntake=1`));
    await new Promise(resolve => setTimeout(resolve, 150));
    await receiveWork({ tenantId: TENANT_ID, userId: EMPLOYEE_ID, instructionId, instruction: "Prepare a specific change for review", channel: "text" });
    await emitInstructionEvent(TENANT_ID, instructionId, "planning", { route: "atomic_effect" });
    const stream = await opening;
    expect(stream.status).toBe(200);
    for await (const frame of readFrames(stream)) {
      if (frame.event === "lifecycle") continue;
      expect(frame.data).toMatchObject({ phase: "planning", payload: { route: "atomic_effect" } });
      return;
    }
    throw new Error("Expected a streamed planning event");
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

  it("preserves pending and superseded instruction boundaries across a Work handoff", async () => {
    const nextOwnerId = randomUUID();
    await withTenant(TENANT_ID, db => db.insert(users).values({
      id: nextOwnerId, tenantId: TENANT_ID, email: `handoff-${nextOwnerId}@example.test`, role: "owner", status: "active",
    }));
    const prepare = async () => {
      const prior = await receiveWork({ tenantId: TENANT_ID, userId: EMPLOYEE_ID, instruction: "Review the first report", channel: "text" });
      await transitionWork(TENANT_ID, prior.workId, "completed", "test_previous_instruction_finished");
      const pending = await receiveWork({ tenantId: TENANT_ID, userId: EMPLOYEE_ID, workId: prior.workId, instruction: "Review the next report", channel: "text" });
      const handoff = await handoffWork({
        tenantId: TENANT_ID, workId: prior.workId, actorId: EMPLOYEE_ID, targetEmployeeId: nextOwnerId,
        expectedOwnerId: EMPLOYEE_ID, authorityContext: { employeeId: nextOwnerId },
      });
      expect(handoff).toMatchObject({ currentOwnerId: nextOwnerId, duplicate: false });
      return { prior, pending, handoff };
    };
    const read = async (id: string) => {
      const response = await getEventPage(req(`/api/instructions/${id}/events`, { "x-user-id": nextOwnerId }), { params: Promise.resolve({ id }) });
      expect(response.status).toBe(200);
      return response.json();
    };
    const continued = await prepare();
    const whilePending = await read(continued.pending.instructionId);
    const whilePrevious = await read(continued.prior.instructionId);
    const start = () => transitionWork(TENANT_ID, continued.prior.workId, "understanding", "test_continuation_started",
      {}, { expectedWorkInputId: continued.pending.workInputId });
    const tryStart = () => start().then(() => null, (error: Error) => error.message);
    const startError = await tryStart();
    let afterCompletion = null;
    let reopened: string | null = null;
    if (startError === null) {
      await transitionWork(TENANT_ID, continued.prior.workId, "completed", "test_continuation_finished",
        {}, { expectedWorkInputId: continued.pending.workInputId });
      afterCompletion = await read(continued.pending.instructionId);
      reopened = await tryStart();
    }
    const replaced = await prepare();
    const newer = await receiveWork({ tenantId: TENANT_ID, userId: nextOwnerId, workId: replaced.prior.workId, instruction: "Review the latest report instead", channel: "text" });
    const superseded = await read(replaced.pending.instructionId);
    const latest = await read(newer.instructionId);
    await recordObservation("instruction-work-handoff.json", {
      inputs: { continued, replaced, newer, nextOwnerId },
      steps: ["Complete previous Work, receive a follow-up and hand off the Work",
        "Observe both traces and try the pending input's first state transition",
        "On success, finish it and confirm a second start is blocked",
        "On a separate Work with the same history, receive a third input and observe both newer traces"],
      observed: { whilePending, whilePrevious, startError, afterCompletion, reopened, superseded, latest },
    });
    expect(whilePending.lifecycle.status).toBe("received");
    expect(whilePrevious.lifecycle.status).toBe("completed");
    expect(startError).toBeNull();
    expect(afterCompletion).toMatchObject({ lifecycle: { status: "completed" } });
    expect(reopened).toMatch(/without a newer active input/);
    expect(superseded.lifecycle.status).toBe("superseded");
    expect(latest.lifecycle.status).toBe("received");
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

  it("keeps a finished instruction closed while a new input on the same Work is active", async () => {
    const prior = await receiveWork({ tenantId: TENANT_ID, userId: EMPLOYEE_ID, instruction: "Review the first report", channel: "text" });
    await emitInstructionEvent(TENANT_ID, prior.instructionId, "received");
    await emitInstructionEvent(TENANT_ID, prior.instructionId, "completed", { actionId: randomUUID() });
    await transitionWork(TENANT_ID, prior.workId, "completed", "test_first_report_finished");
    const followup = await receiveWork({
      tenantId: TENANT_ID, userId: EMPLOYEE_ID, workId: prior.workId, instruction: "Review the next report", channel: "text",
    });
    await transitionWork(TENANT_ID, prior.workId, "understanding", "test_next_report_started", {}, { expectedWorkInputId: followup.workInputId });
    const read = async (id: string) => {
      const response = await getEventPage(req(`/api/instructions/${id}/events`), { params: Promise.resolve({ id }) });
      expect(response.status).toBe(200);
      return response.json();
    };
    const previous = await read(prior.instructionId);
    const current = await read(followup.instructionId);
    await recordObservation("instruction-continuation.json", {
      input: { workId: prior.workId, previousId: prior.instructionId, nextId: followup.instructionId },
      steps: ["complete the first input", "receive and start a second input on the same Work", "read each native instruction page"],
      previous, current,
    });
    expect(previous.lifecycle).toMatchObject({ workId: prior.workId, status: "completed" });
    expect(current.lifecycle).toMatchObject({ workId: prior.workId, status: "understanding" });
  });

  it("reports completion when resuming a drained legacy trace", async () => {
    const id = randomUUID();
    await withTenant(TENANT_ID, db => db.insert(instructionSessions).values({
      id, tenantId: TENANT_ID, userId: EMPLOYEE_ID, instructionText: "Historical instruction restored from storage",
    }));
    await emitInstructionEvent(TENANT_ID, id, "received");
    await emitInstructionEvent(TENANT_ID, id, "completed");
    const legacy = await getEventPage(req(`/api/instructions/${id}/events?after=2`), { params: Promise.resolve({ id }) });
    const body = await legacy.json();
    const original = req(`/api/stream?instructionId=${id}`, { "last-event-id": "2" });
    const deadline = AbortSignal.timeout(1_800);
    const response = await getStream(new Request(original, { signal: deadline }));
    const frames = [];
    for await (const frame of readFrames(response)) frames.push(frame);
    await recordObservation("instruction-legacy-resume.json", {
      inputs: { id, after: 2 }, steps: ["restore a historical instruction", "read from the last saved sequence with both transports"], body, frames,
      reachedTestDeadline: deadline.aborted,
    });
    expect(legacy.status).toBe(200);
    expect(body).toMatchObject({ events: [], lifecycle: { workId: null, terminalPhase: "completed" } });
    expect(response.status).toBe(200);
    expect(frames.at(-1)).toMatchObject({ event: "lifecycle", data: { workId: null, terminalPhase: "completed", complete: true, after: 2 } });
    expect(deadline.aborted).toBe(false);
  });

  it("drains every terminal page and uses a common sequence cursor across SSE and polling", async () => {
    const work = await receiveWork({ tenantId: TENANT_ID, userId: EMPLOYEE_ID, instruction: "Review the recorded sequence", channel: "text" });
    const id = work.instructionId;
    const count = MAX_INSTRUCTION_EVENT_PAGE + 2;
    for (let index = 1; index <= count; index++) await emitInstructionEvent(TENANT_ID, id, "step_progress", { index });
    await transitionWork(TENANT_ID, work.workId, "completed", "test_drained_finished");
    const firstResponse = await getEventPage(req(`/api/instructions/${id}/events`), { params: Promise.resolve({ id }) });
    const first = await firstResponse.json();
    expect(firstResponse.status).toBe(200);
    expect(first.events.map((event: { seq: number }) => event.seq)).toEqual(Array.from({ length: MAX_INSTRUCTION_EVENT_PAGE }, (_, i) => i + 1));
    expect(first.page).toMatchObject({ hasMore: true, nextAfter: MAX_INSTRUCTION_EVENT_PAGE });
    const stream = await getStream(req(`/api/stream?instructionId=${id}`, { "last-event-id": String(first.page.nextAfter) }));
    expect(stream.status).toBe(200);
    const frames = [];
    for await (const frame of readFrames(stream)) frames.push(frame);
    await recordObservation("instruction-page-boundary.json", {
      inputs: { after: first.page.nextAfter, workId: work.workId, id, count },
      steps: ["receive Work", "append a full page plus two events", "complete Work", "read one poll page", "resume SSE at the returned cursor"],
      first: { page: first.page, count: first.events.length }, frames,
    });
    expect(frames.filter(frame => frame.id !== null).map(frame => frame.id)).toEqual([String(count - 1), String(count)]);
    expect(frames.at(-1)).toMatchObject({ event: "lifecycle", data: { terminalPhase: "completed", after: count, complete: true } });
  });

  it("does not attribute a later input's completion to an unfinished historical instruction", async () => {
    const prior = await receiveWork({ tenantId: TENANT_ID, userId: EMPLOYEE_ID, instruction: "Review the first draft", channel: "text" });
    await emitInstructionEvent(TENANT_ID, prior.instructionId, "received");
    await transitionWork(TENANT_ID, prior.workId, "executing", "test_first_draft_started");
    const next = await receiveWork({
      tenantId: TENANT_ID, userId: EMPLOYEE_ID, workId: prior.workId, instruction: "Review the revised draft", channel: "text",
    });
    await emitInstructionEvent(TENANT_ID, next.instructionId, "received");
    await transitionWork(TENANT_ID, next.workId, "completed", "test_revised_draft_finished", {}, { expectedWorkInputId: next.workInputId });
    const read = async (id: string) => {
      const response = await getEventPage(req(`/api/instructions/${id}/events`), { params: Promise.resolve({ id }) });
      expect(response.status).toBe(200);
      return response.json();
    };
    const historical = await read(prior.instructionId);
    const latest = await read(next.instructionId);
    const response = await getStream(req(`/api/stream?instructionId=${prior.instructionId}`));
    const frames = [];
    for await (const frame of readFrames(response)) frames.push(frame);
    await recordObservation("instruction-superseded.json", {
      inputs: { prior: prior.instructionId, next: next.instructionId, workId: prior.workId },
      steps: ["accept the first input", "advance Work to executing", "accept and complete a later input", "read both traces and resume the earlier stream"],
      historical, latest, frames,
    });
    expect(historical.lifecycle).toMatchObject({ workId: prior.workId, status: "superseded", terminalPhase: "superseded" });
    expect(latest.lifecycle).toMatchObject({ workId: next.workId, status: "completed", terminalPhase: "completed" });
    expect(frames.filter(frame => frame.id !== null).map(frame => frame.id)).toEqual(["1"]);
    expect(frames.at(-1)).toMatchObject({
      event: "lifecycle", data: { workId: prior.workId, terminalPhase: "superseded", complete: true, after: 1 },
    });
  });
});
