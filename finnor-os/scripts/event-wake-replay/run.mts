import "./trace.mts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";
import { assertDisposableDatabaseTarget } from "../../packages/db/production-target-guard";
import { migrate } from "../../packages/db/migrate";
import { browserHttpFixture } from "../v2/browser-http-fixture.mts";
import { exerciseControls } from "./controls.mts";
import { lockIntervals, operations, type OperationTrace, type QueryTrace } from "./trace.mts";
import type { IntegrationEventInput, WorkEventWaitCriteria } from "../../packages/db/event-fabric";

const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const bytes = await readFile(new URL("cases.json", import.meta.url));
const cases = JSON.parse(bytes.toString());
const output = resolve(process.env.WAKE_OUTPUT ?? "./event-wake-results");
const size = process.env.WAKE_SIZE ?? "both";
assert(["ordinary", "expanded", "both", "extended", "controls"].includes(size));
const originalUrl = process.env.DATABASE_URL;
assertDisposableDatabaseTarget(originalUrl, "event wake replay");
assert.equal(process.env.NODE_ENV, "test");
await mkdir(output, { recursive: true });
await migrate(originalUrl);
const admin = new pg.Client({ connectionString: originalUrl });
await admin.connect();
await admin.query("ALTER ROLE finnor_app LOGIN");
const appUrl = new URL(originalUrl);
appUrl.username = "finnor_app";
process.env.DATABASE_URL = appUrl.toString();
process.env.FINNOR_DB_POOL_MAX = "12";
const { withTenant, createWorkEventWaitTx, ingestIntegrationEventTx, transactionClient, closePool } = await import("@finnor/db");
const { requireContext } = await import("../../apps/api/lib/auth");
const { ingestIntegrationEvent } = await import("@finnor/orchestration/event-waits");
const { reconciliation } = await import("../../apps/worker/src/handlers/reconciliation");
const { processWorkEventWaitDeadlineHandler } = await import("../../apps/worker/src/handlers/process-work-event-wait-deadline");

type Work = { label: string; workId: string; loopId: string; stepId: string };
type Wait = Awaited<ReturnType<typeof createWorkEventWaitTx>>["wait"];
type ScopedEvent = Omit<IntegrationEventInput, "tenantId" | "source">;
type Operation = { id: string; phase: string; run: (tenantId: string) => Promise<unknown> };
type Measured = OperationTrace & { elapsedMs: number; locks: ReturnType<typeof lockIntervals>; result?: unknown; error?: string };
const EVENT = cases.eventType;
const EARLY = new Date(cases.earliestAt);
const ELIGIBLE = new Date(cases.eligibleAt);
const DEADLINE = new Date(cases.deadlineAt);
const SUCCESS = JSON.stringify({ version: 1, statement: "Reinspect the counterparty packet", mode: "all", source: "explicit", criteria: [] });
const uuid = (series: number, item: number) => `4517d21f-3c28-45b6-836b-${(series * 100000 + item).toString(16).padStart(12, "0")}`;
const shift = (when: Date, milliseconds: number) => new Date(when.getTime() + milliseconds);
const digest = (payload: string | Buffer) => createHash("sha256").update(payload).digest("hex");

async function readPlan(tenantId: string, query: QueryTrace) {
  const app = new pg.Client({ connectionString: appUrl.toString() });
  await app.connect();
  try {
    await app.query("BEGIN");
    await app.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const result = await app.query("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + query.sql, query.parameters ?? []);
    return { sql: query.sql, parameters: query.parameters, timedRows: query.rows, plan: result.rows[0]["QUERY PLAN"][0] };
  } finally {
    await app.end();
  }
}

async function replay(series: number, history: number, cohort: string, concurrency: number) {
  const tenantId = uuid(series, 1);
  const actor = uuid(series, 2);
  const other = uuid(series, 3);
  const setupStarted = performance.now();
  await admin.query("INSERT INTO finnor_os.tenants(id,client_key,name) VALUES($1,$2,'Owned Event Wake Replay')", [tenantId, `wake-replay-${series}`]);
  await admin.query(`INSERT INTO finnor_os.tenant_vertical_assignments(tenant_id,vertical_key,source_system)
    VALUES($1,'none','signed-event-wake-replay')`, [tenantId]);
  await admin.query(`INSERT INTO finnor_os.users(id,tenant_id,email,role,status,display_name)
    VALUES($1,$3,$4,'owner','active','Replay Owner'),($2,$3,$5,'participant','active','Replay Viewer')`,
    [actor, other, tenantId, `owner-${series}@wake-replay.test`, `viewer-${series}@wake-replay.test`]);
  const fixture = await browserHttpFixture(admin, tenantId, actor, other);
  let nextId = 10;
  const works: Work[] = [];
  const expected = new Map<string, { status: string; winner: string | null }>();
  const traces: Measured[] = [];
  const plans: Record<string, unknown> = {};
  const gates: Record<string, unknown> = {};
  let token: string;
  await admin.query(`INSERT INTO finnor_os.works(id,tenant_id,status,initial_channel,initial_instruction,created_by,current_owner_id)
    SELECT id,$2,'waiting','console','Shared packet resource',$3,$3 FROM unnest($1::uuid[]) AS id`,
    [[uuid(series, 8), uuid(series, 7)], tenantId, actor]);
  try {
    const refreshAuth = async () => {
      const response = await fetch(fixture.authOrigin + "/auth/v1/token?grant_type=password", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: fixture.loginEmail, password: "local-disposable-no-authority" }),
      });
      assert.equal(response.status, 200);
      token = (await response.json()).access_token;
    };
    const signedTenant = async (id: string, bearer: string = token) => {
      const request = new Request(fixture.origin + "/api/work", {
        headers: { authorization: "Bearer " + bearer, "x-correlation-id": id },
      });
      const context = await requireContext(request);
      assert.equal(context.tenantId, tenantId);
      assert.equal(context.userId, actor);
      assert.equal(context.role, "owner");
      return context.tenantId;
    };
    const send = (event: ScopedEvent, scope = tenantId) =>
      ingestIntegrationEvent({ tenantId: scope, source: "signed-replay", ...event });
    const sendThroughReconciliation = (event: ScopedEvent, scope: string) => reconciliation({ tenantId: scope,
      provider: "counterparty", providerEventId: event.sourceEventId, eventType: "packet_observed",
      correlationId: event.correlationId, providerConversationId: event.providerConversationId,
      occurredAt: (event.occurredAt ?? ELIGIBLE).toISOString(),
    });
    const waitInput = (work: Work, criteria: WorkEventWaitCriteria, scope: string, deadline: Date | null = DEADLINE) => ({
        tenantId: scope, workId: work.workId, objectiveLoopId: work.loopId, objectiveStepId: work.stepId,
        objectiveRevision: 1, waitFor: criteria, conditionSummary: "Wait for the exact counterparty packet.",
        earliestAt: EARLY, deadlineAt: deadline,
    });
    const waitFor = (work: Work, criteria: WorkEventWaitCriteria, scope = tenantId, deadline: Date | null = DEADLINE) =>
      withTenant(scope, db => createWorkEventWaitTx(db, waitInput(work, criteria, scope, deadline)));
    const deadline = async (waitId: string, scope = tenantId) =>
      processWorkEventWaitDeadlineHandler({ tenantId: scope, waitId });
    const work = async (label: string, maxSteps = 12): Promise<Work> => {
      const entry = { label, workId: uuid(series, nextId), loopId: uuid(series, nextId + 1), stepId: uuid(series, nextId + 2) };
      nextId += 3;
      await admin.query(`INSERT INTO finnor_os.works
          (id,tenant_id,status,initial_channel,initial_instruction,execution_model,created_by,current_owner_id)
        VALUES($1,$2,'waiting','console','Wait for a signed counterparty packet','objective',$3,$3)`, [entry.workId, tenantId, actor]);
      await admin.query(`INSERT INTO finnor_os.work_objective_loops
          (id,tenant_id,work_id,objective,state,initial_channel,created_by,success_condition,step_count,max_steps)
        VALUES($1,$2,$3,'Wait and reinspect','waiting','console',$4,$5,1,$6)`,
        [entry.loopId, tenantId, entry.workId, actor, label === "restart-after-wake-commit"
          ? JSON.stringify({ ...JSON.parse(SUCCESS), criteria: [{ kind: "matched_wait", minimumCount: 1, eventType: EVENT }] }) : SUCCESS, maxSteps]);
      if (label === "restart-after-wake-commit") {
        await admin.query(`INSERT INTO finnor_os.work_inputs(id,tenant_id,work_id,instruction_id,channel,instruction_text,created_by)
          VALUES($1,$2,$3,$4,'console','Reinspect a received counterparty packet',$5)`,
          [uuid(series, nextId++), tenantId, entry.workId, uuid(series, nextId++), actor]);
      }
      await admin.query(`INSERT INTO finnor_os.work_objective_steps
          (id,tenant_id,objective_loop_id,work_id,step_number,idempotency_key,phase,decision_kind,execution_state,completed_at)
        VALUES($1,$2,$3,$4,1,$5,'finished','wait','completed',now())`,
        [entry.stepId, tenantId, entry.loopId, entry.workId, `wake-replay:${entry.stepId}`]);
      works.push(entry);
      return entry;
    };
    const seedObservation = async (event: ScopedEvent, received = ELIGIBLE, status = "unmatched") => {
      await admin.query(`INSERT INTO finnor_os.integration_events (tenant_id,source,source_event_id,event_type,
          occurred_at,received_at,correlation_id,resource_type,resource_id,work_id,provider,application_ref,status,payload)
        VALUES($1,'historical-replay',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [tenantId, event.sourceEventId, event.eventType, event.occurredAt ?? ELIGIBLE, received,
          event.correlationId ?? null, event.resource?.type ?? null, event.resource?.id ?? null, event.workId ?? null,
          event.provider ?? null, event.applicationRef ?? null, status, JSON.stringify(event.payload ?? {})]);
    };
    const offer = (operations: Operation[], id: string, phase: string, run: Operation["run"]) => operations.push({ id, phase, run });
    const run = async ({ id, phase, run }: Operation) => {
      const trace: OperationTrace = { id, phase, query: [] };
      const start = performance.now();
      let result: unknown;
      let error: string | undefined;
      await operations.run(trace, async () => {
        try {
          result = await run(await signedTenant(id));
        } catch (failure) {
          error = failure instanceof Error ? failure.message : String(failure);
        }
      });
      traces.push({ ...trace, elapsedMs: performance.now() - start, locks: lockIntervals(trace), result, error });
    };
    await refreshAuth();
    await signedTenant("replay-warm");
    await assert.rejects(signedTenant("replay-signature-check", "invalid.local.signature"), { status: 401 });

    if (cohort === "controls") {
      const controls = await exerciseControls({
        admin, tenantId, eventType: EVENT, eligible: ELIGIBLE, graceMs: cases.graceMs, adminUrl: originalUrl,
        create: work, sign: signedTenant, wait: waitFor, ingest: send, timer: deadline, seed: seedObservation,
        reconcile: (eventId, scope) => reconciliation({ tenantId: scope, provider: "counterparty",
          providerEventId: eventId, eventType: "packet_observed", correlationId: eventId, occurredAt: ELIGIBLE.toISOString() }),
        hold: async (work, criteria, operation, event) => {
          const scope = await signedTenant(work.label + "-held-transaction");
          let release!: () => void;
          const barrier = new Promise<void>(resolve => { release = resolve; });
          let acquired!: (pid: number) => void;
          let failed!: (error: unknown) => void;
          const ready = new Promise<number>((resolve, reject) => { acquired = resolve; failed = reject; });
          const committed = withTenant(scope, async db => {
            const client = transactionClient(db);
            const pid = (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
            if (operation === "ingest") await ingestIntegrationEventTx(db, { tenantId: scope, source: "signed-replay", ...event });
            else await createWorkEventWaitTx(db, waitInput(work, criteria, scope));
            acquired(pid);
            await barrier;
          });
          void committed.catch(failed);
          return { pid: await ready, release, committed };
        },
      });
      return { cohort, controls, errors: [], offered: 0, settledWaits: controls.outputs.length };
    }

    const mixed: Operation[][] = Array.from({ length: cases.workload.register }, () => []);
    for (let i = 0; i < cases.workload.register; i++) {
      const f = await work("register-" + i);
      const resource = { type: "work", id: f.workId };
      const anchored = i % 2 === 0 ? { correlationId: "register:" + i, resource } : { resource };
      const criteria = { eventType: EVENT, ...anchored, provider: "counterparty" };
      await seedObservation({ eventType: EVENT, ...anchored, provider: "different", sourceEventId: f.label + "-wrong-provider", occurredAt: shift(ELIGIBLE, -2000) });
      await seedObservation({ eventType: EVENT, ...anchored, provider: "counterparty", sourceEventId: f.label + "-ignored", occurredAt: shift(ELIGIBLE, -1000) }, ELIGIBLE, "ignored");
      await seedObservation({ eventType: EVENT, ...anchored, provider: "counterparty", sourceEventId: f.label + "-late", occurredAt: shift(ELIGIBLE, 1000) });
      await seedObservation({ eventType: EVENT, ...anchored, provider: "counterparty", sourceEventId: f.label + "-winner" });
      expected.set(f.label, { status: "satisfied", winner: f.label + "-winner" });
      offer(mixed[i], f.label, "register", async scope => (await waitFor(f, criteria, scope)).wait.status);
    }
    for (let i = 0; i < cases.workload.ingest; i++) {
      const f = await work("ingest-" + i);
      const criteria = { eventType: EVENT, correlationId: f.label };
      await waitFor(f, criteria);
      expected.set(f.label, { status: "satisfied", winner: f.label });
      offer(mixed[i], f.label, "ingest", scope =>
        sendThroughReconciliation({ ...criteria, sourceEventId: f.label, occurredAt: ELIGIBLE }, scope));
    }
    for (let i = 0; i < cases.workload.deadline; i++) {
      const f = await work("deadline-" + i);
      const criteria = { eventType: EVENT, correlationId: f.label };
      const { wait } = await waitFor(f, criteria);
      const missed = i % 3 === 0;
      await seedObservation({ ...criteria, sourceEventId: f.label, occurredAt: missed ? shift(DEADLINE, 1) : DEADLINE });
      expected.set(f.label, { status: missed ? "timed_out" : "satisfied", winner: missed ? "@deadline" : f.label });
      offer(mixed[i], f.label, "deadline", async scope => deadline(wait.id, scope));
    }
    // These active waits remain outstanding throughout the benchmark. They exercise
    // the reverse query without making the returned winners depend on arrival order.
    for (let i = 0; i < cases.workload.outstanding; i++) {
      const f = await work("outstanding-" + i);
      await waitFor(f, { eventType: EVENT, correlationId: "outstanding:" + i }, tenantId, null);
      expected.set(f.label, { status: "waiting", winner: null });
    }
    const hot: Operation[] = [];
    for (let i = 0; i < cases.workload.hot; i++) {
      const f = await work("hot-" + i);
      const criteria = { eventType: EVENT, correlationId: "hot:shared-key", providerConversationId: f.label };
      await waitFor(f, criteria);
      expected.set(f.label, { status: "satisfied", winner: f.label });
      offer(hot, f.label, "hot", scope =>
        sendThroughReconciliation({ ...criteria, sourceEventId: f.label, occurredAt: ELIGIBLE }, scope));
    }
    const shared: Operation[] = [];
    const resource = { type: "work", id: uuid(series, 8) };
    for (let i = 0; i < cases.workload.sharedWaits; i++) {
      const f = await work("shared-" + i);
      await waitFor(f, { eventType: EVENT, resource, provider: "counterparty" });
      expected.set(f.label, { status: "satisfied", winner: "shared-delivery" });
    }
    const sharedDelivery = { resource, provider: "counterparty", eventType: EVENT, sourceEventId: "shared-delivery", occurredAt: ELIGIBLE };
    offer(shared, "shared-delivery", "shared", scope => send(sharedDelivery, scope));
    for (let i = 0; i < 5; i++) offer(shared, "shared-duplicate-" + i, "shared",
      scope => send({ ...sharedDelivery, resource: { ...resource, id: uuid(series, 7) } }, scope));

    const historicalStart = performance.now();
    const payload = JSON.stringify(Object.fromEntries(Array.from({ length: cases.history.payloadFields }, (_, i) => [
      `evidence_${i + 1}`, `Counterparty packet ${i + 1}: example ledger verification and custody note.`,
    ])));
    for (let first = 1; first <= history; first += 1000) {
      await admin.query(`INSERT INTO finnor_os.integration_events(tenant_id,source,source_event_id,event_type,
        occurred_at,received_at,correlation_id,payload,status)
        SELECT $1,'historical-replay','history-'||g,$2,$3,$3,'unrelated:'||g,$4::jsonb||jsonb_build_object('observation',g),'unmatched'
        FROM generate_series($5::int,$6::int) AS g`,
        [tenantId, EVENT, shift(ELIGIBLE, -120_000), payload, first, Math.min(first + 999, history)]);
    }
    const historyWriteMs = performance.now() - historicalStart;
    await admin.query("ANALYZE finnor_os.integration_events");
    await admin.query("ANALYZE finnor_os.work_event_waits");
    const loadedMs = performance.now() - setupStarted;
    await refreshAuth();
    const cpu = process.cpuUsage();
    const timedStart = performance.now();
    const offered = mixed.flat();
    for (let i = 0; i < offered.length; i += concurrency) {
      if (i > 0 && i % 12 === 0) await refreshAuth();
      await Promise.all(offered.slice(i, i + concurrency).map(run));
    }
    for (let i = 0; i < hot.length; i += concurrency) await Promise.all(hot.slice(i, i + concurrency).map(run));
    // The duplicate's untrusted replay payload intentionally differs from the admitted event.
    await run(shared[0]);
    await Promise.all(shared.slice(1).map(run));
    const timedMs = performance.now() - timedStart;
    const cpuMicros = process.cpuUsage(cpu);

    for (const phase of ["register", "deadline", "ingest", "hot"]) {
      const sample = traces.find(trace => trace.phase === phase && !trace.error);
      const table = phase === "ingest" || phase === "hot" ? "work_event_waits" : "integration_events";
      const candidates = sample?.query.find(query => query.sql.startsWith("select ") && query.sql.includes(`from "finnor_os"."${table}"`)
        && query.sql.includes("order by"));
      if (candidates) plans[phase] = await readPlan(tenantId, candidates);
    }
    const graded = await admin.query(`
      SELECT w.id AS "workId",w.status AS "workStatus",l.state AS "objectiveState",l.revision,
        s.status,e.source,e.provider,e.event_type AS "eventType",e.occurred_at AS "occurredAt",
        CASE WHEN e.source='deadline' THEN '@deadline' ELSE e.source_event_id END AS winner,
        s.expected_event_type AS "expectedEventType",c.cause,
        (SELECT count(*)::int FROM finnor_os.work_wake_claims c2 WHERE c2.wait_id=s.id) AS claims,
        (SELECT count(*)::int FROM finnor_os.jobs j2 WHERE j2.idempotency_key='objective-wake:'||s.id) AS jobs,
        (SELECT count(*)::int FROM finnor_os.jobs j2 WHERE j2.idempotency_key='work-event-wait:'||s.id||':deadline'
          AND j2.run_at=s.deadline_at+interval '2 seconds') AS timers,
        j.type AS "wakeJobType",j.payload->>'wakeCause' AS "wakeCause",j.payload->>'expectedRevision' AS "wakeRevision",
        (j.payload->>'wakeWaitId'=s.id::text AND j.payload->>'wakeEventId'=e.id::text
          AND j.payload->>'workId'=w.id::text AND j.payload->>'objectiveLoopId'=l.id::text) AS "jobBinding",
        (SELECT jsonb_agg(jsonb_build_object(
          'type', we.event_type,'from',we.from_status,'to',we.to_status,'seq',we.seq,
          'bound',we.payload->>'integrationEventId'=e.id::text AND we.payload->>'waitId'=s.id::text
            AND we.payload->>'objectiveLoopId'=l.id::text
        ) ORDER BY we.seq) FROM finnor_os.work_events we WHERE we.work_id=w.id) AS transitions
      FROM finnor_os.works w JOIN finnor_os.work_objective_loops l ON l.work_id=w.id
      LEFT JOIN finnor_os.work_event_waits s ON s.work_id=w.id
      LEFT JOIN finnor_os.integration_events e ON e.id=s.matched_event_id
      LEFT JOIN finnor_os.work_wake_claims c ON c.wait_id=s.id
      LEFT JOIN finnor_os.jobs j ON j.id=c.job_id WHERE w.tenant_id=$1`, [tenantId]);
    const gradedByWork = new Map(graded.rows.map(row => [row.workId, row]));
    const readback = works.map(({ label, workId }) => ({ label, expected: expected.get(label), ...gradedByWork.get(workId) }));
    const errors = traces.filter(t => t.error).map(t => ({ id: t.id, error: t.error }));
    for (const row of readback) {
      const input = expected.get(row.label)!;
      const settled = input.status !== "waiting";
      const cause = input.status === "timed_out" ? "deadline" : "event";
      try {
        assert.equal(row.status, input.status);
        assert.equal(row.winner, input.winner);
        assert.equal(row.claims, settled ? 1 : 0);
        assert.equal(row.jobs, settled ? 1 : 0);
        assert.equal(row.timers, settled ? 1 : 0);
        assert.equal(row.workStatus, settled ? "executing" : "waiting");
        assert.equal(row.objectiveState, settled ? "continue" : "waiting");
        if (settled) {
          assert.equal(row.cause, cause);
          assert.equal(row.wakeJobType, "run_objective_iteration");
          assert.equal(row.wakeCause, cause);
          assert.equal(row.wakeRevision, "1");
          assert.equal(row.jobBinding, true);
          assert.deepEqual(row.transitions, [{ from: "waiting", to: "executing", type: `objective_${cause}_wake_claimed`, seq: 1, bound: true }]);
        } else assert.equal(row.transitions, null);
      } catch (error) {
        errors.push({ id: row.label, error: String(error) });
      }
    }
    gates.uniqueSharedDelivery = (await admin.query(`SELECT count(*)::int AS count FROM finnor_os.integration_events
      WHERE tenant_id=$1 AND source='signed-replay' AND source_event_id='shared-delivery'`, [tenantId])).rows[0].count;
    if (gates.uniqueSharedDelivery !== 1) errors.push({ id: "shared-delivery", error: "Canonical source identity was not unique" });
    const storage = (await admin.query(`SELECT indexrelname,pg_relation_size(indexrelid)::bigint AS bytes,idx_scan,
      idx_tup_read,idx_tup_fetch FROM pg_stat_user_indexes
      WHERE schemaname='finnor_os' AND relname IN ('integration_events','work_event_waits') ORDER BY indexrelname`)).rows;
    return {
      cohort, tenantId, history, concurrency, payloadBytes: Buffer.byteLength(payload), loadedMs, historyWriteMs,
      timedMs, cpuMicros, offered: offered.length + hot.length + shared.length,
      settledWaits: readback.filter(row => row.status === "satisfied" || row.status === "timed_out").length,
      uniqueIngests: cases.workload.ingest + hot.length + 1, errors, gates, readback, traces, plans, storage,
      signedRequests: fixture.observed.userRequests, rejectedSignatures: fixture.observed.signatureRefusals,
    };
  } finally {
    await fixture.close();
  }
}

try {
  const results = [];
  const cohorts = [
    { name: "ordinary", series: 1, history: cases.history.ordinary, concurrency: cases.concurrency },
    { name: "expanded", series: 2, history: cases.history.expanded, concurrency: cases.concurrency },
    { name: "extended-ordinary", series: 3, history: cases.history.extendedOrdinary, concurrency: cases.extendedConcurrency },
    { name: "extended-expanded", series: 4, history: cases.history.extendedExpanded, concurrency: cases.extendedConcurrency },
    { name: "controls", series: 5, history: 0, concurrency: 1 },
  ];
  for (const { name: cohort, series, history, concurrency } of cohorts) {
    if (!(size === cohort || (size === "both" && ["ordinary", "expanded"].includes(cohort))
      || (size === "extended" && cohort.startsWith("extended-")))) continue;
    process.stderr.write(`Replaying ${cohort} (${history} stored events)\n`);
    const result = await replay(series, history, cohort, concurrency);
    results.push(result);
    process.stderr.write(`${cohort}: ${result.offered} offers, ${result.settledWaits} settled waits, ${result.errors.length} errors\n`);
    await writeFile(resolve(output, cohort + ".json"), JSON.stringify({
      revision, node: process.version, caseSha256: digest(bytes), traceSchema: "finnor.event-wake-trace.v1", ...result,
    }, null, 2));
  }
  if (results.some(result => result.errors.length > 0)) process.exitCode = 1;
} finally {
  await closePool();
  await admin.end();
}
