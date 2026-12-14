/** Disposable local identities, signed HTTP and canonical PostgreSQL owners.
 * Never reads a pre-existing database or sends a provider effect. */
import assert from 'node:assert/strict';
import {checkCompletions} from './completions.mjs';
import {execFileSync} from 'node:child_process';
import {randomUUID, createHash} from 'node:crypto';
import {channel} from 'node:diagnostics_channel';
import {resolve} from 'node:path';
import {seed} from '../../../packages/db/seed';
import {browserHttpFixture} from '../../v2/browser-http-fixture.mts';
import {createNativeOwnerDatabase} from '../../s7/native-owner-database.mjs';
import {stageCanvasCut} from '../../../../src/components/centropy/canvas/canvas-read-cut';
import {ingestArtifact, createBlankArtifactBytes} from '@finnor/artifacts';
import {attachCanonicalDocument} from '@finnor/private-equity';
import {OfficePackage,writeZip} from '@finnor/ooxml';

const os = resolve(import.meta.dirname, '../../..');
const cluster = await createNativeOwnerDatabase();
let http: Awaited<ReturnType<typeof browserHttpFixture>> | undefined;
const trace: unknown[]=[];
channel('centropy.canvas.cut').subscribe(v=>trace.push(v));
try {
  const admin = `postgres://finnor:finnor@127.0.0.1:${cluster.port}/finnor`;
  await seed(admin);
  const lines = execFileSync(process.execPath,['--import','tsx','scripts/seed-phase9-e2e.ts'],{
    cwd:os,env:{...process.env,DATABASE_URL:admin,TEST_OWNER_EMAIL:'canvas-owner@fixture.invalid',PHASE9_IC_VOTING_FIXTURE:'1'},encoding:'utf8',
  }).trim().split('\n');
  const fixture = JSON.parse(lines.find(l=>l.startsWith('{')&&l.includes('"status":"seeded"'))!);
  const other = (await cluster.admin.query('SELECT DISTINCT employee_id FROM finnor_os.pe_ic_committee_membership_versions WHERE tenant_id=$1 AND employee_id<>$2 LIMIT 1',[fixture.tenantId,fixture.ownerId])).rows[0]!.employee_id;
  http = await browserHttpFixture(cluster.admin,fixture.tenantId,fixture.ownerId,other);
  const root={entityType:'pe_deal' as const,entityId:fixture.dealId};
  const select={root,workId:fixture.workId,icCaseId:fixture.icCaseId};
  const icPath='private-equity/ic/cases/'+fixture.icCaseId;
  assert.equal((await http.call('canvas-cut',select,'anonymous')).status,401);
  async function read(selection: typeof select & {icAsOf?:string|false}=select) {
    const reply=await http!.call('canvas-cut',selection);
    assert.equal(reply.status,200,JSON.stringify(reply.body));
    const frame=await stageCanvasCut(reply.body,selection);
    assert(frame.work && frame.projection && frame.underwriting && frame.ic,JSON.stringify([frame.manifest.unavailable,trace.slice(-5)]));
    return {frame,raw:reply.body};
  }
  const first=await read();
  assert.equal(first.frame.ic!.controls.recordVote,true);
  const direct=(await http.read(icPath)).body;
  assert.equal(first.frame.manifest.versions.ic!.packetRevisionId,direct.packetRevision.id);
  const scope = {auth:{tenantId:fixture.tenantId,userId:fixture.ownerId,employeeId:fixture.ownerId,role:'owner' as const}};
  function workbook(amount:number) {
    const archive = new OfficePackage(createBlankArtifactBytes('xlsx'));
    const parts=new Map([...archive.parts].map(([name,entry])=>[name,entry.bytes]));
    const name='xl/worksheets/sheet1.xml';
    parts.set(name,Buffer.from(archive.text(name).replace('<c r="A1" t="inlineStr"><is><t></t></is></c>',`<c r="A1"><v>${amount}</v></c>`)));
    return writeZip(parts);
  }
  const bytes1=workbook(100),bytes2=workbook(120);
  assert.notDeepEqual(bytes1,bytes2);
  const artifact=await ingestArtifact(scope.auth,{title:'Supplier terms.xlsx',bytes:bytes1,origin:'manual_upload'});
  await attachCanonicalDocument(scope,{dealId:fixture.dealId,entity:{entityType:'pe_investment_case',entityId:fixture.investmentCaseId},documentId:artifact.documentId,linkRole:'source'});
  const n=(await cluster.admin.query("SELECT node->>'id' id,node->>'hash' hash FROM finnor_os.artifact_ir_snapshots s CROSS JOIN LATERAL jsonb_array_elements(s.ir->'nodes') node WHERE s.version_id=$1 AND node->>'hash' ~ '^[a-f0-9]{64}$' ORDER BY node->>'id' LIMIT 1",[artifact.version.id])).rows[0]!;
  const recommendation=await http.request(icPath+'/recommendations',{expectedCaseVersion:direct.case.version,
    outcome:'INVEST_WITH_CONDITIONS',rationale:'Review the current supplier terms against the model.',memoId:direct.case.currentMemoId,underwritingRunId:fixture.underwritingRunId,
    sources:[{source:{kind:'ARTIFACT_ANCHOR',documentId:artifact.documentId,documentVersionId:artifact.version.id,anchorId:n.id,anchorHash:n.hash},relationship:'SUPPORTS',idempotencyKey:randomUUID()}],idempotencyKey:randomUUID()});
  assert.equal(recommendation.status,201,JSON.stringify(recommendation.body));
  const amended=(await http.read(icPath)).body;
  const ready=await http.request(icPath+'/ready-for-vote',{expectedVersion:amended.case.version,expectedPacketRevision:amended.packetRevision.id});
  assert.equal(ready.status,200,JSON.stringify(ready.body));
  const awaiting=(await http.read(icPath)).body;
  const pinned={recommendationId:awaiting.case.currentRecommendationId,memoId:awaiting.case.currentMemoId,underwritingRunId:fixture.underwritingRunId};
  const opened=await http.request(icPath+'/voting/open',{...pinned,expectedCaseVersion:awaiting.case.version,expectedPacketRevision:awaiting.packetRevision.id,idempotencyKey:randomUUID()});
  assert.equal(opened.status,200,JSON.stringify(opened.body));
  const reviewed=await read();
  assert.equal(reviewed.frame.ic!.controls.recordVote,true);
  const pinOf=(result:typeof reviewed)=>result.frame.manifest.versions.ic!.evidence!.documents.find(d=>d.documentId===artifact.documentId)!;
  assert.equal(pinOf(reviewed).pinnedVersionId,artifact.version.id);
  assert.equal(pinOf(reviewed).currentVersionId,artifact.version.id);
  const replacement=await ingestArtifact(scope.auth,{title:'Supplier terms.xlsx',bytes:bytes2,origin:'manual_upload',documentId:artifact.documentId,parentVersionId:artifact.version.id,expectedHead:artifact.version.id});
  const changed=await read();
  const evidence=pinOf(changed);
  assert.equal(evidence.pinnedVersionId,artifact.version.id);assert.equal(evidence.currentVersionId,replacement.version.id);
  assert.equal(evidence.pinnedContentHash,createHash('sha256').update(bytes1).digest('hex'));
  assert.equal(evidence.currentContentHash,createHash('sha256').update(bytes2).digest('hex'));
  assert(changed.frame.ic!.canvasEvidence!.historical);assert.notEqual(changed.frame.ic!.packetRevision!.id,reviewed.frame.ic!.packetRevision!.id);
  assert.equal(changed.frame.ic!.controls.recordVote,false);
  // Replay a previously admissible action against the same exact memo, recommendation and run.
  const denied=await http.request(icPath+'/votes',{...pinned,expectedVotingBasisVersion:reviewed.frame.ic!.case.votingBasisVersion,
    expectedPacketRevision:reviewed.frame.ic!.packetRevision!.id,choice:'APPROVE',rationale:'Reviewed before replacement',idempotencyKey:randomUUID()});
  assert.equal(denied.status,409,JSON.stringify(denied.body));
  const votes=await cluster.admin.query('SELECT count(*)::int n FROM finnor_os.pe_ic_votes WHERE tenant_id=$1 AND ic_case_id=$2 AND recommendation_id=$3',[fixture.tenantId,fixture.icCaseId,pinned.recommendationId]);
  assert.equal(votes.rows[0].n,0);
  const mixed={...changed.raw,sources:{...changed.raw.sources,ic:reviewed.raw.sources.ic}};
  await assert.rejects(stageCanvasCut(mixed,select));
  const orders = {
    current: await checkCompletions(changed.raw.sources,()=>stageCanvasCut(changed.raw,select),changed.frame),
    mixedRejected: await checkCompletions(mixed.sources,()=>stageCanvasCut(mixed,select),null),
  };
  const historical=await read({...select,icAsOf:reviewed.frame.ic!.asOf});
  assert.equal(historical.frame.ic!.packetRevision,null);
  assert(!Object.values(historical.frame.ic!.controls).some(Boolean));
  const partial=await http.call('canvas-cut',{...select,icCaseId:randomUUID()});
  assert.equal(partial.status,200);assert(partial.body.sources.work && partial.body.sources.projection && partial.body.sources.underwriting && !partial.body.sources.ic);
  assert(partial.body.manifest.unavailable.includes('ic'));
  // Cardinality fixture only, not a throughput measurement. Use exact valid owner payloads
  // with distinct fixture identities to roll the primary run out of the 200-item list.
  await cluster.admin.query(`INSERT INTO finnor_os.underwriting_runs
    (id,tenant_id,investment_case_id,model_version_id,scenario_id,work_id,world_at,computed_at,engine_version,
     model_semantic_hash,input_hash,input_snapshot,result_hash,result,status,validity,failure_code,idempotency_key,created_by)
    SELECT gen_random_uuid(),r.tenant_id,r.investment_case_id,r.model_version_id,r.scenario_id,NULL,r.world_at,
           clock_timestamp(),r.engine_version,r.model_semantic_hash,r.input_hash,r.input_snapshot,
           r.result_hash,r.result,r.status,r.validity,r.failure_code,concat('canvas-bounded-fixture-',seq),r.created_by
      FROM finnor_os.underwriting_runs r CROSS JOIN generate_series(1,200) seq WHERE r.tenant_id=$1 AND r.id=$2`,
    [fixture.tenantId,fixture.underwritingRunId]);
  const rolled=(await read()).frame;
  assert.equal(rolled.underwriting!.runs.length,200);
  assert(!rolled.underwriting!.runs.some(r=>r.id===fixture.underwritingRunId));
  assert.equal(rolled.underwriting!.exactPin?.id,fixture.underwritingRunId);
  assert.equal(rolled.underwriting!.exactPin?.resultHash,rolled.manifest.versions.ic!.pinnedRun?.resultHash);
  console.log(JSON.stringify({revision:execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim(),status:'PASS',orders,boundedRead:{visibleRuns:rolled.underwriting!.runs.length,exactPin:rolled.underwriting!.exactPin?.id},profile:'signed fixture HTTP; disposable PostgreSQL; independent artifact byte digests',selection:select,original:reviewed.frame.signature,replacement:changed.frame.signature,historical:historical.frame.signature,pin:evidence,staleVoteStatus:denied.status,durableVotes:votes.rows[0].n,packetBefore:reviewed.frame.ic!.packetRevision!.id,packetAfter:changed.frame.ic!.packetRevision!.id,partial:partial.body.manifest.unavailable},null,2));
} finally {
  await http?.close();
  await cluster.stop();
}
