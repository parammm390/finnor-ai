import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import {
  acquireComputeResourceLeases, ComputeCapacityUnavailableError, DatabaseExecutionDeadlineError, releaseComputeResourceLeases,
  renewComputeResourceLeases, withDatabaseExecutionDeadline, withTenantTransaction,
} from "@finnor/db";
import { appendEvidenceVersion, createEvidenceSource } from "@finnor/memory";
import { persistProviderObservationTx } from "../../../packages/data-platform/src/provider-observations";
import { sourceTruthHash } from "../../../packages/data-platform/src/source-truth";
import { quantity } from "../../x3/business-fixtures.mts";
import { artifact } from "../../x3/environment.mts";
import { accept, type Fixture } from "./fixture.mts";

async function waitFor<T>(step: () => Promise<T | null>, ms = 4000): Promise<T> {
  const until = performance.now() + ms;
  do {
    const value = await step();
    if (value !== null) return value;
    await delay(10);
  } while (performance.now() < until);
  throw Error("Expected material lock edge was not observed");
}

async function client(f: Fixture, application_name: string) {
  const db = new pg.Client({ connectionString: f.adminUrl, application_name });
  await db.connect();
  const pid = (await db.query("SELECT pg_backend_pid() pid")).rows[0].pid as number;
  return { db, pid };
}

async function waiters(f: Fixture, blocker: number, name = "finnor_app") {
  return waitFor(async () => {
    const rows = (await f.admin.query(`SELECT pid,wait_event,pg_blocking_pids(pid) blockers,query
      FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))
        AND (usename=$2 OR application_name=$2) ORDER BY pid`, [blocker, name])).rows;
    return rows.length ? rows : null;
  });
}

async function snapshotLocks(f: Fixture) {
  return (await f.admin.query(`SELECT a.pid,a.usename,a.application_name,a.wait_event,pg_blocking_pids(a.pid) blockers,
    l.classid::text,l.objid::text,l.objsubid,l.mode,l.granted
    FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid
    WHERE a.datname=current_database() AND l.locktype='advisory' ORDER BY a.pid,l.objsubid,l.classid,l.objid,l.mode`)).rows;
}

function revokeBody(consentId: string, reason: string) { return { consentId, reason, idempotencyKey: randomUUID() }; }

async function scopedOverlap(f: Fixture, legacy: boolean) {
  const held = await client(f, "qualification-application-row");
  const broad = await client(f, "qualification-legacy-policy");
  try {
    await held.db.query("BEGIN");
    await held.db.query("SELECT id FROM finnor_os.x3_applications WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [f.tenant, f.scopes[0]!.applicationId]);
    const blocked = f.api(0, "learning-consent", f.consent("learning", 0, "proof-first-blocked"));
    const [owner] = await waiters(f, held.pid);
    const other = f.api(1, "learning-consent", f.consent("learning", 1, "proof-second-disjoint"));
    const disjoint = legacy ? await waiters(f, owner.pid) : accept(await other);
    await broad.db.query("BEGIN");
    await broad.db.query("SELECT set_config('app.tenant_id',$1,true)", [f.tenant]);
    const change = broad.db.query("UPDATE finnor_os.employee_role_assignments SET active=true WHERE tenant_id=$1 AND id=$2", [f.tenant, f.permissionIds[3]]);
    await waiters(f, owner.pid, "qualification-legacy-policy");
    const graph = await snapshotLocks(f);
    await held.db.query("COMMIT");
    const first = accept(await blocked), second = accept(await other);
    assert.notEqual(first.consentId, second.consentId);
    await change;
    await broad.db.query("COMMIT");
    const suspended = await f.api(3, "learning-consent", f.consent("learning", 3, "proof-suspended-owner"));
    assert.equal(suspended.status,404,JSON.stringify(suspended));
    assert.equal(suspended.body.code,"PE_ENTITY_NOT_FOUND");
    await f.admin.query("UPDATE finnor_os.employee_role_assignments SET active=false WHERE tenant_id=$1 AND id=$2", [f.tenant, f.permissionIds[3]]);
    return { disjointCompletedWhileFirstBlocked: !legacy, disjoint, graph, first, second, suspended };
  } finally {
    for (const db of [held.db,broad.db]) { await db.query("ROLLBACK").catch(() => undefined); await db.end(); }
  }
}

async function sharedEvidence(f: Fixture, legacy: boolean) {
  // These releases are installed by the ordinary X3 worker and stock signed
  // submit routes. There are no invented completed application or learning rows.
  await f.installApplications();
  const firstApp = f.scopes[0]!;
  for (const [lane, key] of [[0,"x3_analyst"],[1,"x3_partner"]] as const) {
    const role=(await f.admin.query(`INSERT INTO finnor_os.employee_roles(tenant_id,key,name) VALUES($1,$2,$2)
      ON CONFLICT(tenant_id,key) DO UPDATE SET name=EXCLUDED.name RETURNING id`,[f.tenant,key])).rows[0];
    await f.admin.query(`INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope)
      VALUES($1,$2,$3,$4::jsonb)`,[f.tenant,f.employees[lane]!.id,role.id,
       JSON.stringify({kind:"resources",resourceType:firstApp.org.entityType,resourceIds:[firstApp.org.entityId]})]);
  }
  const source = async (title:string) => {
    const root = await createEvidenceSource(f.tenant,{sourceKey:"material:"+randomUUID(),sourceType:"manual",title});
    const version = await appendEvidenceVersion(f.tenant,root.id,{content:title,snapshot:{fixture:true},asOf:new Date("2026-03-07T00:00:00Z")});
    const fixed=(await f.admin.query("SELECT content_hash FROM finnor_os.evidence_source_versions WHERE tenant_id=$1 AND id=$2",[f.tenant,version.versionId])).rows[0];
    return {kind:"EVIDENCE",sourceId:root.id,versionId:version.versionId,contentDigest:fixed.content_hash};
  };
  const bookEvidence=await source("Development book"),bankEvidence=await source("Development export");
  const amount=(value:string)=>({...quantity(value,"USD",firstApp.org.entityId),time:{kind:"AS_OF",asOf:"2026-03-07T00:00:00Z"}});
  const command=async(lane:number,actionId:string,input:unknown,record?:Record<string,any>)=>{
    const result=accept(await f.api(lane,"application-command",{applicationId:firstApp.applicationId,entityId:"reconciliation",actionId,input,
      idempotencyKey:randomUUID(),...(record?{recordId:record.id,expectedRevision:record.revision,expectedReference:record.reference}:{})}));
    assert(result.decision.allowed,JSON.stringify(result));
    return result.record as Record<string,any>;
  };
  const drafted=await command(0,"create",{memo:"Disposable accepted experience",book:{kind:"QUANTITY_LIST",entries:[amount("1200"),amount("2300")]},
    bank:{kind:"QUANTITY_LIST",entries:[amount("3500")]},bookStatus:"KNOWN",bankStatus:"KNOWN",bookEvidence,bankEvidence,
    operation:"LOCAL_PREPARE",channel:"LOCAL"});
  const reconciled=await command(0,"reconcile",{},drafted);
  const approved=await command(1,"approve",{},reconciled);
  assert.equal(approved.state,"APPROVED");
  const knowledgeCut=new Date().toISOString();
  const firstRight=String(accept(await f.api(0,"learning-consent",{...f.consent("learning",0,"evidence-first"),knowledgeCut})).consentId);
  const secondRight=String(accept(await f.api(1,"learning-consent",{...f.consent("learning",1,"evidence-second"),knowledgeCut})).consentId);
  const selections = [firstRight, secondRight].map((consentId, lane) => ({
    applicationId: f.scopes[lane]!.applicationId, recordIds: [lane?randomUUID():approved.id], consentId,
  }));
  const input = { experience: selections, knowledgeCut };
  const blocked = await client(f, "qualification-second-evidence-application");
  try {
    await blocked.db.query("BEGIN");
    await blocked.db.query("SELECT id FROM finnor_os.x3_applications WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [f.tenant, f.scopes[1]!.applicationId]);
    const read = f.api(0, "learning-experience", input);
    const [owner] = await waiters(f, blocked.pid);
    const disjoint = legacy ? null : accept(await f.api(2, "learning-consent", f.consent("learning", 2, "disjoint-from-evidence")));
    if (disjoint) assert.equal((await f.admin.query("SELECT 1 FROM finnor_os.x5_training_rights WHERE tenant_id=$1 AND id=$2",
      [f.tenant, disjoint.consentId])).rowCount, 1);
    const revocation = f.api(0, "learning-revoke-consent", revokeBody(firstRight, "Withdraw training authority"));
    const [revoker] = await waiters(f, owner.pid);
    const correction = appendEvidenceVersion(f.tenant, bookEvidence.sourceId, {
      content: "Corrected development book", snapshot: { fixture: true }, asOf: new Date("2026-03-07T00:00:00Z"),
    });
    const corrector = await waitFor(async () => (await f.admin.query(`SELECT pid,wait_event,pg_blocking_pids(pid) blockers
      FROM pg_stat_activity WHERE datname=current_database() AND pid<>$2 AND $1=ANY(pg_blocking_pids(pid))
        AND query ~ 'insert into "finnor_os"\\."evidence_source_versions"'`, [owner.pid, revoker.pid])).rows[0] ?? null);
    const graph = await snapshotLocks(f);
    const readerLocks = graph.filter(lock => lock.pid === owner.pid && lock.granted);
    const revokeWait = graph.find(lock => lock.pid === revoker.pid && !lock.granted);
    const correctionWait = graph.find(lock => lock.pid === corrector.pid && !lock.granted);
    const matchesReader = (wait: typeof revokeWait, mode: string) => readerLocks.some(lock =>
      lock.objsubid === wait?.objsubid && lock.classid === wait.classid && lock.objid === wait.objid && lock.mode === mode);
    assert.equal(revokeWait?.objsubid, legacy ? 1 : 2);
    assert.equal(revokeWait?.mode, "ExclusiveLock");
    assert(matchesReader(revokeWait, legacy ? "ExclusiveLock" : "ShareLock"), JSON.stringify(graph));
    assert.equal(correctionWait?.objsubid, 1);
    assert.equal(correctionWait?.mode, "ExclusiveLock");
    assert(matchesReader(correctionWait, legacy ? "ExclusiveLock" : "ShareLock"), JSON.stringify(graph));
    assert.equal(readerLocks.some(lock => lock.objsubid === 1 && lock.mode === "ExclusiveLock"), legacy, JSON.stringify(graph));
    const before = (await f.admin.query("SELECT 1 FROM finnor_os.x5_rights_revocations WHERE tenant_id=$1 AND consent_id=$2", [f.tenant, firstRight])).rowCount;
    assert.equal(before, 0);
    await blocked.db.query("COMMIT");
    const view = accept(await read);
    const revoke = accept(await revocation);
    const updatedSource = await correction;
    assert.equal(view.acceptedCount, 1, JSON.stringify(view.records));
    assert.deepEqual(view.records.map((record: {recordId:string; reason:string; consentRef:{id:string}}) =>
      [record.recordId, record.reason, record.consentRef.id]), selections.map((selection,index) => [selection.recordIds[0],
        index?"MISSING_CANONICAL_RECORD":"CURRENT_NATIVE_INDEPENDENT_APPROVAL_AFTER_MANDATORY_RECONCILIATION", selection.consentId]));
    const nativeHistory=(await f.admin.query(`SELECT id::text,actor_id,record_id,kind,request_digest,body
      FROM finnor_os.x3_events WHERE tenant_id=$1 AND application_id=$2 AND record_id=$3 ORDER BY id`,
     [f.tenant,firstApp.applicationId,approved.id])).rows;
    assert.deepEqual(nativeHistory.map(row=>row.body.input.actionId),["create","reconcile","approve"]);
    assert.equal(nativeHistory.at(-1)?.id,view.records[0].acceptanceRef.id);
    assert.equal(nativeHistory.at(-1)?.actor_id,f.employees[1]!.id);
    for(const source of [bookEvidence,bankEvidence])assert(view.records[0].sourceRefs.some((row: {id:string;revision:string;contentDigest:string}) =>
      row.id===source.sourceId&&row.revision===source.versionId&&row.contentDigest===source.contentDigest));
    const independent = (await f.admin.query(`SELECT r.id,r.body_digest,v.reason,v.xmin::text txid
      FROM finnor_os.x5_training_rights r LEFT JOIN finnor_os.x5_rights_revocations v ON (v.tenant_id,v.consent_id)=(r.tenant_id,r.id)
      WHERE r.tenant_id=$1 AND r.id=ANY($2::uuid[]) ORDER BY r.id`, [f.tenant, [firstRight, secondRight]])).rows;
    for (const record of view.records) {
      const stored = independent.find(r => r.id === record.consentRef.id);
      assert.equal(stored?.body_digest, record.consentRef.contentDigest);
      assert.equal(Boolean(stored?.txid), stored?.id === firstRight);
    }
    const after = await f.api(0, "learning-experience", input);
    assert.equal(after.status, 403);
    assert.equal(after.body.code, "X5_TRAINING_OR_REUSE_RIGHTS_REVOKED");
    const restored = accept(await f.api(0, "learning-consent", {...f.consent("learning",0,"evidence-regranted"),knowledgeCut}));
    const restoredInput = {
      ...input, experience: [{...selections[0],consentId:restored.consentId},selections[1]],
    };
    const readAfterCorrection = accept(await f.api(0, "learning-experience", restoredInput));
    assert.equal(readAfterCorrection.acceptedCount, 0);
    assert.equal(readAfterCorrection.records[0].reason,"X5_ACCEPTED_SOURCE_CORRECTED_OR_STALE");
    const sourceHeads = (await f.admin.query(`SELECT id,content_hash,version_number,pg_xact_commit_timestamp(xmin) committed_at
      FROM finnor_os.evidence_source_versions WHERE tenant_id=$1 AND source_id=$2 ORDER BY version_number`,
      [f.tenant,bookEvidence.sourceId])).rows;
    assert.deepEqual(sourceHeads.map(row=>[row.id,row.content_hash]),[
      [bookEvidence.versionId,bookEvidence.contentDigest],[updatedSource.versionId,updatedSource.contentHash],
    ]);
    const integration = randomUUID(), scope = randomUUID();
    await f.admin.query(`INSERT INTO finnor_os.tenant_integrations(id,tenant_id,capability,binding,mode)
      VALUES($1,$2,'private_equity_source','microsoft_graph','emulator')`, [integration,f.tenant]);
    await f.admin.query(`INSERT INTO finnor_os.integration_source_scopes(id,tenant_id,integration_id,provider,
      source_kind,provider_scope_type,provider_resource_id,scope_key,sync_strategy,recovery_strategy,
      required_permissions,effective_permissions,configured_by)
      VALUES($1,$2,$3,'microsoft_graph','sharepoint_drive','drive','material-drive','material-evidence',
      'delta','EXACT_DELTA',ARRAY['Files.Read.All'],'{}',$4)`, [scope,f.tenant,integration,f.employees[0]!.id]);
    await blocked.db.query("BEGIN");
    await blocked.db.query("SELECT id FROM finnor_os.x3_applications WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [f.tenant,f.scopes[1]!.applicationId]);
    const readBeforeLink = f.api(0, "learning-experience", restoredInput);
    const [linkReader] = await waiters(f,blocked.pid);
    const retrievedAt = new Date().toISOString(), payload = {fixture: true};
    const pendingLink = withTenantTransaction(f.tenant,{userId:f.employees[0]!.id},db=>persistProviderObservationTx(db,{
      observation: {tenantId:f.tenant,integrationId:integration,sourceScopeId:scope,provider:"microsoft_graph",resourceKind:"sharepoint_drive",
        externalObjectType:"drive_item",externalObjectId:"material-disposable-export",observedAt:retrievedAt,retrievedAt,
        deleted:false,payload,payloadHash:sourceTruthHash(payload),providerParentRefs:[],providerMetadata:{},ingestionMode:"exact_read",traceId:randomUUID()},
      evidenceSourceId:bankEvidence.sourceId,evidenceVersionId:bankEvidence.versionId,rootMappingStatus:"unresolved",
    }));
    let linkGraph: Awaited<ReturnType<typeof snapshotLocks>> = [];
    if (legacy) {
      // The old V3 fence has no edge to the provider observation owner.
      await pendingLink;
    } else {
      const [linkWriter] = await waiters(f,linkReader.pid);
      linkGraph = await snapshotLocks(f);
      const linkWait = linkGraph.find(lock=>lock.pid===linkWriter.pid&&!lock.granted);
      assert.equal(linkWait?.objsubid,1);
      assert.equal(linkWait?.mode,"ExclusiveLock");
      assert(linkGraph.some(lock=>lock.pid===linkReader.pid&&lock.granted&&lock.mode==="ShareLock"&&
        lock.classid===linkWait.classid&&lock.objid===linkWait.objid&&lock.objsubid===1));
    }
    const visibleDuringCut = (await f.admin.query(`SELECT id FROM finnor_os.external_ref_observations
      WHERE tenant_id=$1 AND source_scope_id=$2`, [f.tenant,scope])).rows;
    assert.equal(visibleDuringCut.length,legacy?1:0);
    await blocked.db.query("COMMIT");
    const previousAccess = accept(await readBeforeLink);
    assert.equal(previousAccess.records[0].reason,"X5_ACCEPTED_SOURCE_CORRECTED_OR_STALE");
    const link = await pendingLink;
    const afterLink = accept(await f.api(0,"learning-experience",restoredInput));
    assert.equal(afterLink.records[0].reason,"Evidence resource is unavailable in the authenticated scope");
    const linked = (await f.admin.query(`SELECT o.id,o.evidence_source_id,o.evidence_version_id,s.required_permissions,s.effective_permissions
      FROM finnor_os.external_ref_observations o JOIN finnor_os.integration_source_scopes s ON (s.tenant_id,s.id)=(o.tenant_id,o.source_scope_id)
      WHERE o.tenant_id=$1 AND o.id=$2`,[f.tenant,link.observationId])).rows;
    assert.deepEqual(linked,[{id:link.observationId,evidence_source_id:bankEvidence.sourceId,evidence_version_id:bankEvidence.versionId,
      required_permissions:["Files.Read.All"],effective_permissions:[]}]);
    return { input, view, revoke, graph, disjoint, revokeWait, correctionWait, independent, nativeHistory,
      after, sourceHeads, updatedSource, readAfterCorrection, providerScope: {linkGraph, visibleDuringCut, previousAccess, link, afterLink, linked} };
  } finally { await blocked.db.query("ROLLBACK").catch(() => undefined); await blocked.db.end(); }
}

async function identificationCohort(f: Fixture) {
  const lane = 0;
  const consentId = await f.originalConsent("identification", lane, "cohort-permission");
  const first = await f.prepareIdentification(lane, "cohort-first", consentId);
  const second = await f.prepareIdentification(lane, "cohort-second", consentId);
  const [cancel, revoke] = await Promise.all([
    f.api(lane, "identification-cancel", { identificationId: first.identificationId, reason: "Close the current attempt", idempotencyKey: "cohort-cancel" }),
    f.api(lane, "identification-revoke-consent", revokeBody(consentId, "Withdraw cohort permission")),
  ]);
  accept(cancel); accept(revoke);
  const rows = (await f.admin.query(`SELECT id,status,generation,deadline_at,request_digest,dependencies FROM finnor_os.x4_identifications
    WHERE tenant_id=$1 AND consent_id=$2 ORDER BY id`, [f.tenant, consentId])).rows;
  const events = (await f.admin.query(`SELECT id::text,identification_id,kind,body FROM finnor_os.x4_events WHERE tenant_id=$1
    AND identification_id=ANY($2::uuid[]) ORDER BY id ASC`, [f.tenant, [first.identificationId, second.identificationId]])).rows;
  const controlled = events.filter(event => event.identification_id === first.identificationId && event.kind !== "SUBMITTED");
  assert.equal(controlled.length, 2);
  const left = rows.find(row => row.id === first.identificationId), right = rows.find(row => row.id === second.identificationId);
  assert.equal(left.generation, 3);
  assert.equal(left.status, controlled[0].kind === "CANCELLED" ? "CANCELLED" : "INVALIDATED");
  assert.equal(right.generation, 2);
  assert.equal(right.status, "INVALIDATED");
  assert.deepEqual(controlled.find(event => event.kind === "CANCELLED").body, cancel.body);
  for (const row of rows) assert.equal(row.deadline_at.toISOString(), events.find(event => event.identification_id === row.id && event.kind === "SUBMITTED").body.originalDeadlineAt);

  // Exercise a revoke whose cohort was absent when the competing submit began.
  const gap = await f.originalConsent("identification", lane, "empty-cohort-permission");
  const before = await f.admin.query("SELECT id FROM finnor_os.x4_identifications WHERE tenant_id=$1 AND consent_id=$2", [f.tenant, gap]);
  assert.equal(before.rowCount, 0);
  const pending = f.identificationInput(lane, "empty-cohort-insertion", gap);
  const [created, removed] = await Promise.all([
    f.api(lane, "identification-submit", pending), f.api(lane, "identification-revoke-consent", revokeBody(gap, "Withdraw permission before new use")),
  ]);
  accept(removed);
  const end = (await f.admin.query("SELECT id,status,generation FROM finnor_os.x4_identifications WHERE tenant_id=$1 AND consent_id=$2", [f.tenant, gap])).rows;
  if (created.status === 202) {
    assert.deepEqual(end, [{ id: created.body.identificationId, status: "INVALIDATED", generation: 2 }]);
  } else {
    assert.equal(created.status, 403, JSON.stringify(created));
    assert.equal(created.body.code, "X4_EXPERIMENT_RIGHTS_REVOKED_OR_EXPIRED");
    assert.deepEqual(end, []);
  }
  return { rows, events, cancel, revoke, emptyCohort: { before: before.rows, created, removed, final: end } };
}

async function forbiddenUpgrade(f: Fixture) {
  const left = await client(f, "qualification-unsafe-upgrade-left"), right = await client(f, "qualification-unsafe-upgrade-right");
  try {
    for (const { db } of [left, right]) {
      await db.query("BEGIN");
      await db.query("SET LOCAL deadlock_timeout='250ms'");
      await db.query("SELECT set_config('app.tenant_id',$1,true)", [f.tenant]);
      await db.query("SELECT pg_advisory_xact_lock_shared(hashtextextended('v3-material-cut:'||$1::uuid::text,0))", [f.tenant]);
    }
    const edit = async (db: pg.Client, employee: string) => {
      try {
        await db.query("UPDATE finnor_os.users SET status=status WHERE tenant_id=$1 AND id=$2", [f.tenant, employee]);
        return { sqlstate: null };
      } catch (error) { return { sqlstate: (error as {code?: string}).code }; }
      finally { await db.query("ROLLBACK"); }
    };
    const one = edit(left.db, f.employees[0]!.id);
    await waiters(f, right.pid, "qualification-unsafe-upgrade-left");
    const graph = await snapshotLocks(f);
    const result = await Promise.all([one, edit(right.db, f.employees[1]!.id)]);
    assert.equal(result.filter(row => row.sqlstate === "40P01").length, 1, JSON.stringify(result));
    return { graph, result, committedWrites: 0 };
  } finally { for (const db of [left.db,right.db]) { await db.query("ROLLBACK").catch(() => undefined); await db.end(); } }
}

async function temporalAuthority(f: Fixture) {
  const lane=2,scope=f.scopes[lane]!;
  const consentId=await f.originalConsent("learning",lane,"expiry-consent");
  const work=await f.prepareWork(lane,"expiry-work");
  const held=await client(f,"qualification-authorization-expiry-work");
  try {
    await held.db.query("BEGIN");
    await held.db.query("SELECT id FROM finnor_os.works WHERE tenant_id=$1 AND id=$2 FOR UPDATE",[f.tenant,work.workId]);
    const { rows: [boundary] }=await f.admin.query(`UPDATE finnor_os.employee_role_assignments
      SET active=true,effective_from=clock_timestamp()+interval '2 seconds' WHERE tenant_id=$1 AND id=$2 RETURNING effective_from`,
     [f.tenant,f.permissionIds[lane]]);
    const key="expiry-allocation";
    const request=f.api(lane,"learning-submit",{schema:"finnor.x5.compile-request.v1",root:scope.org,...work,knowledgeCut:f.knowledgeCut,
      experience:[{applicationId:scope.applicationId,consentId,recordIds:[randomUUID()]}],idempotencyKey:key,
      limits:{deadlineMs:600000,maxAttempts:2,maxUses:8}});
    const graph=await waiters(f,held.pid);
    const beforeBoundary=(await f.admin.query("SELECT clock_timestamp()<$1::timestamptz current",[boundary.effective_from])).rows[0].current;
    assert(beforeBoundary,"Submit reached the Work predicate before the already-scheduled authority change");
    await waitFor(async()=>((await f.admin.query("SELECT clock_timestamp()>=$1::timestamptz reached",[boundary.effective_from])).rows[0].reached ? true : null));
    await held.db.query("COMMIT");
    const response=await request;
    assert.equal(response.status,409,JSON.stringify(response));
    assert.equal(response.body.code,"APPLICATION_AUTHORITY_EXPIRED");
    const final=(await f.admin.query("SELECT id FROM finnor_os.x5_compilations WHERE tenant_id=$1 AND work_id=$2",[f.tenant,work.workId])).rows;
    assert.deepEqual(final,[]);
    return { work, effectiveAt:boundary.effective_from,graph,response,final };
  } finally {
    await held.db.query("ROLLBACK").catch(()=>undefined);
    await held.db.end();
    await f.admin.query("UPDATE finnor_os.employee_role_assignments SET active=false WHERE tenant_id=$1 AND id=$2",[f.tenant,f.permissionIds[lane]]);
  }
}

async function atomicPermitSets(f: Fixture) {
  const keys = ["audit:material-a", "audit:material-b"];
  await f.admin.query(`INSERT INTO finnor_os.compute_resource_policies(resource_key,capacity,per_tenant_capacity,interactive_reserve,lease_seconds,source)
    VALUES($1,2,2,1,30,'Material replay only'),($2,1,1,0,30,'Material replay only')`, keys);
  const acquire = (resourceKeys: string[], ownerId:string, workloadClass: "BACKGROUND"|"INTERACTIVE"="INTERACTIVE") =>
    acquireComputeResourceLeases({resourceKeys,requiredResourceKeys:resourceKeys,tenantId:f.tenant,ownerId,workloadClass});
  const read = async () => (await f.admin.query(`SELECT p.resource_key,p.next_fence::text,
    count(*) FILTER (WHERE l.released_at IS NULL AND l.expires_at>clock_timestamp())::int AS active,
    count(l.id)::int AS issued
    FROM finnor_os.compute_resource_policies p LEFT JOIN finnor_os.compute_resource_leases l USING(resource_key)
    WHERE p.resource_key=ANY($1::text[]) GROUP BY p.resource_key,p.next_fence ORDER BY p.resource_key`,[keys])).rows;
  const empty = await read();
  await assert.rejects(acquire([...keys,"audit:absent-material-policy"],"missing-policy"),/Mandatory compute resource policy/);
  assert.deepEqual(await read(),empty);
  const held = await acquire([keys[1]!],"hold-second");
  const heldState = await read();
  await assert.rejects(acquire(keys,"would-be-partial"),error => error instanceof ComputeCapacityUnavailableError);
  assert.deepEqual(await read(),heldState);
  await releaseComputeResourceLeases(held,"audit_finished");
  const contenders = await Promise.allSettled([acquire(keys,"first-pair"),acquire([...keys].reverse(),"second-pair")]);
  const granted = contenders.filter(result=>result.status==="fulfilled");
  const refused = contenders.filter(result=>result.status==="rejected");
  assert.equal(granted.length,1);
  assert.equal(refused.length,1);
  assert(refused[0]?.reason instanceof ComputeCapacityUnavailableError);
  const permits = granted[0]!.value;
  assert.deepEqual(permits.map(permit=>permit.resourceKey),keys);
  const twoLive = await read();
  assert.deepEqual(twoLive.map(row=>[row.active,row.issued,row.next_fence]),[[1,1,"2"],[1,2,"3"]]);
  const stale=permits.map(permit=>({...permit,ownerId:"wrong-owner"}));
  assert.equal(await renewComputeResourceLeases(stale),false);
  await releaseComputeResourceLeases(stale,"audit_wrong_owner");
  assert.deepEqual(await read(),twoLive);
  assert.equal(await renewComputeResourceLeases(permits),true);
  await releaseComputeResourceLeases(permits,"audit_finished");
  const background=await acquire([keys[0]!],"background-first","BACKGROUND");
  await assert.rejects(acquire([keys[0]!],"background-second","BACKGROUND"),error=>error instanceof ComputeCapacityUnavailableError);
  const foreground=await acquire([keys[0]!],"interactive-reserve");
  const reserve = await read();
  assert.equal(reserve[0].active,2);
  await releaseComputeResourceLeases([...background,...foreground],"audit_finished");
  const final=await read();
  assert(final.every(row=>row.active===0));
  return {empty,heldState,twoLive,reserve,final,failedAllocationsLeftNoPartialGrants:true};
}

async function scopedQueryDeny(f: Fixture) {
  const lane=0;
  const person=f.employees[lane]!.id;
  const role=(await f.admin.query(`INSERT INTO finnor_os.employee_roles(tenant_id,key,name)
    VALUES($1,'material_cut_query_deny','Scoped query denial') RETURNING id`,[f.tenant])).rows[0];
  await f.admin.query(`INSERT INTO finnor_os.role_authority_grants(tenant_id,role_id,capability,effect,resource_type)
    VALUES($1,$2,'query:pe_world_state','deny','external_organization')`,[f.tenant,role.id]);
  const assigned=(await f.admin.query(`INSERT INTO finnor_os.employee_role_assignments(tenant_id,employee_id,role_id,resource_scope)
    VALUES($1,$2,$3,$4::jsonb) RETURNING id`,[f.tenant,person,role.id,
       JSON.stringify({kind:"resources",resourceType:"external_organization",resourceIds:[f.scopes[1]!.org.entityId]})])).rows[0];
  const input=f.consent("learning",lane,"conservative-query-scope");
  const denied=await f.api(lane,"learning-consent",input);
  assert.equal(denied.status,404);
  assert.equal(denied.body.code,"PE_ENTITY_NOT_FOUND");
  const live = async () => (await f.admin.query(`SELECT id,body_digest FROM finnor_os.x5_training_rights
    WHERE tenant_id=$1 AND owner_id=$2 AND body->>'idempotencyKey'=$3`,[f.tenant,person,input.idempotencyKey])).rows;
  assert.deepEqual(await live(),[]);
  await f.admin.query("UPDATE finnor_os.employee_role_assignments SET active=false WHERE tenant_id=$1 AND id=$2",
    [f.tenant,assigned.id]);
  const allowed=accept(await f.api(lane,"learning-consent",input));
  const exactReplay=accept(await f.api(lane,"learning-consent",input));
  assert(exactReplay.replayed);
  assert.equal(exactReplay.consentId,allowed.consentId);
  assert.deepEqual(exactReplay.ref,allowed.ref);
  const persisted=await live();
  assert.deepEqual(persisted,[{id:allowed.consentId,body_digest:allowed.ref.contentDigest}]);
  return {denied,allowed,exactReplay,persisted};
}

async function ownerExecutionDeadline(f: Fixture) {
  const key="audit-material-late-"+f.tenant;
  let backend:number|undefined;
  const begin=performance.now();
  await assert.rejects(withDatabaseExecutionDeadline(begin+200,()=>withTenantTransaction(f.tenant,{userId:f.employees[0]!.id},async (_db,c)=>{
    backend=(await c.query<{pid:number}>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
    await c.query(`INSERT INTO finnor_os.api_rate_limits(bucket_key,window_started_at,count)
      SELECT $1,clock_timestamp(),1 FROM pg_sleep(0.6)`,[key]);
  })),error=>error instanceof DatabaseExecutionDeadlineError);
  const elapsedMs=performance.now()-begin;
  assert(backend,"The probe entered the deadline-bound transaction");
  await delay(650);
  const rows=(await f.admin.query("SELECT bucket_key FROM finnor_os.api_rate_limits WHERE bucket_key=$1",[key])).rows;
  assert.deepEqual(rows,[]);
  const fresh=await withTenantTransaction(f.tenant,{userId:f.employees[0]!.id},(_db,c)=>c.query("SELECT 1 AS alive"));
  assert.deepEqual(fresh.rows,[{alive:1}]);
  return {backend,originalDeadlineMs:200,elapsedMs,durableLateWrites:rows,error:"DatabaseExecutionDeadlineError"};
}

async function signedAdmissionCounts(f: Fixture) {
  const toReset=60_000-Date.now()%60_000;
  if(toReset<2500)await delay(toReset+50);
  const windowStart=new Date(Math.floor(Date.now()/60_000)*60_000);
  const counts=async()=>{
    const rows=(await f.admin.query<{bucket_key:string;count:number}>(
     "SELECT bucket_key,count FROM finnor_os.api_rate_limits WHERE window_started_at=$1 AND bucket_key=ANY($2::text[])",
     [windowStart,["ip:unknown","tenant:"+f.tenant]])).rows;
    return {ip:rows.find(row=>row.bucket_key==="ip:unknown")?.count??0,tenant:rows.find(row=>row.bucket_key==="tenant:"+f.tenant)?.count??0};
  };
  const before=await counts(), original=process.env.RATE_LIMIT_IP_PER_MINUTE;
  process.env.RATE_LIMIT_IP_PER_MINUTE=String(before.ip+5);
  try{
    const replies=await Promise.all(Array.from({length:17},(_,index)=>
      f.api(index%4,"context",{root:null,selectedObject:null,workId:null})));
    assert.equal(replies.filter(reply=>reply.status===200).length,5);
    assert.equal(replies.filter(reply=>reply.status===429).length,12);
    const after=await counts();
    assert.deepEqual(after,{ip:before.ip+17,tenant:before.tenant+5});
    return {before,after,limit:before.ip+5,statuses:replies.map(reply=>reply.status)};
  }finally{
    if(original===undefined)delete process.env.RATE_LIMIT_IP_PER_MINUTE;
    else process.env.RATE_LIMIT_IP_PER_MINUTE=original;
  }
}

export async function verifyRaces(f: Fixture, output: string, legacy: boolean) {
  const passed:string[]=[];
  for (const [key, test] of [
    ["disjoint-and-legacy", () => scopedOverlap(f, legacy)], ["shared-evidence", () => sharedEvidence(f, legacy)],
    ["identification-cohort", () => identificationCohort(f)], ["authority-expiry", () => temporalAuthority(f)],
    ["unsafe-firm-wide-upgrade", () => forbiddenUpgrade(f)], ["atomic-permit-sets", () => atomicPermitSets(f)],
    ["conservative-query-deny", () => scopedQueryDeny(f)], ["database-execution-deadline", () => ownerExecutionDeadline(f)],
    ["signed-admission-counts", () => signedAdmissionCounts(f)],
  ] as const) {
    console.log("Material cut probe", key);
    await artifact(output, `probe-${key}.json`, await test());
    passed.push(key);
  }
  await artifact(output,"qualification.json",{passed,legacy});
}
