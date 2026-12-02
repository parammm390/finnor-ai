import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  appendEmployeeConversationMessage, beginWorkPlannerAttempt, canReadEmployeeWork, claimWorkRecovery, createEmployeeConversationThread, ExactWorkIntakeConflict,
  getPool, latestWorkInput, loadEmployeeConversationThread, MAX_BACKGROUND_SCAN_BATCH, readableEmployeeWorkIds, receiveWork,
  transitionWork, workAggregate, WorkRecoveryAuthorizationError, WorkTransitionConflictError,
} from "@finnor/db";
import { workCasesPage } from "@finnor/read-models";
import { linkEmployeeConversationTurnToWork, persistEmployeeAssistantTurn } from "@finnor/orchestration";
import { JobQueue } from "../../apps/worker/src/queue";
import { POST as cancel } from "../../apps/api/app/api/instructions/[id]/cancel/route";
import { GET as activity } from "../../apps/api/app/api/activity/route";
import { GET as approvals } from "../../apps/api/app/api/actions/pending/route";
import { GET as threads } from "../../apps/api/app/api/threads/route";
import { createNativeOwnerDatabase } from "../../scripts/s7/native-owner-database.mjs";

let database: Awaited<ReturnType<typeof createNativeOwnerDatabase>>;
type Scope = { tenantId: string; userId: string };

const file = "tests/integration/historical-work.property.test.ts";
const previousOptions = fc.readConfigureGlobal();
const databaseEnvironment = ["NODE_ENV", "AUTH_DEV_BYPASS", "SECRETS_PROVIDER", "FINNOR_TEST_MANAGED_EXTENSIONS",
  "LOG_LEVEL", "FINNOR_CAPABILITY_WORKER_DATABASE_URL", "FINNOR_CAPABILITY_NATIVE_WORKER_ROLE", "DATABASE_URL"];
const originalEnvironment = new Map(databaseEnvironment.map(key => [key, process.env[key]]));
let evidence: string, sourceHash: string, observations: unknown;

beforeAll(async () => {
  const directory = process.env.FINNOR_HISTORICAL_PROPERTY_EVIDENCE_DIR ?? tmpdir();
  await mkdir(directory, { recursive: true });
  evidence = await mkdtemp(join(directory, "historical-work-"));
  sourceHash = createHash("sha256").update(await readFile(file)).digest("hex");
  delete process.env.FINNOR_CAPABILITY_NATIVE_WORKER_ROLE;
  database = await createNativeOwnerDatabase();
  const replaySeed = process.env.FINNOR_PROPERTY_SEED;
  if (replaySeed !== undefined && !/^-?\d+$/.test(replaySeed)) throw new Error("Expected an integer FINNOR_PROPERTY_SEED");
  fc.configureGlobal({ ...previousOptions, ...(replaySeed === undefined ? {} : { seed: Number(replaySeed) }), verbose: 2,
    asyncReporter: async result => {
      observations = { seed: result.seed, runs: result.numRuns, executions: result.executionSummary,
        counterexample: result.counterexample, path: result.counterexamplePath };
      if (result.failed) throw new Error(fc.defaultReportMessage(result) ?? "Property failed");
    } });
}, 90_000);
beforeEach(({ task, onTestFinished }) => {
  observations = undefined;
  onTestFinished(async () => {
    const receipt = { file, sourceHash, test: task.name, result: task.result?.state, observations,
      rerun: "Set FINNOR_PROPERTY_SEED to the recorded seed and run npx vitest run " + file };
    const name = task.name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    await writeFile(join(evidence, name + ".json"), JSON.stringify(receipt, null, 2) + "\n");
  });
});
afterAll(async () => {
  fc.configureGlobal(previousOptions);
  if (evidence) console.log("Historical Work property evidence:", evidence);
  try { await database?.stop(); } finally {
    for (const [key, value] of originalEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

async function newScope(): Promise<Scope> {
  const tenantId = randomUUID(), userId = randomUUID();
  await database.admin.query("INSERT INTO finnor_os.tenants (id, name) VALUES ($1, 'Historical properties')", [tenantId]);
  await database.admin.query("INSERT INTO finnor_os.tenant_vertical_assignments (tenant_id, vertical_key, source_system, created_by) VALUES ($1, 'none', 'test:property', 'system:vitest')", [tenantId]);
  await database.admin.query("INSERT INTO finnor_os.users (id, tenant_id, role, email) VALUES ($1, $2, 'owner', $3)",
    [userId, tenantId, userId + "@example.test"]);
  return { tenantId, userId };
}

// Independent namespaces keep shrunk or replayed cases isolated. Only the suffix
// varies within a case, so the generated index fully determines PostgreSQL UUID order.
function rowId(namespace: string, index: number): string {
  return namespace.slice(0, 24) + (index + 1).toString(16).padStart(12, "0");
}
const instant = (microseconds: number) => "2031-03-01T09:00:00." + String(microseconds).padStart(6, "0") + "Z";
const fractions = fc.array(fc.constantFrom(0, 1, 2, 999, 1000, 1001), { maxLength: 8 });
const sizes = fc.array(fc.integer({ min: 1, max: 5 }), { minLength: 1, maxLength: 4 });

function request(scope: Scope, path: string, limit: number, key: string, cursor?: string): Request {
  const url = new URL(path, "http://localhost");
  url.searchParams.set("limit", String(limit));
  if (cursor !== undefined) url.searchParams.set(key, cursor);
  return new Request(url, { headers: { "x-tenant-id": scope.tenantId, "x-user-id": scope.userId, "x-user-role": "owner" } });
}

type Page = { rows: string[]; cursor: string | null; hasMore: boolean };
async function checkPages(expected: string[], limits: number[], read: (limit: number, cursor?: string) => Promise<Page>, initial?: string, presentationOrder = false) {
  const cursors = new Set<string>();
  let offset = 0, page = 0, cursor = initial;
  for (;;) {
    const limit = limits[page++ % limits.length]!;
    const actual = await read(limit, cursor);
    const slice = expected.slice(offset, offset + limit);
    // Work cases prioritize the selected page for display after its roots are selected.
    if (presentationOrder) expect([...actual.rows].sort()).toEqual([...slice].sort());
    else expect(actual.rows).toEqual(slice);
    offset += slice.length;
    expect(actual.hasMore).toBe(offset < expected.length);
    if (offset === expected.length) return actual.cursor;
    expect(actual.cursor).toBeTruthy();
    expect(cursors.has(actual.cursor!)).toBe(false);
    cursors.add(actual.cursor!);
    cursor = actual.cursor!;
  }
}
async function json(response: Response) {
  const body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  return body;
}

describe("historical Work regressions against disposable PostgreSQL", () => {
  // Regression: d83d9b9f 7a534862 ac75dc81 1493ef01 08d50627
  it("changing page sizes preserves every thread, Work case and approval across timestamp ties", async () => {
    await fc.assert(fc.asyncProperty(fractions, sizes, async (times, limits) => {
      const scope = await newScope();
      const rows = times.map((time, i) => ({ time, id: rowId(scope.tenantId, i), i }));
      for (const { id, time } of rows) {
        const stamp = instant(time);
        await receiveWork({ ...scope, workId: id, instructionId: randomUUID(), channel: "text", instruction: "Review case" });
        await database.admin.query("UPDATE finnor_os.works SET updated_at = $2 WHERE id = $1", [id, stamp]);
        await database.admin.query(`INSERT INTO finnor_os.employee_conversation_threads (id, tenant_id, owner_employee_id, title, last_activity_at)
          VALUES ($1, $2, $3, 'Investigation', $4)`, [id, scope.tenantId, scope.userId, stamp]);
        await database.admin.query(`INSERT INTO finnor_os.domain_actions (id, tenant_id, action_type, payload, status, summary, created_at)
          VALUES ($1, $2, 'record_finding', '{}', 'pending', 'Review', $3)`, [id, scope.tenantId, stamp]);
      }
      const expected = rows.sort((a, b) => b.time - a.time || b.i - a.i).map(r => r.id);
      await checkPages(expected, limits, async (limit, cursor) => {
        const p = await json(await threads(request(scope, "/api/threads", limit, "cursor", cursor)));
        return { rows: p.threads.map((t: {id: string}) => t.id), cursor: p.nextCursor, hasMore: p.nextCursor !== null };
      });
      await checkPages(expected, limits, async (limit, cursor) => {
        const p = await workCasesPage(scope.tenantId, { employeeId: scope.userId, limit, cursor });
        return { rows: p.items.map(item => item.root.id), cursor: p.page.nextCursor, hasMore: p.page.hasMore };
      }, undefined, true);
      await checkPages(expected, limits, async (limit, cursor) => {
        const p = await json(await approvals(request(scope, "/api/actions/pending", limit, "cursor", cursor)));
        return { rows: p.actions.map((t: {id: string}) => t.id), cursor: p.page.nextCursor, hasMore: p.page.hasMore };
      });
    }), { numRuns: 20, examples: [[[], [2]], [[999, 1, 1, 0, 1000], [1, 2]], [[2, 2, 2, 2], [2]]] });
  });

  // Regression: fa60873f 08d50627
  it("drains the merged activity feed even when different sources share a timestamp and UUID", async () => {
    const entries = fc.array(fc.record({ time: fc.integer({ min: 0, max: 3 }), sources: fc.constantFrom("work_event", "action_log", "both") }), { maxLength: 8 });
    await fc.assert(fc.asyncProperty(entries, sizes, async (input, limits) => {
      const scope = await newScope();
      const action = randomUUID();
      const workId = randomUUID();
      await database.admin.query("INSERT INTO finnor_os.works (id,tenant_id,initial_channel,initial_instruction,created_by) VALUES ($1,$2,'text','Activity fixture',$3)", [workId, scope.tenantId, scope.userId]);
      await database.admin.query(`INSERT INTO finnor_os.domain_actions (id, tenant_id, action_type, payload, status, summary)
        VALUES ($1, $2, 'record_finding', '{}', 'pending', 'Review')`, [action, scope.tenantId]);
      const expected: { key: string; time: number; index: number; rank: number }[] = [];
      for (const [index, entry] of input.entries()) {
        const id = rowId(scope.tenantId, index), stamp = instant(entry.time);
        if (entry.sources !== "work_event") {
          await database.admin.query("INSERT INTO finnor_os.action_log (id,tenant_id,domain_action_id,step,timestamp) VALUES ($1,$2,$3,'review',$4)",
            [id, scope.tenantId, action, stamp]);
          expected.push({ key: "action_log/" + id, time: entry.time, index, rank: 0 });
        }
        if (entry.sources !== "action_log") {
          await database.admin.query("INSERT INTO finnor_os.work_events (id,tenant_id,work_id,seq,event_type,to_status,created_at) VALUES ($1,$2,$3,$4,'review','received',$5)", [id, scope.tenantId, workId, 100 + index, stamp]);
          expected.push({ key: "work_event/" + id, time: entry.time, index, rank: 1 });
        }
      }
      expected.sort((a, b) => a.time - b.time || a.index - b.index || a.rank - b.rank);
      const read = async (limit: number, cursor?: string) => {
        const p = await json(await activity(request(scope, "/api/activity", limit, "since", cursor)));
        return { rows: p.items.map((r: {source: string; id: string}) => r.source + "/" + r.id), cursor: p.nextCursor, hasMore: p.hasMore };
      };
      const start = Buffer.from(JSON.stringify({ v: 1, at: "2031-02-28T00:00:00.000000Z", id: action })).toString("base64url");
      const last = await checkPages(expected.map(r => r.key), limits, read, start);
      if (last) expect(await read(2, last)).toEqual({ rows: [], cursor: last, hasMore: false });
      // Deployed v1 cursors without a source treated the whole (instant, id) pair as consumed.
      if (input.length) {
        const first = input[0]!, id = rowId(scope.tenantId, 0);
        const legacy = Buffer.from(JSON.stringify({ v: 1, at: instant(first.time), id })).toString("base64url");
        const remaining = expected.filter(r => r.time > first.time || (r.time === first.time && r.index > 0));
        await checkPages(remaining.map(r => r.key), limits, read, legacy);
      }
    }), { numRuns: 25, examples: [
      [[{ time: 1, sources: "both" }], [1]],
      [[{ time: 0, sources: "both" }, { time: 1, sources: "both" }], [3]],
    ] });
  });

  // Regression: 6b0dbfd8 3398fa65 462404ad bcf67c7a
  it("concurrent exact replays commit one input and bind every response to its original request", async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 6 }), fc.stringMatching(/^[a-zA-Z0-9 ]{1,30}$/), fc.integer(), async (copies, material, salt) => {
      const scope = await newScope(), workId = randomUUID(), instructionId = randomUUID(), idempotencyKey = randomUUID();
      const mixed = (id: string, mask: number) => Array.from(id, (c, i) => (mask >>> (i % 32)) & 1 ? c.toUpperCase() : c).join("");
      const base = { ...scope, workId, instructionId, channel: "text" as const, instruction: "Review " + material, idempotencyKey, requireExactIntake: true };
      const receipts = await Promise.all(Array.from({ length: copies }, (_, index) => receiveWork({
        ...base, workId: mixed(workId, salt + index), instructionId: mixed(instructionId, ~salt - index),
      })));
      expect(receipts.filter(r => r.created)).toHaveLength(1);
      expect(receipts.filter(r => r.duplicate)).toHaveLength(copies - 1);
      for (const r of receipts) expect([r.workId, r.workInputId, r.instructionId]).toEqual([workId, instructionId, instructionId]);
      const response = { answer: material, salt };
      await database.db.recordWorkResponse({ ...scope, workId, workInputId: instructionId }, response);
      expect((await receiveWork(base)).finalOutcome).toMatchObject({ response });
      await expect(receiveWork({ ...base, instruction: base.instruction + " changed" })).rejects.toBeInstanceOf(ExactWorkIntakeConflict);
      expect((await workAggregate(scope.tenantId, workId))?.inputs).toHaveLength(1);
    }), { numRuns: 12, examples: [[3, "Review", -1]] });
  });

  // Regression: 0f793323
  it("an Investigation keeps the last accepted Work across delayed replies, links and replays of earlier turns", async () => {
    const operation = fc.constantFrom("replay", "link", "reply");
    await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 4 }), fc.array(fc.tuple(operation, fc.nat(3)), { minLength: 1, maxLength: 8 }),
      async (size, operations) => {
        const actor = await newScope();
        const owner = { tenantId: actor.tenantId, ownerEmployeeId: actor.userId };
        const { id: threadId } = await createEmployeeConversationThread(owner);
        const turns = [];
        for (let i = 0; i < size; i++) {
          const instruction = "Review proposal " + i;
          const work = await receiveWork({ ...actor, instruction, channel: "text" });
          const input = { ...owner, threadId, role: "user" as const, channel: "text" as const, originalText: instruction,
            workId: work.workId, workInputId: work.workInputId, instructionId: work.instructionId, idempotencyKey: "user:" + work.instructionId };
          const { message } = await appendEmployeeConversationMessage(input);
          turns.push({ work, input, message });
        }
        const current = turns.at(-1)!.work;
        await transitionWork(actor.tenantId, current.workId, "failed", "intake_pre_orchestration_failed", { recoverable: true },
          { expectedWorkInputId: current.workInputId, expectedStatus: "received" });
        for (const [op, selected] of operations) {
          const { work, input, message } = turns[selected % turns.length]!;
          const identity = { ...actor, employeeId: actor.userId, threadId, workId: work.workId, workInputId: work.workInputId };
          if (op === "replay") {
            const result = await appendEmployeeConversationMessage(input);
            expect(result.duplicate).toBe(true);
            expect(result.message.id).toBe(message.id);
          } else if (op === "link") {
            await linkEmployeeConversationTurnToWork({ ...identity, userMessageId: message.id });
          } else {
            await persistEmployeeAssistantTurn({ ...identity, instructionId: work.instructionId, channel: "text", text: "Reviewed proposal", outcomeRefs: [] });
          }
          const state = await loadEmployeeConversationThread({ ...owner, threadId });
          expect(state?.thread.activeWorkId).toBe(current.workId);
          expect(state?.messages.filter(m => m.role === "user").map(m => m.id)).toEqual(turns.map(t => t.message.id));
        }
      }), { numRuns: 10, examples: [[2, [["replay", 0], ["link", 0], ["reply", 0]]], [3, [["reply", 2], ["reply", 0], ["replay", 1]]]] });
  });

  // Regression: 212564a3 6b0dbfd8 082260a2 e9fef538
  it("retry contention selects one live claim on the last accepted input regardless of wall-clock order", async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 2, maxLength: 6 }), fc.integer({ min: 2, max: 5 }), async (times, contenders) => {
      const scope = await newScope(), workId = randomUUID();
      const ids: string[] = [];
      for (const [i, time] of times.entries()) {
        const receipt = await receiveWork({ ...scope, workId, instructionId: randomUUID(), channel: "text", instruction: "Review revision " + i });
        ids.push(receipt.workInputId);
        await database.admin.query("UPDATE finnor_os.work_inputs SET created_at = $2 WHERE id = $1", [receipt.workInputId, instant(time)]);
      }
      const current = ids.at(-1)!;
      expect((await latestWorkInput(scope.tenantId, workId))?.id).toBe(current);
      const persisted = (await workAggregate(scope.tenantId, workId))?.inputs as Array<{ id: string }>;
      expect(persisted.map(i => i.id).sort()).toEqual([...ids].sort());
      expect(persisted.at(-1)?.id).toBe(current);
      await transitionWork(scope.tenantId, workId, "failed", "test_review_failed");
      const claim = (input: string, key: string) => claimWorkRecovery({
        tenantId: scope.tenantId, workId, requestedBy: scope.userId, expectedWorkInputId: input, attemptKey: "retry:" + key,
      });
      for (const stale of ids.slice(0, -1)) await expect(claim(stale, stale)).rejects.toBeInstanceOf(WorkTransitionConflictError);
      const claims = await Promise.all(Array.from({ length: contenders }, (_, i) => claim(current, "claim-" + i)));
      expect(claims.filter(c => c.claimed)).toHaveLength(1);
      expect(claims.find(c => c.claimed)?.input?.id).toBe(current);
    }), { numRuns: 10, examples: [[[3, 1, 0], 3], [[2, 2], 2]] });
  });
  // Regression: 17034c60 e9fef538 082260a2
  it("an expired Work lease belongs to one active current owner and fences every superseded planner start", async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 6 }), fc.boolean(), async (copies, suspendFirst) => {
      const owner = await newScope(), nextOwner = randomUUID();
      await database.admin.query("INSERT INTO finnor_os.users (id, tenant_id, role, email, status) VALUES ($1,$2,'dispatcher',$3,$4)",
        [nextOwner, owner.tenantId, nextOwner + "@example.test", suspendFirst ? "suspended" : "active"]);
      const received = await receiveWork({ ...owner, instructionId: randomUUID(), channel: "text", instruction: "Review after handoff" });
      const { workId, workInputId } = received;
      await transitionWork(owner.tenantId, workId, "failed", "test_review_failed");
      const claim = (requestedBy: string, attemptKey: string) => claimWorkRecovery({
        tenantId: owner.tenantId, workId, requestedBy, attemptKey, expectedWorkInputId: workInputId,
      });
      const originalKey = "retry:original";
      expect((await claim(owner.userId, originalKey)).claimed).toBe(true);
      await database.admin.query(`UPDATE finnor_os.works SET current_owner_id=$2,
        recovery=jsonb_set(recovery, '{claimedAt}', to_jsonb('2001-01-01T00:00:00.000Z'::text)) WHERE id=$1`, [workId, nextOwner]);
      await expect(claim(owner.userId, "retry:former-owner")).rejects.toBeInstanceOf(WorkRecoveryAuthorizationError);
      if (suspendFirst) {
        await expect(claim(nextOwner, "retry:inactive-owner")).rejects.toBeInstanceOf(WorkRecoveryAuthorizationError);
        await database.admin.query("UPDATE finnor_os.users SET status='active' WHERE id=$1", [nextOwner]);
      }
      const currentKey = "retry:current-owner";
      expect((await claim(nextOwner, currentKey)).input?.id).toBe(workInputId);
      const start = (attemptKey: string) => beginWorkPlannerAttempt({ tenantId: owner.tenantId, workId, workInputId, attemptKey });
      await expect(start(originalKey)).rejects.toBeInstanceOf(WorkTransitionConflictError);
      const attempts = await Promise.all(Array.from({ length: copies }, () => start(currentKey)));
      expect(attempts.filter(a => a.claimed)).toHaveLength(1);
      expect(new Set(attempts.map(a => a.id)).size).toBe(1);
      const { rows } = await database.admin.query("SELECT attempt_key FROM finnor_os.work_planner_attempts WHERE work_id=$1", [workId]);
      expect(rows).toEqual([{ attempt_key: currentKey }]);
    }), { numRuns: 8, examples: [[2, false], [4, true]] });
  });

  // Regression: 893d6f6e 6de8ac0b 66516e58 e4c879df 6b7333d0
  it("projects exactly the active employee's related Work for every combination of creator, owner and assignee", async () => {
    const scope = await newScope();
    const second = randomUUID();
    await database.admin.query("INSERT INTO finnor_os.users (id, tenant_id, role, email) VALUES ($1, $2, 'dispatcher', $3)", [second, scope.tenantId, second + "@example.test"]);
    const principals = [null, scope.userId, second];
    const rows: { id: string; members: (string | null)[] }[] = [];
    for (const creator of principals) for (const owner of principals) for (const assignee of principals) {
      const id = rowId(scope.tenantId, rows.length);
      await database.admin.query(`INSERT INTO finnor_os.works (id, tenant_id, initial_channel, initial_instruction, created_by, current_owner_id, assigned_to)
        VALUES ($1,$2,'text','Review',$3,$4,$5)`, [id, scope.tenantId, creator, owner, assignee]);
      rows.push({ id, members: [creator, owner, assignee] });
    }
    const projections: Array<{ user: string; status: string; expected: string[]; observed: string[] }> = [];
    observations = { rows, projections };
    for (const user of [scope.userId, second]) {
      for (const status of ["active", "suspended"] as const) {
        await database.admin.query("UPDATE finnor_os.users SET status=$2 WHERE id=$1", [user, status]);
        const expected = rows.filter(r => status === "active" && r.members.includes(user)).map(r => r.id).sort();
        const ids = rows.map(r => r.id);
        const visible = (await readableEmployeeWorkIds(scope.tenantId, [...ids, ...ids], user)).sort();
        projections.push({ user, status, expected, observed: visible });
        expect(visible).toEqual(expected);
        const page = await workCasesPage(scope.tenantId, { employeeId: user, limit: 50 });
        expect(page.items.map(item => item.root.id).sort()).toEqual(expected);
        for (const id of ids) expect(await canReadEmployeeWork(scope.tenantId, id, user)).toBe(expected.includes(id));
      }
    }
  });

  // Regression: ad0830d7 08d50627 143142ca a860cb4a
  it("cancels every eligible action across batch boundaries and an identical retry leaves the result unchanged", async () => {
    const limit = MAX_BACKGROUND_SCAN_BATCH;
    await fc.assert(fc.asyncProperty(fc.constantFrom(0, 1, limit - 1, limit, limit + 1, 2 * limit + 1), fc.integer({ min: 0, max: 3 }), async (size, shift) => {
      const scope = await newScope();
      const received = await receiveWork({ ...scope, instructionId: randomUUID(), instruction: "Cancel the review", channel: "text" });
      await transitionWork(scope.tenantId, received.workId, "planning", "planning_started", {}, { expectedWorkInputId: received.workInputId });
      const states = ["draft", "approved", "completed", "rejected"] as const;
      const inputs = Array.from({ length: size }, (_, i) => ({
        id: rowId(scope.tenantId, i), status: states[(i + shift) % states.length]!, at: instant(i % 3),
      }));
      await database.admin.query(`INSERT INTO finnor_os.domain_actions (id,tenant_id,work_id,instruction_id,action_type,payload,status,summary,created_at)
        SELECT r.id,$1,$2,$3,'record_finding','{}',r.status,'Review',r.at FROM jsonb_to_recordset($4::jsonb) AS r(id uuid,status text,at timestamptz)`,
        [scope.tenantId, received.workId, received.instructionId, JSON.stringify(inputs)]);
      const run = () => cancel(new Request(request(scope, "/api/instructions/" + received.instructionId + "/cancel", 1, "cursor"), { method: "POST" }),
        { params: Promise.resolve({ id: received.instructionId }) });
      await json(await run());
      const verify = async () => {
        const result = await database.admin.query("SELECT id, status FROM finnor_os.domain_actions WHERE tenant_id=$1 ORDER BY id", [scope.tenantId]);
        expect(result.rows).toEqual(inputs.map(({ id, status }) => ({ id, status: status === "completed" ? status : "rejected" })));
        const logs = await database.admin.query("SELECT domain_action_id FROM finnor_os.action_log WHERE tenant_id=$1 AND step='rejected' ORDER BY domain_action_id", [scope.tenantId]);
        expect(logs.rows.map(r => r.domain_action_id)).toEqual(inputs.filter(r => r.status === "draft" || r.status === "approved").map(r => r.id));
      };
      await verify();
      expect(await json(await run())).toMatchObject({ status: "cancelled", duplicate: true });
      await verify();
    }), { numRuns: 8, examples: [[0, 0], [limit, 1], [limit + 1, 2], [2 * limit + 1, 3]] });
  });

  // Regression: 81d613ed bbaac051 cc0c05c7
  it("returns every idle polling connection and dispatches each distinct queued key once under concurrent workers", async () => {
    const previous = process.env.DATABASE_URL;
    process.env.DATABASE_URL = database.workerUrl;
    try {
      await fc.assert(fc.asyncProperty(fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 1, maxLength: 9 }), fc.integer({ min: 2, max: 5 }), async (keys, width) => {
        const type = "test_history_" + randomUUID();
        const calls: number[] = [];
        const worker = () => {
          const q = new JobQueue();
          q.register(type, async payload => { calls.push(Number(payload.key)); }, { protocolVersions: [1], retrySafety: "pure" });
          return q;
        };
        const pool = getPool();
        // A fresh worker for each empty tick exercises checkout and release every time.
        for (let i = 0; i < width; i++) {
          expect(await worker().tick()).toBe(false);
          expect(pool.totalCount - pool.idleCount).toBe(0);
        }
        const producer = worker();
        await Promise.all(keys.map(key => producer.enqueue(type, { key }, type + "/" + key)));
        const distinct = [...new Set(keys)].sort();
        const workers = Array.from({ length: width }, worker);
        for (let i = 0; i < distinct.length; i++) await Promise.all(workers.map(q => q.tick()));
        expect(calls.sort()).toEqual(distinct);
        const rows = await database.admin.query("SELECT status,attempts FROM finnor_os.jobs WHERE type=$1", [type]);
        expect(rows.rows).toEqual(distinct.map(() => ({ status: "completed", attempts: 1 })));
        expect(pool.waitingCount).toBe(0);
      }), { numRuns: 8, examples: [[[1, 1, 2, 2, 3], 3]] });
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
    }
  });

});
