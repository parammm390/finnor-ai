import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type pg from "pg";
import type { createWorkEventWaitTx, IntegrationEventInput, WorkEventWaitCriteria } from "../../packages/db/event-fabric";

type Work = { label: string; workId: string; loopId: string; stepId: string };
type WaitResult = Awaited<ReturnType<typeof createWorkEventWaitTx>>;
type Observation = Omit<IntegrationEventInput, "tenantId" | "source">;
type ScopedClient = Pick<pg.Client, "query">;
type CommitHeld = { pid: number; release: () => void; committed: Promise<void> };
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, Math.max(ms, 0)));
const instant = (ms: number) => new Date(ms);
const exec = promisify(execFile);

export async function exerciseControls(input: {
  admin: pg.Client;
  tenantId: string;
  eventType: string;
  eligible: Date;
  graceMs: number;
  adminUrl: string;
  create: (label: string, maxSteps?: number) => Promise<Work>;
  sign: (id: string) => Promise<string>;
  wait: (work: Work, criteria: WorkEventWaitCriteria, scope: string, deadline?: Date | null) => Promise<WaitResult>;
  ingest: (observation: Observation, scope: string) => Promise<unknown>;
  hold: (work: Work, criteria: WorkEventWaitCriteria, operation: "register" | "ingest", event: Observation) => Promise<CommitHeld>;
  reconcile: (eventId: string, scope: string) => Promise<void>;
  timer: (waitId: string, scope: string) => Promise<void>;
  seed: (observation: Observation, received?: Date) => Promise<void>;
}) {
  const { admin, tenantId, eventType, eligible, graceMs, create, sign, wait, ingest, hold, timer, seed } = input;
  const outputs = [];
  const checks = [];
  const signed = async <T,>(name: string, fn: (scope: string) => Promise<T>) => fn(await sign(name));
  const relevant = (name: string, occurredAt = eligible): Observation =>
    ({ eventType, sourceEventId: name, correlationId: name, occurredAt });
  const read = async (work: Work, winner: string, cause: "event" | "deadline") => {
    const { rows } = await admin.query(`SELECT s.id AS "waitId",w.status AS "workStatus",l.state,s.status,
      CASE WHEN e.source='deadline' THEN '@deadline' ELSE e.source_event_id END AS winner,
      e.occurred_at AS "eventOccurredAt",s.deadline_at AS deadline,
      t.run_at AS "settlementAt", c.cause,c.consumed_at IS NOT NULL AS consumed,j.status AS "jobStatus",
      (j.payload->>'wakeEventId'=e.id::text AND j.payload->>'wakeWaitId'=s.id::text) AS bound,
      (SELECT count(*)::int FROM finnor_os.work_wake_claims c2 WHERE c2.wait_id=s.id) AS claims,
      (SELECT count(*)::int FROM finnor_os.work_events we WHERE we.work_id=w.id AND we.from_status='waiting'
        AND we.to_status='executing' AND we.event_type='objective_'||c.cause||'_wake_claimed'
        AND we.payload->>'integrationEventId'=e.id::text) AS transitions
      FROM finnor_os.work_event_waits s JOIN finnor_os.integration_events e ON e.id=s.matched_event_id
      JOIN finnor_os.works w ON w.id=s.work_id JOIN finnor_os.work_objective_loops l ON l.id=s.objective_loop_id
      JOIN finnor_os.work_wake_claims c ON c.wait_id=s.id JOIN finnor_os.jobs j ON j.id=c.job_id
      LEFT JOIN finnor_os.jobs t ON t.idempotency_key='work-event-wait:'||s.id||':deadline'
      WHERE s.tenant_id=$1 AND s.work_id=$2`, [tenantId, work.workId]);
    assert.equal(rows.length, 1, work.label);
    const row = rows[0];
    assert.equal(row.winner, winner, work.label);
    assert.equal(row.cause, cause);
    assert.equal(row.status, cause === "event" ? "satisfied" : "timed_out");
    assert.equal(row.workStatus, "executing");
    assert.equal(row.state, "continue");
    assert.equal(row.claims, 1);
    assert.equal(row.transitions, 1);
    assert.equal(row.bound, true);
    if (row.deadline) assert.equal(row.settlementAt.getTime() - row.deadline.getTime(), graceMs);
    outputs.push({ label: work.label, ...row });
    return row;
  };
  const blockedBy = async (pid: number, blocker: ScopedClient) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const query = await blocker.query(`SELECT pid,wait_event_type FROM pg_stat_activity
        WHERE $1=ANY(pg_blocking_pids(pid)) ORDER BY pid`, [pid]);
      if (query.rows.length > 0) return query.rows;
      await pause(20);
    }
    throw new Error("Expected a registration, admission or timer to queue behind the uncommitted owner");
  };

  for (const first of ["ingest", "register"] as const) {
    const f = await create("commit-" + first + "-first");
    const event = relevant(f.label);
    const criteria = { eventType, correlationId: f.label };
    const pending = await hold(f, criteria, first, event);
    const follower = signed(f.label + "-follower", scope => first === "ingest"
      ? wait(f, criteria, scope)
      : ingest(event, scope));
    try {
      checks.push({ label: f.label, beforeCommit: first,
        blocked: (await blockedBy(pending.pid, admin)).map(row => row.wait_event_type) });
    } finally {
      pending.release();
      await pending.committed;
      await follower;
    }
    await read(f, f.label, "event");
  }

  const legacy = await create("application-only");
  const legacyCriteria = { eventType, applicationRef: "exact:legacy:packet", provider: "counterparty" };
  await signed("legacy-event", scope => ingest({ ...legacyCriteria, applicationRef: "other-application",
    sourceEventId: "legacy-wrong-application", occurredAt: eligible }, scope));
  await signed("legacy-source", scope => ingest({ ...legacyCriteria, sourceEventId: "legacy-source", occurredAt: eligible }, scope));
  await signed("legacy-registration", scope => wait(legacy, legacyCriteria, scope));
  await read(legacy, "legacy-source", "event");
  const legacyWaitFirst = await create("application-only-wait-first");
  const legacyWaitFirstCriteria = { ...legacyCriteria, applicationRef: "exact:legacy:new" };
  await signed("legacy-wait-first", scope => wait(legacyWaitFirst, legacyWaitFirstCriteria, scope));
  await signed("legacy-fresh-source", scope => ingest({ ...legacyWaitFirstCriteria, sourceEventId: "legacy-fresh-source",
    occurredAt: eligible }, scope));
  await read(legacyWaitFirst, "legacy-fresh-source", "event");

  const registered = await create("registered-reconciliation-handler");
  await signed("register-before-reconciliation", scope => wait(registered, { eventType, correlationId: registered.label }, scope));
  await signed("deliver-through-registered-owner", scope => input.reconcile(registered.label, scope));
  await read(registered, registered.label, "event");

  const tied = await create("canonical-received-time-tie");
  const tie = relevant(tied.label);
  // Independent query records the winner in the actual canonical sorted result.
  // The tied source rows have an identical occurred_at and received_at.
  await seed({ ...tie, sourceEventId: "tie-first" });
  await seed({ ...tie, sourceEventId: "tie-second" });
  const canonical = (await admin.query(`SELECT source_event_id,correlation_id FROM finnor_os.integration_events
    WHERE tenant_id=$1 AND event_type=$2 AND status<>'ignored' AND occurred_at<=$3 ORDER BY occurred_at,received_at`,
    [tenantId, eventType, eligible])).rows.find(row => row.correlation_id === tied.label);
  assert(canonical);
  await signed("tie-registration", scope => wait(tied, { eventType, correlationId: tied.label }, scope));
  await read(tied, canonical.source_event_id, "event");

  const deadlineOnly = await create("deadline-only");
  const timerOnly = await signed("register-deadline-only", scope => wait(deadlineOnly, { eventType: "deadline.reached" }, scope, eligible));
  await signed("run-deadline-only", scope => timer(timerOnly.wait.id, scope));
  await read(deadlineOnly, "@deadline", "deadline");
  await signed("run-terminal-timer-again", scope => timer(timerOnly.wait.id, scope));

  const future = await create("committed-before-timeout");
  const before = await create("admitted-inside-grace-before-timeout");
  const after = await create("arrived-after-timeout");
  const deadline = Date.now() + 1100;
  const boundary = deadline + graceMs;
  const futureEvent = relevant(future.label, instant(deadline - 100));
  const beforeEvent = relevant(before.label, instant(deadline - 25));
  const afterEvent = relevant(after.label, instant(deadline - 25));
  await signed("store-observation-before-occurrence", scope => ingest(futureEvent, scope));
  const register = (f: Work) => signed(f.label + "-register", scope =>
    wait(f, { eventType, correlationId: f.label }, scope, instant(deadline)));
  const [futureWait, insideWait, afterWait] = await Promise.all([register(future), register(before), register(after)]);
  assert.equal(futureWait.wait.status, "waiting");
  await signed("timer-inside-settlement-grace", scope => timer(afterWait.wait.id, scope));
  assert.equal((await admin.query("SELECT status FROM finnor_os.work_event_waits WHERE id=$1", [afterWait.wait.id])).rows[0].status, "waiting");

  await pause(boundary - Date.now() - 450);
  const arrivedBeforeMs = Date.now();
  const pending = await hold(before, { eventType, correlationId: before.label }, "ingest", beforeEvent);
  assert(arrivedBeforeMs >= deadline && arrivedBeforeMs < boundary);
  await pause(boundary - Date.now() + 10);
  const timerStartedMs = Date.now();
  const checksInFlight = [
    signed("timer-queued-behind-observation", scope => timer(insideWait.wait.id, scope)),
    signed("timer-reads-precommitted-observation", scope => timer(futureWait.wait.id, scope)),
    signed("timer-wins-before-late-delivery", scope => timer(afterWait.wait.id, scope)),
  ];
  try {
    checks.push({ label: "actual-grace-boundary", graceMs, arrivedOffsetMs: arrivedBeforeMs - boundary,
      timerOffsetMs: timerStartedMs - boundary, blocked: (await blockedBy(pending.pid, admin)).map(row => row.wait_event_type) });
  } finally {
    pending.release();
    await pending.committed;
    await Promise.all(checksInFlight);
  }
  const arrivedAfterMs = Date.now();
  assert(arrivedAfterMs > boundary);
  await signed("late-backdated-commit", scope => ingest(afterEvent, scope));
  checks.push({ label: "late-backdated-commit", arrivedOffsetMs: arrivedAfterMs - boundary });
  await read(before, before.label, "event");
  await read(after, "@deadline", "deadline");
  await read(future, future.label, "event");

  const restart = await create("restart-after-wake-commit", 2);
  // Hold the fixture's other timers and wakes for an idle worker probe and the
  // exact cold delivery. The job under test is still produced by the event owner.
  await admin.query("UPDATE finnor_os.jobs SET run_at=now()+interval '1 day' WHERE tenant_id=$1 AND status='queued'", [tenantId]);
  const workerUrl = new URL(input.adminUrl);
  workerUrl.username = "finnor_worker";
  await admin.query("ALTER ROLE finnor_worker LOGIN");
  const workerEnv = {
    PATH: process.env.PATH, NODE_ENV: "test", DATABASE_URL: workerUrl.toString(),
    FINNOR_TEST_MANAGED_EXTENSIONS: "omit", AWS_SECRETS_REQUIRED: "0", LOG_LEVEL: "silent",
  };
  const invokeWorker = async (expected: "idle" | "delivery") => {
    const child = await exec(process.execPath, ["--import", "tsx", "scripts/event-wake-replay/worker.mts"], {
      env: { ...workerEnv, WAKE_WORKER_EXPECTED: expected }, timeout: 45000, maxBuffer: 500000,
    });
    const receipt = child.stdout.split("\n").find(line => line.startsWith("WAKE_RESTART_RECEIPT "));
    assert(receipt);
    return JSON.parse(receipt.slice("WAKE_RESTART_RECEIPT ".length));
  };
  const old = await invokeWorker("idle");
  const restartCriteria = { eventType, correlationId: restart.label };
  await signed("register-before-worker-restart", scope => wait(restart, restartCriteria, scope, null));
  await signed("commit-before-worker-starts", scope => ingest(relevant(restart.label), scope));
  const prior = await read(restart, restart.label, "event");
  assert.equal(prior.jobStatus, "queued");
  assert.equal(prior.consumed, false);
  const restarted = (await admin.query(`SELECT j.id,j.attempts FROM finnor_os.jobs j
    JOIN finnor_os.work_wake_claims c ON c.job_id=j.id WHERE c.wait_id=$1`, [prior.waitId])).rows[0];
  assert.equal(restarted.attempts, 0);
  // Only the subsequent check-plan proposal is a fixture. The existing compiler,
  // worker delivery fence and check still read and verify the persisted winner.
  let planningCalls = 0;
  const proposalService = createServer(async (request, response) => {
    try {
      assert.equal(request.method, "POST");
      assert.equal(request.url, "/v1/chat/completions");
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.length;
        assert(bytes <= 256_000);
        chunks.push(chunk);
      }
      const prompt = JSON.parse(Buffer.concat(chunks).toString()).messages.find((message: { role: string }) => message.role === "user");
      const goal = JSON.parse(prompt.content).goal;
      assert.equal(goal.criteria.length, 1);
      assert.equal(goal.criteria[0].criterion.kind, "matched_wait");
      const content = JSON.stringify({ candidates: [{ version: 1, candidateKey: "verify-canonical-wake",
        nodes: [{ key: "verify_wake", kind: "check", criterionId: goal.criteria[0].id }] }] });
      planningCalls++;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ id: "local-wake-proposal", model: "wake-check-replay",
        choices: [{ message: { content } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    } catch (error) {
      response.writeHead(400);
      response.end(String(error));
    }
  });
  await new Promise<void>((resolve, reject) => {
    proposalService.once("error", reject);
    proposalService.listen(0, "127.0.0.1", resolve);
  });
  const address = proposalService.address();
  assert(address && typeof address !== "string");
  Object.assign(workerEnv, {
    MISTRAL_API_KEY: "DISPOSABLE_WAKE_CHECK", MISTRAL_MODEL: "wake-check-replay",
    MISTRAL_API_BASE_URL: `http://127.0.0.1:${address.port}/v1`, LLM_PROVIDER_PLANNING_CONSOLE: "mistral",
    NO_PROXY: "localhost,127.0.0.1",
  });
  const started = performance.now();
  let worker;
  try {
    worker = await invokeWorker("delivery");
  } finally {
    proposalService.closeAllConnections();
    await new Promise<void>(resolve => proposalService.close(() => resolve()));
  }
  assert.notEqual(worker.pid, old.pid);
  const afterRestart = (await admin.query(`SELECT j.status,j.attempts,j.last_error AS error,c.consumed_at IS NOT NULL AS consumed,
      (SELECT count(*)::int FROM finnor_os.job_delivery_attempts a WHERE a.job_id=j.id) AS deliveries,
      (SELECT count(*)::int FROM finnor_os.work_wake_claims other WHERE other.wait_id=c.wait_id) AS claims
    FROM finnor_os.jobs j JOIN finnor_os.work_wake_claims c ON c.job_id=j.id WHERE j.id=$1`, [restarted.id])).rows[0];
  checks.push({ label: "actual-worker-restart", elapsedMs: performance.now() - started, resumed: afterRestart, priorWorker: old, worker, planningCalls });
  assert.equal(afterRestart.status, "completed", JSON.stringify(afterRestart));
  assert.equal(afterRestart.attempts, 1);
  assert.equal(afterRestart.deliveries, 1);
  assert.equal(afterRestart.claims, 1);
  assert.equal(afterRestart.consumed, true);
  assert.equal(planningCalls, 1);
  return { outputs, checks };
}
