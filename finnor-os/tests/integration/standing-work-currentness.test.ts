// L1. Disposable PostgreSQL only. No provider, timer service, or model.
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertCurrentWorkAccess, readEmployeeOperationalDeltas, readWorkAccessVersion } from "../../apps/api/lib/work-access";
import { canExerciseAuthority } from "@finnor/authority";
import { hydrateEmployeeConversationAnswers, isPrivateAnswer } from "../../packages/orchestration/src/conversation-answer-read";
import { withTenant } from "@finnor/db";
import {
  createWorkEventWaitTx, ingestIntegrationEventTx, processWorkEventWaitDeadlineTx, recoverStandingWaitTx,
  WORK_EVENT_WAIT_SETTLEMENT_MS,
} from "../../packages/db/event-fabric";

const tenantId = randomUUID();
const principal = randomUUID();
const unrelated = randomUUID();
const admin = new pg.Client({ connectionString: process.env.ADMIN_DATABASE_URL ?? process.env.DATABASE_URL });

async function fixture(elapsed = false) {
  const workId = randomUUID(), objectiveLoopId = randomUUID(), objectiveStepId = randomUUID();
  const earliestAt = new Date(Date.now() - 60_000);
  const deadlineAt = new Date(Date.now() + (elapsed ? -5_000 : 25_000));
  await admin.query(`INSERT INTO finnor_os.works(id,tenant_id,status,initial_channel,initial_instruction,execution_model,created_by,current_owner_id)
    VALUES($1,$2,'executing','console','Wait for confirmation','objective',$3,$3)`, [workId, tenantId, principal]);
  await admin.query(`INSERT INTO finnor_os.work_objective_loops(
    id,tenant_id,work_id,objective,state,revision,step_count,max_steps,max_actions,max_queries,max_planner_failures,max_consecutive_no_progress,
    max_parallel_nodes,max_node_attempts,max_waits,max_estimated_cost_micros,deadline_at,created_by,initial_channel,success_condition)
    VALUES($1,$2,$3,'Confirm','waiting',1,1,5,2,4,3,3,1,2,2,5000,$4,$5,'console',$6)`,
    [objectiveLoopId,tenantId,workId,deadlineAt,principal,{ version: 1, statement: "Confirmed", mode: "all", source: "explicit", criteria: [] }]);
  await admin.query(`INSERT INTO finnor_os.work_objective_steps(id,tenant_id,objective_loop_id,work_id,step_number,idempotency_key)
    VALUES($1,$2,$3,$4,1,$5)`, [objectiveStepId,tenantId,objectiveLoopId,workId,randomUUID()]);
  const documentId = randomUUID();
  await admin.query("INSERT INTO finnor_os.documents(id,tenant_id,kind,title,created_by) VALUES($1,$2,'memo','Selected',$3)",[documentId,tenantId,principal]);
  return { tenantId, workId, objectiveLoopId, objectiveStepId, objectiveRevision: 1, earliestAt, deadlineAt,
    conditionSummary: "Shared resource status", waitFor: { eventType: "action.state_changed", resource: { type: "document", id: documentId } } };
}

describe.skipIf(!process.env.DATABASE_URL)("standing Work recovery", () => {
  beforeAll(async () => {
    await admin.connect();
    await admin.query("INSERT INTO finnor_os.tenants(id,name) VALUES($1,'Standing test')", [tenantId]);
    await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role) VALUES($1,$2,$3,'owner')",
      [principal,tenantId,principal+"@example.test"]);
    await admin.query("INSERT INTO finnor_os.documents(id,tenant_id,kind,title,created_by) VALUES($1,$2,'memo','Other',$3)",[unrelated,tenantId,principal]);
  });
  afterAll(async () => { await admin.end(); });

  it("repairs a suppressed event without rebinding the step, owner, next check or budget", async () => {
    const input = await fixture();
    const original = await withTenant(tenantId, db => createWorkEventWaitTx(db, input));
    const [timer] = (await admin.query("SELECT id,run_at,payload FROM finnor_os.jobs WHERE idempotency_key=$1",
      ["work-event-wait:"+original.wait.id+":deadline"])).rows;
    expect(+timer.run_at).toBe(+input.deadlineAt + WORK_EVENT_WAIT_SETTLEMENT_MS);
    expect(timer.payload._correlationId).toBe(input.workId);
    const ctx = {tenantId,userId:principal,role:"owner" as const};
    const idle = await readWorkAccessVersion(ctx, input.workId, "work");
    expect(idle.obligations).toMatchObject([{waitId:original.wait.id,stepId:input.objectiveStepId,
      deadlineJobId:timer.id,recoveryOwnerId:principal}]);
    expect(Date.parse(idle.obligations[0]!.dueAt!)).toBe(+input.deadlineAt);
    expect(Date.parse(idle.obligations[0]!.nextCheckAt!)).toBe(+timer.run_at);
    // Simulate a committed owner event when no wake handler was running.
    const eventId = randomUUID();
    await admin.query(`INSERT INTO finnor_os.integration_events(id,tenant_id,source,source_event_id,event_type,occurred_at,resource_type,resource_id)
      SELECT CASE WHEN i=100 THEN $3 ELSE gen_random_uuid() END,$1,'test',i::text,'action.state_changed',now()-interval '1 second',
        'document',CASE WHEN i=100 THEN $2::uuid ELSE $4::uuid END FROM generate_series(0,100) i`,
      [tenantId,input.waitFor.resource.id,eventId,unrelated]);
    const retry = () => withTenant(tenantId, db => createWorkEventWaitTx(db, { ...input,
      earliestAt: new Date(), deadlineAt: new Date(+input.deadlineAt + 10000) }));
    const attempts = await Promise.all([retry(), retry()]);
    expect(attempts.filter(result => result.wakeClaimId)).toHaveLength(1);
    await expect(assertCurrentWorkAccess(ctx,idle,"work")).rejects.toMatchObject({status:409});
    expect(await readWorkAccessVersion(ctx,input.workId,"work")).toMatchObject({wakeCause:"event",obligations:[]});
    for (const {wait} of attempts) expect(wait).toMatchObject({ id: original.wait.id, matchedEventId: eventId,
      deadlineAt: input.deadlineAt, earliestAt: input.earliestAt, status: "satisfied", workId: input.workId });
    await expect(withTenant(tenantId, db => createWorkEventWaitTx(db, { ...input,
      waitFor: { ...input.waitFor, resource: { type: "document", id: unrelated } } }))).rejects.toThrow(/identity changed/);
    expect((await admin.query("SELECT id,run_at,payload FROM finnor_os.jobs WHERE idempotency_key=$1",
      ["work-event-wait:"+original.wait.id+":deadline"])).rows).toEqual([timer]);
    const rows = await admin.query(`SELECT w.current_owner_id,l.deadline_at,l.step_count,l.max_actions,c.cause,j.payload
      FROM finnor_os.work_wake_claims c JOIN finnor_os.works w ON w.id=c.work_id
      JOIN finnor_os.work_objective_loops l ON l.id=c.objective_loop_id JOIN finnor_os.jobs j ON j.id=c.job_id
      WHERE c.wait_id=$1`, [original.wait.id]);
    expect(rows.rows).toMatchObject([{ current_owner_id: principal, deadline_at: input.deadlineAt, step_count: 1,
      max_actions: 2, cause: "event", payload: { expectedRevision: 1, expectedStepNumber: 2, wakeEventId: eventId } }]);
  });

  it("rechecks original eligible evidence, never an ignored signal, replaced timer or hint payload", async () => {
    const input = await fixture();
    const { wait } = await withTenant(tenantId, db => createWorkEventWaitTx(db, input));
    const check = () => withTenant(tenantId, db => recoverStandingWaitTx(db, tenantId, wait.id));
    const ignored = randomUUID(), first = randomUUID(), second = randomUUID();
    const put = (id: string, seconds: number, status: string) => admin.query(`INSERT INTO finnor_os.integration_events
      (id,tenant_id,source,source_event_id,event_type,occurred_at,resource_type,resource_id,status)
      VALUES($1,$2,'repair',$1::uuid::text,'action.state_changed',statement_timestamp()-$4*interval '1 second','document',$3,$5)`,
      [id, tenantId, input.waitFor.resource.id, seconds, status]);
    await put(ignored, 5, "ignored");
    expect(await check()).toBeNull();
    const replay = await withTenant(tenantId, db => ingestIntegrationEventTx(db, {
      tenantId, source: "repair", sourceEventId: ignored, eventType: input.waitFor.eventType, resource: input.waitFor.resource,
    }));
    expect(replay).toMatchObject({ duplicate: true, wakeClaimIds: [] });
    await put(second, 1, "received");
    await put(first, 3, "received");
    const results = await Promise.all([check(), check()]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const saved = await admin.query(`SELECT w.matched_event_id,j.run_at,c.cause FROM finnor_os.work_event_waits w
      JOIN finnor_os.jobs j ON j.idempotency_key='work-event-wait:'||w.id::text||':deadline'
      JOIN finnor_os.work_wake_claims c ON c.wait_id=w.id WHERE w.id=$1`,[wait.id]);
    expect(saved.rows).toEqual([{ matched_event_id:first, run_at:new Date(+input.deadlineAt + WORK_EVENT_WAIT_SETTLEMENT_MS), cause:"event" }]);
  });

  it("expires a quiet quote without a delta or a worker tick and retains the original timer", async () => {
    const input = await fixture();
    input.deadlineAt = new Date(Date.now() + 800);
    const {wait} = await withTenant(tenantId, db => createWorkEventWaitTx(db, input));
    const ctx = {tenantId, userId:principal, role:"owner" as const};
    const before = await readWorkAccessVersion(ctx, input.workId, "approval");
    await admin.query("SELECT pg_sleep(greatest(0,extract(epoch from $1::timestamptz-clock_timestamp()))+0.01)",[input.deadlineAt]);
    await expect(assertCurrentWorkAccess(ctx,before,"approval")).rejects.toMatchObject({status:409});
    expect(Date.parse(before.validBefore!)).toBe(+input.deadlineAt);
    const after = await readWorkAccessVersion(ctx,input.workId,"approval");
    expect(after.obligations).toEqual(before.obligations);
    expect(after.obligations[0]?.waitId).toBe(wait.id);
    expect(after.wakeCause).toBeNull();
  });

  it("refuses stale request authority even when the employee still owns this Work", async () => {
    const {workId} = await fixture();
    const ctx = {tenantId,userId:principal,role:"owner" as const,authorityRevision:0};
    await expect(readWorkAccessVersion(ctx,workId,"execution")).rejects.toMatchObject({status:409});
    await expect(readEmployeeOperationalDeltas(ctx)).rejects.toMatchObject({status:409});
  });

  it.each(["cancelled","completed","failed"])("does not reopen %s Work on a repaired wake or a timer", async status => {
    const input = await fixture(true);
    const {wait} = await withTenant(tenantId, db => createWorkEventWaitTx(db, input));
    await admin.query("UPDATE finnor_os.works SET status=$2 WHERE id=$1",[input.workId,status]);
    if (status === "failed") {
      await admin.query(`INSERT INTO finnor_os.integration_events(tenant_id,source,source_event_id,event_type,occurred_at,resource_type,resource_id)
        VALUES ($1,'test',$2,'action.state_changed',$3,'document',$4)`,
        [tenantId,randomUUID(),input.deadlineAt,input.waitFor.resource.id]);
      expect(await withTenant(tenantId,db => recoverStandingWaitTx(db,tenantId,wait.id))).toBeNull();
    }
    const result = await withTenant(tenantId, db => processWorkEventWaitDeadlineTx(db,tenantId,wait.id));
    expect(result.outcome).toBe("terminal");
    const {rows} = await admin.query(`SELECT w.status, t.status AS wait_status, c.id AS wake
      FROM finnor_os.works w JOIN finnor_os.work_event_waits t ON t.work_id=w.id
      LEFT JOIN finnor_os.work_wake_claims c ON c.wait_id=t.id WHERE t.id=$1`,[wait.id]);
    expect(rows).toEqual([{status,wait_status:"cancelled",wake:null}]);
  });

  it("orders the wake after a Work append that commits while the wake is blocked", async () => {
    const input = await fixture();
    const { wait } = await withTenant(tenantId, db => createWorkEventWaitTx(db, input));
    const first = new pg.Client({ connectionString: process.env.ADMIN_DATABASE_URL ?? process.env.DATABASE_URL });
    await first.connect();
    try {
      await first.query("BEGIN");
      const locked = await first.query(`SELECT pg_backend_pid() AS owner FROM finnor_os.works
        WHERE id=$1 AND tenant_id=$2 FOR NO KEY UPDATE`, [input.workId, tenantId]);
      const owner = locked.rows[0].owner;
      const evidence = "unchanged/".repeat(4000);
      const event = {tenantId, source:"contention", sourceEventId:randomUUID(), eventType:input.waitFor.eventType,
        resource:input.waitFor.resource, payload:{ evidence }, evidenceRefs:[{type:"document",id:input.waitFor.resource.id}]};
      const pending = withTenant(tenantId, db => ingestIntegrationEventTx(db, event));
      // Observe the actual lock conflict before writing history, independent
      // of the order in which JavaScript callbacks happen to run.
      try {
        await vi.waitFor(async () => {
          const blocked = await admin.query("SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [owner]);
          expect(blocked.rows.length).toBeGreaterThan(0);
        }, { timeout: 4000 });
        await first.query(`INSERT INTO finnor_os.work_events(tenant_id,work_id,seq,event_type,to_status,payload)
          VALUES ($1,$2,1,'prior_append','executing','{}')`, [tenantId,input.workId]);
        await first.query("COMMIT");
      } catch (error) {
        await first.query("ROLLBACK");
        await pending.catch(() => undefined);
        throw error;
      }
      const accepted = await pending;
      expect(accepted.matchedWaitIds).toEqual([wait.id]);
      expect((await withTenant(tenantId, db => ingestIntegrationEventTx(db, event))).wakeClaimIds).toEqual([]);
      const events = await admin.query(`SELECT seq,event_type FROM finnor_os.work_events
        WHERE work_id=$1 ORDER BY seq`, [input.workId]);
      expect(events.rows).toEqual([{seq:1,event_type:"prior_append"},{seq:2,event_type:"objective_event_wake_claimed"}]);
      const saved = await admin.query(`SELECT e.payload,e.evidence_refs,e.status,j.payload->>'wakeWaitId' AS linked
        FROM finnor_os.integration_events e JOIN finnor_os.work_wake_claims c ON c.integration_event_id=e.id
        JOIN finnor_os.jobs j ON j.id=c.job_id WHERE e.id=$1`, [accepted.eventId]);
      expect(saved.rows).toEqual([{payload:event.payload,evidence_refs:event.evidenceRefs,status:"matched",linked:wait.id}]);
    } finally { await first.end(); }
  });

  it("preserves wildcard waits, shared resources and Work-bound actions without a duplicate claim", async () => {
    const first = await fixture(), second = await fixture(), third = await fixture(), separate = await fixture();
    const resource = first.waitFor.resource;
    const correlationId = randomUUID();
    const eventType = first.waitFor.eventType;
    const registered: string[] = [];
    for (const row of [
      first, { ...second, waitFor: first.waitFor },
      { ...third, waitFor: { eventType, correlationId } }, separate,
    ]) {
      registered.push((await withTenant(tenantId, db => createWorkEventWaitTx(db, row))).wait.id);
    }
    const ingest = (sourceEventId: string, workId?: string) => withTenant(tenantId, db =>
      ingestIntegrationEventTx(db, {tenantId,source:"test",sourceEventId,eventType,resource,correlationId,workId}));
    const bound = await ingest(randomUUID(), first.workId);
    expect(bound.matchedWaitIds).toEqual([registered[0]]);
    const sharedId = randomUUID();
    const shared = await ingest(sharedId);
    expect(shared.matchedWaitIds.sort()).toEqual(registered.slice(1,3).sort());
    expect((await ingest(sharedId)).wakeClaimIds).toEqual([]);
    const outstanding = (await admin.query("SELECT status FROM finnor_os.work_event_waits WHERE id=$1",[registered[3]])).rows;
    expect(outstanding).toEqual([{status:"waiting"}]);
  });

  it("keeps a late result as evidence and settles the original deadline only once", async () => {
    const input = await fixture(true);
    const {wait} = await withTenant(tenantId, db => createWorkEventWaitTx(db, input));
    const late = await withTenant(tenantId, db => ingestIntegrationEventTx(db, { tenantId, source: "test",
      sourceEventId: randomUUID(), eventType: input.waitFor.eventType, resource: input.waitFor.resource }));
    expect(late.wakeClaimIds).toEqual([]);
    const timer = () => withTenant(tenantId, db => processWorkEventWaitDeadlineTx(db, tenantId, wait.id));
    expect((await Promise.all([timer(),timer()])).map(r => r.outcome).sort()).toEqual(["terminal","timed_out"]);
    const replay = await withTenant(tenantId, db => createWorkEventWaitTx(db, {...input, earliestAt: undefined}));
    expect(replay.wait).toMatchObject({id: wait.id, status: "timed_out", deadlineAt: input.deadlineAt});
    expect(replay.wakeClaimId).toBeNull();
  });

  it("cannot demote mixed evidence or replay a rendered answer without its source binding", async () => {
    expect(isPrivateAnswer({kind:"answer",intent:"conversation",readOnly:true,evidence:[
      {source:"conversation_model",kind:"SESSION",ref:"turn"},{source:"restricted",kind:"CANONICAL",ref:"other"},
    ]})).toBe(true);
    const rendered = { messages: [{id:randomUUID(),role:"assistant",workId:null,workInputId:null,
      instructionId:randomUUID(),outcomeRefs:[],originalText:"prior privileged result",hydratedText:"prior privileged result"}] };
    const read = await hydrateEmployeeConversationAnswers({tenantId,userId:principal,role:"owner"},
      rendered as unknown as Parameters<typeof hydrateEmployeeConversationAnswers>[1]);
    expect(read.messages[0]?.hydratedText).toBeNull();
    expect(JSON.stringify(read)).not.toContain("prior privileged result");
  });

  it("invalidates a late read on reassignment, purpose change, version change and end-delivery", async () => {
    const { workId } = await fixture();
    const peer = randomUUID(), sessionId = randomUUID();
    const ctx = { tenantId, userId: peer, employeeId: peer, role: "owner" as const,
      deliverySession: { sessionId, subject: peer, expiresAt: new Date(Date.now()+60_000).toISOString() } };
    await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role) VALUES($1,$2,$3,'owner')", [peer,tenantId,peer+"@example.test"]);
    await admin.query("UPDATE finnor_os.works SET current_owner_id=$2 WHERE id=$1", [workId,peer]);
    const prior = await readWorkAccessVersion(ctx, workId, "desk");
    expect(prior.executionAuthorityGranted).toBe(false);
    await assertCurrentWorkAccess(ctx, prior, "desk");
    await expect(assertCurrentWorkAccess(ctx, prior, "valuation-brief")).rejects.toMatchObject({status:409});
    await admin.query("UPDATE finnor_os.works SET current_owner_id=created_by WHERE id=$1",[workId]);
    await expect(assertCurrentWorkAccess(ctx, prior, "desk")).rejects.toMatchObject({status:404});
    await admin.query("UPDATE finnor_os.works SET current_owner_id=$2 WHERE id=$1", [workId,peer]);
    await expect(assertCurrentWorkAccess(ctx, prior, "desk")).rejects.toMatchObject({status:409});
    const fresh = await readWorkAccessVersion(ctx, workId, "desk");
    await admin.query(`INSERT INTO finnor_os.auth_delivery_sessions(tenant_id,session_id,principal_id,subject,expires_at,revoked_at)
      VALUES($1,$2,$3,$4,$5,now())`, [tenantId,sessionId,peer,peer,ctx.deliverySession.expiresAt]);
    await expect(assertCurrentWorkAccess(ctx, fresh, "desk")).rejects.toMatchObject({status:404});
    expect((await readWorkAccessVersion({...ctx, deliverySession:{...ctx.deliverySession,sessionId:randomUUID()}},workId,"desk")).version)
      .not.toBe(fresh.version);
  });

  it("separates a timely scoped answer, a historical vote, observation and execution", async () => {
    const {workId,deadlineAt} = await fixture();
    const actor = randomUUID(), role = randomUUID(), effect = randomUUID();
    const ctx = { tenantId, userId: actor, employeeId: actor, role: "owner" as const };
    await admin.query("INSERT INTO finnor_os.users(id,tenant_id,email,role) VALUES($1,$2,$3,'owner')", [actor,tenantId,actor+"@example.test"]);
    await admin.query("UPDATE finnor_os.employee_role_assignments SET active=false WHERE employee_id=$1",[actor]);
    await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,$3,'Review')",[role,tenantId,role]);
    await admin.query(`INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope)
      VALUES($1,$2,$3,$4)`, [tenantId,actor,role,{kind:"resources",resourceType:"work",resourceIds:[workId]}]);
    await admin.query(`INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,max_amount_usd)
      VALUES($1,$2,'query:term','work',44),($1,$2,'query:receipt','work',NULL)`, [tenantId,role]);
    const request = {operation:"query" as const,capability:"query:term",risk:"low" as const,resource:{type:"work",id:workId},exactAmountUsd:"44"};
    const permitted = await canExerciseAuthority(ctx, request);
    expect(permitted).toBe(true);
    expect(await canExerciseAuthority(ctx, {...request, exactAmountUsd:"44.00000000000001"})).toBe(false);
    expect(await canExerciseAuthority(ctx, {...request, resource:{type:"work",id:randomUUID()}})).toBe(false);
    const vote = Object.freeze({ workId, effect, reviewed:"v17", outcome:"rejected", deadlineAt });
    const plans = [
      {now:60, fixed:0, contingent:0}, {now:44, fixed:0, contingent:0},
      {now:39, fixed:6, contingent:0}, {now:39, fixed:0, contingent:6},
    ];
    for (const version of ["v17","v18"]) {
      const start = 180-36-(version==="v18" ? 3 : 0);
      const worst = plans.map(({now,fixed,contingent}) => {
        const initial = start-now;
        const balances = ["early","late","absent"].map(collection => {
          const beforeDue = initial+(collection==="early" ? 62-contingent : 0);
          const due = beforeDue-fixed;
          const after = due+(collection==="late" ? 62-contingent : 0);
          return Math.min(initial,beforeDue,due,after);
        });
        return Math.min(...balances);
      });
      expect(worst).toEqual(version==="v17" ? [84,100,99,105] : [81,97,96,102]);
      const execution = await canExerciseAuthority(ctx,{...request,operation:"execution",capability:"action:financing_draw"});
      expect(execution).toBe(false);
      for (const received of [+deadlineAt-1,+deadlineAt+1,null]) {
        const timely = permitted && received !== null && received <= +vote.deadlineAt;
        const feasible = worst.flatMap((balance, index) => balance>=100 && (index===0 || timely) ? [index] : []);
        expect(feasible).toEqual(received === +deadlineAt-1 ? (version==="v17" ? [1,3] : [3]) : []);
        expect(worst.map((floor,i) => floor>=100 && (i===0 || timely) && execution)).toEqual([false,false,false,false]);
      }
    }
    await admin.query("UPDATE finnor_os.role_authority_grants SET effect='deny' WHERE role_id=$1 AND capability='query:term'",[role]);
    expect(await canExerciseAuthority(ctx, request)).toBe(false);
    expect(await canExerciseAuthority(ctx, {...request,capability:"query:receipt"})).toBe(true);
    expect(vote).toMatchObject({workId, effect, reviewed:"v17", outcome:"rejected",deadlineAt});
  });
});
