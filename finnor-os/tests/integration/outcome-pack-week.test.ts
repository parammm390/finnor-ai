import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { expect, it } from "vitest";
import { closePool, configureTenantVertical, getPool, withTenant } from "@finnor/db";
import { assertDisposableDatabaseTarget } from "../../packages/db/production-target-guard";
import { createDocument, appendDocumentVersion } from "@finnor/data-platform";
import {
  addDealParty, createClosingItem, createDeal, createDeliverable, createDependency, createMilestone, createRequest,
  createWorkstream, executePrivateEquityOperationalQuery, fulfillRequest, markClosingItemReady, receiveDeliverable,
  acceptDeliverable, removeDependency, verifyClosingItem, type PeMutationContext, type PrivateEquityOperationalQueryResult,
} from "@finnor/private-equity";
import { configureAgentProfile } from "../../packages/orchestration/src/workforce-runtime";
import { createDefaultPluginRegistry } from "../../packages/orchestration/src/plugin-registry";
import { registerProvider } from "../../packages/orchestration/src/llm";
import { createWorker } from "../../apps/worker/src/index";
import { browserHttpFixture } from "../../scripts/v2/browser-http-fixture.mjs";
import { startWeekClosing } from "../fixtures/outcome-week-closing";

const baseline = "da69265f0c2bf42c431e5b8d53fbee33b9fcbb5a";
const logicalMonday = "2026-12-07T09:00:00Z";
const hourMs = 6_000;
const workerSlots = 4;
const workerPollMs = 2_000;
const cut = { stopHour: 9.15, resumeHour: 9.95 };
const budgets = { maxSteps: 24, maxActions: 1, maxQueries: 12, maxPlannerFailures: 3, maxConsecutiveNoProgress: 5 };
const definitions = [
  { packId: "deal_request_resolution", intent: "open_requests", type: "pe_request", event: "pe_request_fulfilled" },
  { packId: "critical_deal_dependency_resolution", intent: "critical_dependencies", type: "pe_dependency", event: "pe_dependency_removed" },
  { packId: "deal_to_verified_closing_readiness", intent: "closing_readiness", type: "pe_deal", event: "pe_deal_closing_ready" },
] as const;
const id = (n: number) => `f129c430-a8d3-42bd-9000-${n.toString(16).padStart(12, "0")}`;
const tenant = id(1), employee = id(2), reviewer = id(3), company = id(4), role = id(5);
const owner = { partyType: "employee", partyId: employee } as const;
const pe = (person: string): PeMutationContext => ({
  auth: { tenantId: tenant, userId: person, employeeId: person, role: "owner" },
  provenance: { sourceSystem: "fixture:outcome-pack-week", createdBy: person },
});

function fixture(index: number) {
  const pack = definitions[index % 3]!;
  const slot = Math.floor(index / 3);
  const day = Math.floor(slot / 8);
  const block = 8 * day;
  const lastThree = slot % 8 >= 5;
  const permanent = slot % 8 === 7;
  const late = slot % 8 === 6;
  const admission = block + (slot % 8) * 0.10 + (index % 3) * 0.025;
  const deadline = late ? block + 5 : permanent ? 42 : block + 7.85;
  const source = permanent ? null : late ? block + 5.5 : block + 1.25 + (slot % 8) * 0.25 + (lastThree ? 2 : 0);
  const clearance = source === null ? null : source + (pack.intent === "closing_readiness" ? 0.50 : 0.25);
  return {
    ...pack, workId: id(1000 + index), dealId: id(2000 + index), resourceId: id(3000 + index),
    lane: slot % 8, admission, deadline, source, clearance, late, permanent,
    expected: !permanent && !late,
  };
}

type Entry = ReturnType<typeof fixture>;
type NativeClosing = Awaited<ReturnType<Awaited<ReturnType<typeof startWeekClosing>>["prepare"]>>;
type LiveEntry = Entry & {
  loopId?: string; inputId?: string; acceptedAt?: number; documentId?: string; documentVersionId?: string;
  deliveredAt?: number; authorityAt?: number; eligibleAt?: number; clearanceAt?: number; deliverableId?: string;
  native?: NativeClosing;
};
const providerName = "outcome-pack-week-frozen";
const proposals: Array<{ at: number; workId: string; phase: string }> = [];

it.skipIf(!process.env.FINNOR_OUTCOME_WEEK_EVIDENCE)("replays a pinned signed Outcome Pack operating week", async () => {
  const directory = process.env.FINNOR_OUTCOME_WEEK_EVIDENCE!;
  const connectionString = process.env.ADMIN_DATABASE_URL ?? process.env.DATABASE_URL;
  assertDisposableDatabaseTarget(connectionString, "Outcome Pack operating week");
  const admin = new pg.Client({ connectionString });
  let workerStop = new AbortController();
  const probe = process.env.FINNOR_OUTCOME_WEEK_PROBE === "1";
  const entries: LiveEntry[] = Array.from({ length: probe ? 3 : 120 }, (_, index) => fixture(index));
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const freeze = {
    baseline, logicalMonday, hourMs, workerSlots, workerPollMs, cut, budgets, tenant, employee, reviewer, providerName,
    deliveryProtocol: "Scheduled inputs retain their clock and commit after earlier source/approval inputs. Transient deliveries replay their original identity.",
    entries,
  };
  const freezeText = JSON.stringify(freeze, null, 2) + "\n";
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "freeze.json"), freezeText);
  await writeFile(join(directory, "freeze.sha256"), createHash("sha256").update(freezeText).digest("hex") + "\n");
  await admin.connect();
  const sqlRole = "finnor_worker";
  const initialDatabaseUrl = process.env.DATABASE_URL;
  let http: Awaited<ReturnType<typeof browserHttpFixture>> | undefined;
  let checker: Awaited<ReturnType<typeof startWeekClosing>> | undefined;
  let worker: Promise<void> | undefined;
  const faults: Array<{ stage: string; workId?: string; message: string }> = [];
  const employeeReads: Array<{ scheduledAt: number; startedAt: number; finishedAt: number; status: number }> = [];
  const businessSourceWrites: Array<{ workId: string; operation: string; beganAt: number; returnedAt: number; changed: boolean }> = [];
  const retries: Array<{ operation: string; workId: string; attempt: number; at: number; reason: string }> = [];
  const outage: Record<string, number> = {};
  const dbWork: Record<string, number> = {};
  let uninstrument: (() => void) | undefined;
  try {
    if (!connectionString) throw new Error("A migrated disposable PostgreSQL database is required");
    await admin.query("ALTER ROLE finnor_worker LOGIN PASSWORD 'finnor_worker'");
    await admin.query("SET app.test_vertical_mode='explicit'");
    await admin.query("INSERT INTO finnor_os.tenants(id,client_key,name) VALUES($1,'outcome-week','Outcome Pack operating week')", [tenant]);
    await admin.query(`INSERT INTO finnor_os.users(id,tenant_id,email,role,status,display_name) VALUES
      ($1,$3,'employee@outcome.test.invalid','owner','active','Operating employee'),
      ($2,$3,'reviewer@outcome.test.invalid','owner','active','Closing reviewer')`, [employee, reviewer, tenant]);
    await admin.query(`INSERT INTO finnor_os.external_organizations(id,tenant_id,organization_key,name,kind)
      VALUES($1,$2,'week-company','Week diligence fixtures','other')`, [company, tenant]);
    await admin.query("INSERT INTO finnor_os.employee_roles(id,tenant_id,key,name) VALUES($1,$2,'outcome-week-owner','Fixture owner')", [role, tenant]);
    await admin.query(`INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope)
      VALUES($1,$2,$4,'{"kind":"tenant"}'),($1,$3,$4,'{"kind":"tenant"}')`, [tenant, employee, reviewer, role]);
    await admin.query(`INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,resource_type,effect,max_risk,approval_required)
      VALUES($1,$2,'*','*','allow','high',false)`, [tenant, role]);
    await configureTenantVertical({ tenantId: tenant, verticalKey: "private_equity", expectedVersion: 0, createdBy: employee, sourceSystem: "fixture:outcome-pack-week" });
    await configureAgentProfile(tenant, createDefaultPluginRegistry(), {
      key: "outcome-week", maxConcurrentAssignments: 4, name: "Outcome Pack week worker", actor: pe(employee).auth,
      capabilityGrants: [{ kind: "wait", capability: "wait:event" }, { kind: "check", capability: "check:objective_success" },
        ...definitions.map(pack => ({ kind: "query" as const, capability: `query:${pack.intent}` }))],
      autonomyLimits: { maxActions: 1, maxQueries: 11, maxReplans: 4, maxPlannerCalls: 4, maxWallClockMs: 900_000 },
    });
    for (const entry of entries) {
      const ctx = pe(employee);
      await createDeal(ctx, { id: entry.dealId, targetOrganizationId: company, dealLeadEmployeeId: employee, name: `Fixture ${entry.dealId}`,
        signedLoiAt: new Date("2026-12-01T12:00:00Z"), targetClosingAt: new Date("2026-12-18T17:00:00Z") });
      const workstreamId = String((await createWorkstream(ctx, { dealId: entry.dealId, kind: "legal", name: "Deal execution", owner })).row.id);
      if (entry.intent === "open_requests") {
        const partyId = String((await addDealParty(ctx, { dealId: entry.dealId, party: { partyType: "external_organization", partyId: company }, role: "seller" })).row.id);
        await createRequest(ctx, { id: entry.resourceId, dealId: entry.dealId, workstreamId, requestedFromDealPartyId: partyId,
          owner, requestText: "Provide the executed schedule.", requiresAcceptedDeliverable: true });
        entry.deliverableId = String((await createDeliverable(ctx, {
          dealId: entry.dealId, workstreamId, requestId: entry.resourceId, responsibleDealPartyId: partyId,
          description: "Executed schedule", kind: "closing_schedule",
        })).row.id);
      } else if (entry.intent === "critical_dependencies") {
        const milestoneId = String((await createMilestone(ctx, {
          dealId: entry.dealId, name: "Counsel releases filing dependency", kind: "filing", owner, targetAt: new Date("2026-12-11T17:00:00Z"),
        })).row.id);
        const itemId = String((await createClosingItem(ctx, { dealId: entry.dealId, workstreamId, itemText: "Filing packet", category: "filing", owner })).row.id);
        await createDependency(ctx, { id: entry.resourceId, dealId: entry.dealId, blocker: { entityType: "pe_milestone", entityId: milestoneId },
          blocked: { entityType: "pe_closing_item", entityId: itemId } });
      } else {
        await createClosingItem(ctx, { id: entry.resourceId, dealId: entry.dealId, workstreamId, itemText: "Verify signed closing packet", category: "signature", owner });
        await markClosingItemReady(ctx, { closingItemId: entry.resourceId, expectedVersion: 1 });
      }
    }

    const ordinaryUrl = new URL(connectionString);
    ordinaryUrl.username = sqlRole;
    ordinaryUrl.password = sqlRole;
    await closePool();
    process.env.DATABASE_URL = ordinaryUrl.toString();
    process.env.SECRETS_PROVIDER = "env";
    process.env.LLM_PROVIDER_PLANNING_TEXT = providerName;
    process.env.RATE_LIMIT_INTAKE_PER_MINUTE = "1000";
    http = await browserHttpFixture(admin, tenant, employee, reviewer);
    const signed = http;
    const sqlIdentity = (await getPool().query("SELECT current_user,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user")).rows[0];
    expect(sqlIdentity).toEqual({ current_user: sqlRole, rolsuper: false, rolbypassrls: false });
    checker = await startWeekClosing(admin, connectionString, directory, tenant, employee, reviewer, company,
      new Date(Date.now() + 3_600_000).toISOString());
    for (const entry of entries) if (entry.intent === "closing_readiness") {
      entry.native = await checker.prepare(signed, entry.dealId, id(4000 + entries.indexOf(entry)));
    }
    const pgSettings = (await admin.query(`SELECT current_setting('server_version') version,current_setting('max_connections') connections,
      current_setting('shared_buffers') memory,current_setting('track_commit_timestamp') commit_timestamps`)).rows[0];
    const byWork = new Map(entries.map(entry => [entry.workId, entry]));
    registerProvider(providerName, () => ({ name: providerName, contextWindowTokens: 131072, async complete(options) {
      const { goal } = JSON.parse(options.user) as { goal: { workId: string; criteria: Array<{ id: string; criterion: { kind: string } }> } };
      const entry = byWork.get(goal.workId);
      if (!entry) throw new Error("Week fixture received a planner request for an unknown Work");
      proposals.push({ at: Date.now(), workId: entry.workId, phase: "plan" });
      const canonical = goal.criteria.filter(item => ["canonical_query", "decision_evidence"].includes(item.criterion.kind));
      const request = { intent: entry.intent, dealId: entry.dealId };
      return JSON.stringify({ candidates: [{ version: 1, candidateKey: "await-and-verify-owner-change", nodes: [
        { key: "await_prerequisite", kind: "wait", waitFor: {
          eventType: entry.event, resource: { type: entry.type, id: entry.type === "pe_deal" ? entry.dealId : entry.resourceId },
        },
          supports: canonical.map(item => item.id) },
        { key: "read_owner", kind: "query", request, supports: canonical.map(item => item.id), dependsOn: ["await_prerequisite"] },
        ...goal.criteria.map((item, index) => ({ key: `check_${index + 1}`, kind: "check", criterionId: item.id, dependsOn: ["read_owner"] })),
      ] }] });
    } }));
    expect((await signed.read("me")).status).toBe(200);
    expect((await signed.read("me", "invalid")).status).toBe(401);
    const pgQuery = pg.Client.prototype.query;
    pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
      if (this !== admin) {
        const first = args[0] as string | { text?: string };
        const sql = (typeof first === "string" ? first : first?.text ?? "").trim();
        const key = /^([a-z]+)/i.exec(sql)?.[1]?.toUpperCase() ?? "OTHER";
        dbWork[key] = (dbWork[key] ?? 0) + 1;
      }
      return Reflect.apply(pgQuery, this, args);
    } as typeof pgQuery;
    uninstrument = () => { pg.Client.prototype.query = pgQuery; };
    worker = createWorker().runLoop(workerPollMs, workerStop.signal, workerSlots);
    const epoch = Date.now() + 500;
    const time = (hours: number) => epoch + Math.round(hours * hourMs);
    const retry = async <T>(operation: string, entry: LiveEntry, fn: () => Promise<T>): Promise<T> => {
      for (let attempt = 1; ; attempt++) {
        try { return await fn(); }
        catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (attempt === 8 || !/concurrent|serialize|deadlock|^transient HTTP/i.test(message)) throw error;
          retries.push({ operation, workId: entry.workId, attempt, at: Date.now(), reason: message });
          await delay(attempt * 75 + entry.lane * 31);
        }
      }
    };
    const at = async (instant: number, stage: string, entry: LiveEntry | undefined, fn: () => Promise<void>) => {
      await delay(Math.max(0, instant - Date.now()));
      try { await fn(); return true; }
      catch (error) {
        faults.push({ stage, workId: entry?.workId, message: error instanceof Error ? error.message : String(error) });
        return false;
      }
    };
    const versionedDocument = async (entry: LiveEntry) => {
      const sourceBytes = Buffer.from(JSON.stringify({ schema: "finnor.week.fixture.v1", subject: entry.resourceId, signed: true, purpose: entry.intent }));
      const evidence = await retry("store document", entry, () => withTenant(tenant, async db => {
        const { documentId } = await createDocument(db, { tenantId: tenant, kind: "json", title: "Signed deal evidence",
          provenance: { sourceSystem: "fixture:outcome-pack-week", createdBy: reviewer, externalId: entry.resourceId } });
        const version = await appendDocumentVersion(db, {
          tenantId: tenant, documentId, bytes: sourceBytes, mediaType: "application/json", format: "unknown", actor: reviewer, origin: "manual_upload",
          head: { kind: "current", key: "default", expectedVersionId: null },
        });
        return { documentId, versionId: version.id };
      }, reviewer));
      entry.documentId = evidence.documentId;
      entry.documentVersionId = evidence.versionId;
      entry.deliveredAt = Date.now();
      if (entry.deliverableId) await retry("receive deliverable", entry, () => receiveDeliverable(pe(reviewer), {
        dealId: entry.dealId, deliverableId: entry.deliverableId!, expectedVersion: 1, documentId: evidence.documentId,
      }));
      await entry.native?.executed();
    };
    const clear = async (entry: LiveEntry, repeat = false) => {
      if (!entry.documentId) throw new Error("Evidence was not present at the prescribed boundary");
      if (!repeat) entry.authorityAt = Date.now();
      const beganAt = Date.now();
      const ctx = pe(reviewer);
      const result = await retry("clear owner prerequisite", entry, () => entry.intent === "open_requests"
        ? fulfillRequest(ctx, { requestId: entry.resourceId, expectedVersion: 1 })
        : entry.intent === "critical_dependencies"
          ? removeDependency(ctx, { dependencyId: entry.resourceId, expectedVersion: 1, reason: `Counsel cleared filing, evidence ${entry.documentVersionId}` })
          : verifyClosingItem(ctx, { dealId: entry.dealId, closingItemId: entry.resourceId, expectedVersion: 2,
            verifierEmployeeId: reviewer, documentId: entry.documentId }));
      const returnedAt = Date.now();
      businessSourceWrites.push({ workId: entry.workId, operation: entry.event, beganAt, returnedAt, changed: result.changed });
      if (repeat) {
        expect(result.changed).toBe(false);
      } else {
        expect(result.changed).toBe(true);
        await entry.native?.effective();
        entry.clearanceAt = Date.now();
        if (entry.clearance! < entry.deadline) entry.eligibleAt = entry.clearanceAt;
      }
    };
    const pending: Promise<boolean>[] = [];
    if (!probe) pending.push(at(time(cut.stopHour), "worker restart", undefined, async () => {
      outage.stopRequestedAt = Date.now();
      workerStop.abort();
      await worker;
      outage.stoppedAt = Date.now();
      await delay(Math.max(0, time(cut.resumeHour) - Date.now()));
      workerStop = new AbortController();
      worker = createWorker().runLoop(workerPollMs, workerStop.signal, workerSlots);
      outage.restartedAt = Date.now();
    }));
    for (const entry of entries) {
      pending.push(at(time(entry.admission), "signed intake", entry, async () => {
        const started = await retry("sign intake", entry, async () => {
          const response = await signed.request("outcome-packs", {
          packId: entry.packId, channel: "text", input: { dealId: entry.dealId, mode: "approval" },
          instructionId: entry.workId, idempotencyKey: `outcome-week:${entry.workId}`,
          activeContext: { version: 1, capturedAt: new Date(time(entry.admission)).toISOString(),
            source: "text", selectedEntities: [{ entityType: "pe_deal", entityId: entry.dealId }], excludedEntities: [],
            filters: [], surface: { id: "world", route: "/centropy", spatialState: "detail" } },
          budgets: { ...budgets, deadlineAt: new Date(time(entry.deadline)).toISOString() },
          });
          if (response.status === 503 || response.status === 500) throw Error(`transient HTTP ${response.status}`);
          return response;
        });
        expect([200, 202], JSON.stringify(started.body)).toContain(started.status);
        const current = started.body.outcomePack;
        expect(current.workId).toBe(entry.workId);
        entry.loopId = current.objectiveLoopId;
        entry.inputId = current.workInputId;
        entry.acceptedAt = Date.now();
      }));
      if (entry.source === null || entry.clearance === null) continue;
      const document = at(time(entry.source), "document", entry, () => versionedDocument(entry));
      pending.push(document);
      const approval = entry.deliverableId ? at(time(entry.clearance - 0.10), "approval", entry, async () => {
        if (!await document) throw Error("The approved delivery did not commit");
        if (!entry.documentId) throw Error("The prescribed approval is waiting on document arrival");
        await retry("approved deliverable", entry, () => acceptDeliverable(pe(reviewer), {
          dealId: entry.dealId, deliverableId: entry.deliverableId!, expectedVersion: 2, documentId: entry.documentId,
        }));
      }) : document;
      if (approval !== document) pending.push(approval);
      const clearance = at(time(entry.clearance), "canonical clearance", entry, async () => {
        if (!await approval) throw Error("The required owner input did not commit");
        await clear(entry);
      });
      pending.push(clearance);
      if (entry.lane === 0) pending.push(at(time(entry.clearance) + 1_000, "duplicate owner delivery", entry, async () => {
        if (await clearance) await clear(entry, true);
      }));
    }
    const stopAt = probe ? time(8) : time(40);
    for (let scheduledAt = epoch; scheduledAt < stopAt; scheduledAt += 500) {
      pending.push(at(scheduledAt, "ordinary employee read", undefined, async () => {
        const startedAt = Date.now();
        let status = 0;
        try { status = (await signed.read("me")).status; }
        finally { employeeReads.push({ scheduledAt, startedAt, finishedAt: Date.now(), status }); }
      }));
    }
    await Promise.all(pending);
    await delay(Math.max(0, stopAt - Date.now()));
    workerStop.abort();
    await worker;
    uninstrument();
    const timelines = [];
    for (const entry of entries) {
      const [facts, signedWork, canonical] = await Promise.all([
        admin.query(`SELECT l.state,l.reason,l.deadline_at,l.max_steps,l.max_actions,l.max_queries,l.next_run_at,
          w.status work_status,p.status pack_status,p.success_condition,p.final_verification,p.completed_at,
          (SELECT coalesce(jsonb_agg(to_jsonb(s) ORDER BY s.step_number),'[]') FROM finnor_os.work_objective_steps s WHERE s.work_id=w.id) steps,
          (SELECT coalesce(jsonb_agg(to_jsonb(e) ORDER BY e.seq),'[]') FROM finnor_os.work_events e WHERE e.work_id=w.id) events,
          (SELECT coalesce(jsonb_agg(to_jsonb(v)),'[]') FROM finnor_os.work_event_waits v WHERE v.work_id=w.id) waits,
          (SELECT coalesce(jsonb_agg(to_jsonb(c)||jsonb_build_object('commit_at',CASE WHEN current_setting('track_commit_timestamp')='on' THEN pg_xact_commit_timestamp(c.xmin) END)),'[]')
           FROM finnor_os.work_wake_claims c WHERE c.work_id=w.id) wakes,
          (SELECT coalesce(jsonb_agg(to_jsonb(j)),'[]') FROM finnor_os.jobs j WHERE j.tenant_id=w.tenant_id AND j.payload->>'workId'=w.id::text) jobs,
          (SELECT coalesce(jsonb_agg(to_jsonb(q)),'[]') FROM finnor_os.work_query_executions q WHERE q.work_id=w.id) queries,
          (SELECT coalesce(jsonb_agg(to_jsonb(a)),'[]') FROM finnor_os.business_effects a JOIN finnor_os.domain_actions d ON d.id=a.domain_action_id WHERE d.work_id=w.id) effects
          FROM finnor_os.works w JOIN finnor_os.work_objective_loops l ON l.work_id=w.id
          JOIN finnor_os.outcome_pack_runs p ON p.work_id=w.id WHERE w.id=$1`, [entry.workId]),
        signed.read(`works/${entry.workId}/objective`),
        executePrivateEquityOperationalQuery(tenant, { intent: entry.intent, dealId: entry.dealId },
          { userId: employee, employeeId: employee }) as Promise<PrivateEquityOperationalQueryResult>,
      ]);
      const truth = canonical.intent === "closing_readiness" ? canonical.eligible : "rows" in canonical && canonical.rows.length === 0;
      const native = entry.native ? (await admin.query(`SELECT q.id,q.work_id,q.status,q.reason,
        (SELECT jsonb_agg(jsonb_build_object('id',c.id,'at',c.created_at,'accepted',c.accepted,'validUntil',c.valid_until,'reasons',c.body->'reasons') ORDER BY c.created_at)
         FROM finnor_os.pe_closing_checks c WHERE c.programme_id=q.id) checks,
        (SELECT jsonb_agg(jsonb_build_object('key',l.node_key,'action',a.id,'effect',l.business_effect_id,'state',a.status))
         FROM finnor_os.pe_closing_node_links l JOIN finnor_os.domain_actions a ON a.id=l.domain_action_id WHERE l.programme_id=q.id) receipts
        FROM finnor_os.pe_closing_programmes q WHERE q.id=$1`, [entry.native.programmeId])).rows[0] : null;
      const sourceEvents = (await admin.query(`SELECT e.id,e.entity_id,e.event_type,e.occurred_at,
        CASE WHEN current_setting('track_commit_timestamp')='on' THEN pg_xact_commit_timestamp(e.xmin) END committed_at,e.payload FROM finnor_os.business_events e
        WHERE e.tenant_id=$1 AND e.entity_id=$2 ORDER BY e.occurred_at,e.id`, [tenant, entry.resourceId])).rows;
      const nativeEvents = (await admin.query(`SELECT e.id,e.event_type,e.source_event_id,e.status,e.occurred_at,
        CASE WHEN current_setting('track_commit_timestamp')='on' THEN pg_xact_commit_timestamp(e.xmin) END committed_at,e.evidence_refs FROM finnor_os.integration_events e
        WHERE e.tenant_id=$1 AND e.resource_type=$2 AND e.resource_id=$3 AND e.event_type=$4 ORDER BY e.occurred_at,e.id`,
      [tenant, entry.type, entry.type === "pe_deal" ? entry.dealId : entry.resourceId, entry.event])).rows;
      timelines.push({ ...entry, native, sourceEvents, nativeEvents, scheduledAdmissionAt: time(entry.admission), scheduledDeadlineAt: time(entry.deadline),
        scheduledSourceAt: entry.source === null ? null : time(entry.source), scheduledClearanceAt: entry.clearance === null ? null : time(entry.clearance),
        facts: facts.rows[0] ?? null, readStatus: signedWork.status, signedState: signedWork.body.objective?.state ?? null, independentlySatisfied: truth });
    }
    await writeFile(join(directory, "week.json"), JSON.stringify({
      freezeSha256: createHash("sha256").update(freezeText).digest("hex"), baseline, revision, epoch, stopAt, probe,
      node: process.version, sqlIdentity, pgSettings, checkerDigest: checker.checkerDigest, timelines, businessSourceWrites,
      dbWork, providerCalls: proposals, retries, outages: outage, employeeReads, faults,
    }) + "\n");
    expect(faults).toEqual([]);
    expect(timelines.every(entry => entry.readStatus === 200 && entry.facts)).toBe(true);
    expect(timelines.every(entry => entry.independentlySatisfied === (entry.clearance !== null))).toBe(true);
    if (process.env.FINNOR_OUTCOME_WEEK_GATE === "1") {
      expect(timelines.filter(entry => entry.facts?.pack_status === "completed").map(entry => entry.workId)).toEqual(
        entries.filter(entry => entry.expected).map(entry => entry.workId),
      );
      expect(timelines.every(entry => !entry.expected || new Date(entry.facts.completed_at).getTime() <= entry.scheduledDeadlineAt)).toBe(true);
    }
  } finally {
    workerStop.abort();
    await worker?.catch(() => {});
    uninstrument?.();
    await http?.close();
    await checker?.close();
    await closePool();
    if (initialDatabaseUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = initialDatabaseUrl;
    await admin.end();
  }
}, 600_000);
