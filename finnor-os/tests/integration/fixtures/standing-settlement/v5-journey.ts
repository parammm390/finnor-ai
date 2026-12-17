import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type pg from "pg";
import { expect } from "vitest";
import { withTenant } from "@finnor/db";
import { createDocument, appendDocumentVersion } from "@finnor/data-platform";
import type { browserHttpFixture } from "../../../../scripts/v2/browser-http-fixture.mjs";
import type { replayStandingSettlement } from "./replay";
import type { startSupplierFinanceFixture } from "./finance";
import type { prepareReviewedRebateCapacity } from "../../../../scripts/v5/reviewed-rebate-capacity";

type Signed = Awaited<ReturnType<typeof browserHttpFixture>>;
type Prepared = Awaited<ReturnType<typeof prepareReviewedRebateCapacity>>;
type Finance = Awaited<ReturnType<typeof startSupplierFinanceFixture>>;
type Settlement = Awaited<ReturnType<typeof replayStandingSettlement>>;
type Source = { documentId: string; priorVersionId: string; versionId: string; priorBytes: Buffer; currentBytes: Buffer };
type Basis = Source & { workId: string; dealId: string; originalDeadlineAt: string; tenantId: string; actorId: string; admin: pg.Client };
export type JourneyMode = "ordinary" | "adverse" | "adverse-100" | "successor" | "successor-100";
export function journeyMode(format: string): JourneyMode | null {
  const raw = format.replace(/^rebate-v5-/, "");
  return format.startsWith("rebate-v5-") && (raw === "ordinary" || raw === "adverse" || raw === "adverse-100" || raw === "successor" || raw === "successor-100") ? raw : null;
}
const bytesHash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const instant = (time: string) => Date.parse(time);

async function cut(signed: Signed, basis: Basis, capacity: Prepared) {
  const selection = { workId: basis.workId, root: { entityType: "pe_deal", entityId: basis.dealId }, icCaseId: capacity.basis.icCaseId };
  const reply = await signed.request("company-brain/canvas-cut", selection);
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  const {manifest, sources, signature} = reply.body;
  // A digest checks binding here. It is not an independent signature.
  expect(signature).toBe(bytesHash(JSON.stringify(manifest)));
  expect(manifest.unavailable, JSON.stringify(manifest)).toEqual([]);
  expect(manifest.versions.work.id).toBe(basis.workId);
  expect(sources.work.work.id).toBe(basis.workId);
  expect(sources.ic.case.id).toBe(capacity.basis.icCaseId);
  expect(sources.ic.case.dealId).toBe(basis.dealId);
  expect(manifest.versions.ic).toMatchObject({caseId: capacity.basis.icCaseId, decisionId: capacity.basis.decisionId});
  expect(sources.ic.packetRevision.id).toBe(manifest.versions.ic.packetRevisionId);
  expect(manifest.versions.ic.evidence.documents).toContainEqual(expect.objectContaining({
    documentId: basis.documentId, pinnedVersionId: basis.versionId, currentVersionId: basis.versionId,
  }));
  expect(sources.underwriting).not.toBeNull();
  return {manifest, signature, selection};
}

async function exactDownload(signed: Signed, documentId: string, versionId: string, expected: Buffer) {
  const response = await signed.readResponse(`documents/${documentId}`, {versionId});
  expect(response.status).toBe(200);
  const bytes = Buffer.from(await response.arrayBuffer());
  expect(bytes.equals(expected), `Historical document ${documentId}/${versionId} must retain every byte`).toBe(true);
  return {documentId, versionId, rawBytes: bytes.byteLength, sha256: bytesHash(bytes)};
}

// This is an external-source fixture driver, not a manufactured completion.
// Each increment is a real independently committed source record on the same
// tenant and unrelated document, with its own immutable version.
async function unrelated(b: Basis, count: number) {
  return await (async () => {
    const {documentId} = await withTenant(b.tenantId, db => createDocument(db, {
      tenantId:b.tenantId,kind:"json",title:"Unrelated operating-counter feed",
      provenance:{sourceSystem:"fixture:v5-source",createdBy:b.actorId},
    }), b.actorId);
    expect(documentId).not.toBe(b.documentId);
    const versions:string[] = [];
    for(let n=1; n<=count; n++) {
      const previous = versions.at(-1);
      const next = await withTenant(b.tenantId, db => appendDocumentVersion(db, {
        tenantId:b.tenantId, documentId, bytes:Buffer.from(JSON.stringify({counter:n,owner:"fixture:separate-receivables"})),
        format:"unknown", mediaType:"application/json", origin:"manual_upload", actor:b.actorId,
        parentVersionId:previous,head:{kind:"current",key:"default",expectedVersionId:previous??null},
      }),b.actorId);
      versions.push(next.id);
    }
    expect(new Set(versions).size).toBe(count);
    return {documentId,versions};
  })();
}

export async function inspectReview(signed: Signed, b: Basis, p: Prepared, mode: JourneyMode, actionId: string, effectId: string, effectHash: string, amendCompetingWork?: () => Promise<void>) {
  // Independent display reads can proceed alongside each other, while the
  // material selection is pinned. None authorizes the consequential write.
  const [prior,current,history,first]=await Promise.all([
    exactDownload(signed,b.documentId,b.priorVersionId,b.priorBytes),
    exactDownload(signed,b.documentId,b.versionId,b.currentBytes),
    signed.readResponse(`documents/${b.documentId}/artifact/reviews`,{versionId:b.priorVersionId}),
    cut(signed,b,p),
  ]);
  expect(prior.sha256).not.toBe(current.sha256);
  expect(history.status).toBe(200);
  const priorReviews: unknown = await history.json();
  expect(priorReviews).toContainEqual(expect.objectContaining({version_id:b.priorVersionId,state:"approved",actor_id:b.actorId}));
  const [burst] = await Promise.all([unrelated(b, mode.endsWith("-100") ? 100 : 1), amendCompetingWork?.()]);
  const after = await cut(signed, b, p);
  expect(after.manifest.versions.ic.packetRevisionId).toBe(first.manifest.versions.ic.packetRevisionId);
  expect(after.manifest.versions.work.planRevision).toBe(first.manifest.versions.work.planRevision);
  const wrong = await signed.request(`actions/${actionId}/confirm`, {typedConfirmation:true, expectedEffectHash:"0".repeat(64)});
  expect(wrong.status, JSON.stringify(wrong.body)).toBe(409);
  expect(wrong.body.effectMismatch).toBe(true);
  const currentWork=await signed.read(`works/${b.workId}`);
  expect(currentWork.status).toBe(200);
  const prepared = currentWork.body.work.standingSettlement.find((record:{effectId:string})=>record.effectId===effectId);
  expect(prepared.preparedAction).toMatchObject({tenantId:b.tenantId,workId:b.workId,actionId,effectId,effectHash,
    sourceVersionId:b.versionId,documentId:b.documentId,sourceByteSha256:current.sha256,
    currency:"USD",grossMinor:"3200",costMinor:"1000",allocation:p.reservationRef});
  expect(instant(prepared.preparedAction.originalDeadlineAt)).toBe(instant(b.originalDeadlineAt));
  expect(prepared.verifiedReceipt).toBeNull();
  return {prior,priorReviews,current,first,after,burst,wrongHashRefusal:wrong.status,preparedAction:prepared.preparedAction};
}

export async function finishJourney(input:{
  signed: Signed; b: Basis; capacity: Prepared; finance: Finance; settlement: Settlement; financePrincipalId: string;
  afterDelivery?: (signed:Signed, matched:Awaited<ReturnType<Finance['finish']>>['projection']) => Promise<void>;
  competingWork?: {workId:string;effectId?:string;refusal?:string}; review: Awaited<ReturnType<typeof inspectReview>>; mode: JourneyMode; evidenceDirectory:string; caseId?: string;
}) {
  const {signed,b,capacity,finance,settlement,review,mode}=input;
  const {effectId,effectHash,actionId,materialEventId}=settlement;
  if(mode!=="ordinary") {
    expect(input.competingWork?.workId).not.toBe(b.workId);
    expect(input.competingWork?.refusal).toBeTruthy();
    expect(settlement.providerCalls.some(row=>row.effectId===input.competingWork?.effectId)).toBe(false);
    expect(settlement.faults.map(row=>row.fault)).toEqual(expect.arrayContaining(["queue_consumer_replaced","post_acceptance_role_assignment_withdrawn"]));
  }
  // The same final signed Work was just read in the installed recovery loop.
  // In the new succession case use that witnessed handoff receipt to START
  // posting; the employee's completed Work is still checked again after S7.
  const commitment = mode.startsWith("successor") ? settlement.signedRead.commitment : await (async()=>{
    const w=await signed.read(`works/${b.workId}`);expect(w.status).toBe(200);
    expect(w.body.work.work).toMatchObject({id:b.workId,status:"completed"});
    return w.body.work.standingSettlement.find((row:{effectId:string})=>row.effectId===effectId);
  })();
  const withdrawn = settlement.faults.find(f=>f.fault==="original_approver_demoted_after_provider_acceptance");
  const withdrawal = withdrawn?.detail as {current?:{id?:string;observed_at?:Date|string}}|undefined;
  let approverWithdrawnAt: string|undefined;
  if (mode.startsWith("successor")){
    expect(settlement.signedRead.work).toMatchObject({id:b.workId,status:"completed",currentOwnerId:input.financePrincipalId});
    expect(withdrawal?.current?.id).toBe(settlement.originalOwnerId);
    if(!withdrawal?.current?.observed_at)throw Error("Missing witnessed original-approver suspension");
    approverWithdrawnAt=new Date(withdrawal.current.observed_at).toISOString();
  }
  const receipt=commitment?.verifiedReceipt;
  expect(receipt).toMatchObject({schema:"finnor.supplier-credit-readback.v1",tenantId:b.tenantId,workId:b.workId,effectId,
    effectHash,actionId,materialEventId,sourceVersionId:b.versionId,documentId:b.documentId,
    sourceByteSha256:review.current.sha256,decisionDigest:review.preparedAction.decisionDigest,
    postedCreditMinor:"3200",currency:"USD",operatingEntityId:"portfolio-co",allocation:capacity.reservationRef});
  expect(instant(receipt.originalDeadlineAt)).toBe(instant(b.originalDeadlineAt));
  expect(instant(receipt.settledAt)).toBeLessThanOrEqual(instant(b.originalDeadlineAt));
  expect(settlement.providerCalls.filter(c=>c.method==="POST")).toHaveLength(1);
  expect(settlement.providerCalls).toContainEqual(expect.objectContaining({method:"GET",status:200,effectId,body:expect.objectContaining({
    effectId,effectHash,postedCreditMinor:"3200",status:"credit_posted"})}));
  expect(settlement.providerAttempts.every(row=>row.operation_id===receipt.operationId)).toBe(true);
  let firstFinanceObservedAt: string | undefined, finalSignedWorkAt: string | undefined;
  let finalReadbackEvidence: {workId: string; effectId: string; receiptDigest: string; rows: unknown[]} | undefined;
  const observedFinance = {...signed,request: async (path:string,body:unknown,who?:'actor'|'other')=>{
    const response=await signed.request(path,body,who);
    if(path==='economic-outcomes/read' && response.status===200 && response.body?.status==='MATCHED_GROSS_POSTING' && !firstFinanceObservedAt) {
      expect(response.body.settlementReceiptDigest).toBe(receipt.receiptDigest);
      firstFinanceObservedAt=new Date().toISOString();
      // Return the original receipt to its signed reader after both facts exist.
      const returned=await signed.read(`works/${b.workId}`);
      finalSignedWorkAt=new Date().toISOString();
      expect(returned.status).toBe(200);expect(returned.body.work.work).toMatchObject({id:b.workId,status:"completed"});
      const finalCommitment=returned.body.work.standingSettlement.find((x:{effectId:string})=>x.effectId===effectId);
      expect(finalCommitment?.verifiedReceipt).toEqual(receipt);
      type RecordedReadback={operationId:string;checkedAt:string;classification:string;evidence:unknown};
      const rows:RecordedReadback[]=finalCommitment.readbacks.filter((v:RecordedReadback)=>v.operationId===receipt.operationId);
      // The standing owner orders these rows by exact UTC microseconds. Retain
      // only the selected observation and the final head, including any ties.
      const finalHead=rows.at(-1)?.checkedAt, selected=response.body.currentDestination?.checkedAt;
      finalReadbackEvidence={workId:returned.body.work.work.id,effectId:finalCommitment.effectId,
        receiptDigest:finalCommitment.verifiedReceipt.receiptDigest,
        rows:rows.filter(v=>v.checkedAt===selected || v.checkedAt===finalHead)
          .map(({operationId,checkedAt,classification,evidence})=>({operationId,checkedAt,classification,evidence}))};

    }
    return response;
  }};
  const [proof,historical,posting] = await Promise.all([
    signed.read(`private-equity/ic/cases/${capacity.basis.icCaseId}/decision-proof`),
    exactDownload(signed,b.documentId,b.priorVersionId,b.priorBytes),
    finance.finish({signed:observedFinance,effectId,providerCalls:settlement.providerCalls,receipt,approvals:settlement.approvals,approverWithdrawnAt}),
  ]);
  expect(proof.status, JSON.stringify(proof.body)).toBe(200);
  expect(proof.body).toHaveProperty("decision");
  expect(proof.body.decision.id).toBe(capacity.basis.decisionId);
  const published=(await b.admin.query(`SELECT record_id,
    to_char(pg_xact_commit_timestamp(xmin) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS committed_at
    FROM finnor_os.s7_economic_records WHERE tenant_id=$1 AND principal_id=$2 AND record_id=$3`,
    [b.tenantId,input.financePrincipalId,posting.postingRef.id])).rows[0];
  expect(published?.record_id).toBe(posting.postingRef.id);
  const closed=await signed.request('allocations/reserve-reviewed-capacity',capacity.basis);
  expect(mode.startsWith("successor") ? [403,404,409] : [404,409]).toContain(closed.status);expect(closed.body).not.toHaveProperty('reservationRef');
  const clocks={workTransitionBeforeDelivery:settlement.ownerTrace?.completedBeforeRead??null,
    firstSignedWorkAt:settlement.signedRead.at,postingCommittedAt:published.committed_at,firstFinanceObservedAt,finalSignedWorkAt,
    cutoff:b.originalDeadlineAt,registeredScope:'28s original Work; prospective joined test also gates first paired signed delivery at the same cutoff'};

  expect(posting.projection).toMatchObject({status:"MATCHED_GROSS_POSTING",settlementReceiptDigest:receipt.receiptDigest,
    grossCreditMinor:"3200",recognizedNetProfit:null,incrementalCash:null});
  const evidence={schema:"finnor.v5.supplier-joined-case.v1",mode,...(input.caseId ? {caseId:input.caseId} : {}),sourceCut:settlement.sourceCut,
    proofEnvironment:"DISPOSABLE_SIGNED_HTTP_CANONICAL_OWNERS",workId:b.workId,tenantId:b.tenantId,dealId:b.dealId,
    clocks,finalReadbackEvidence,financePrincipalId:input.financePrincipalId,postSettlementReserveReplay:{status:closed.status,code:closed.body.code},source:review.current,prior:historical,review,competingWork:input.competingWork,capacity,settlement,proof:proof.body,receipt,posting,finishedAt:new Date().toISOString()};
  await writeFile(join(input.evidenceDirectory,`v5-${input.caseId ?? mode}.json`),JSON.stringify(evidence,null,2)+"\n");
  // Preserve raw observations even when an independent cutoff fails.
  if(!clocks.workTransitionBeforeDelivery?.committed_at || !firstFinanceObservedAt || !finalSignedWorkAt) throw Error('Missing canonical/signed delivery witness');
  for (const t of [clocks.workTransitionBeforeDelivery.committed_at,clocks.firstSignedWorkAt,published.committed_at,firstFinanceObservedAt,finalSignedWorkAt]) {
    expect(instant(t),`original delivery cutoff exceeded by ${t}`).toBeLessThanOrEqual(instant(b.originalDeadlineAt));
  }
  let verifyDispute: (() => Promise<void>) | undefined;
  if (mode === 'ordinary' && !input.caseId) {
    // Exercise the actual Stage 4 Work/S5/S6 read after measuring the original
    // gross fixture. Keep its outcome independent of gross and field income.
    const {verifyFieldOperatingWork} = await import('../../../../packages/private-equity/src/enterprise-field-programme');
    const row = {interventionId: b.workId, workId: b.workId, destinationReadbackRef: null,
      effect: {id: effectId, semanticHash: effectHash, reservationRef: capacity.reservationRef}};
    const verify = (claim: typeof row, start = settlement.enteredAt, actor = b.actorId) =>
      verifyFieldOperatingWork(b.tenantId, actor, {cases:[claim],coveredWorkIds:[claim.workId]}, start, b.originalDeadlineAt);
    const wrongHash = {...row,effect:{...row.effect,semanticHash:bytesHash(effectHash)}};
    const wrongReservation = {...row,effect:{...row.effect,reservationRef:{...row.effect.reservationRef,
      contentDigest:bytesHash(row.effect.reservationRef.contentDigest)}}};
    const foreignOwner = await b.admin.query<{id: string}>(`SELECT id FROM finnor_os.users
      WHERE tenant_id=$1 AND id<>$2 AND status='active' LIMIT 1`, [b.tenantId,b.actorId]);
    expect(foreignOwner.rows).toHaveLength(1);
    const checks = {
      original: await verify(row),
      substitutedEffectDigest: await verify(wrongHash),
      substitutedReservationDigest: await verify(wrongReservation),
      laterShadowStart: await verify(row, b.originalDeadlineAt),
      differentPrincipal: await verify(row, settlement.enteredAt, foreignOwner.rows[0]!.id),
    };
    await writeFile(join(input.evidenceDirectory, 'field-native-verification.json'), JSON.stringify({
      scope:'DISPOSABLE_ORIGINAL_WORK_AND_SETTLED_RESERVATION', sourceRevision:settlement.sourceCut.revision,
      tenantId:b.tenantId, actorId:b.actorId, workId:b.workId, effectId, effectHash, reservationRef:capacity.reservationRef,
      originalDeadlineAt:b.originalDeadlineAt, checks,
    },null,2)+'\n');
    expect(checks).toEqual({original:true,substitutedEffectDigest:false,substitutedReservationDigest:false,laterShadowStart:false,differentPrincipal:false});
    for (const invalid of [
      {cases:[], coveredWorkIds:[]},
      {cases:[row,row], coveredWorkIds:[row.workId,row.workId]},
      {cases:[row], coveredWorkIds:[]},
    ]) {
      expect(await verifyFieldOperatingWork(b.tenantId,b.actorId,invalid,settlement.enteredAt,b.originalDeadlineAt)).toBe(false);
    }
    if (input.afterDelivery) verifyDispute = async () => { expect(await verify(row)).toBe(false); };
  }
  // Independently dispute the matched amount before posting the correcting
  // journal. Each denial therefore has exactly one expected reason.
  await input.afterDelivery?.(signed,posting.projection);
  await verifyDispute?.();
  if ((mode === 'adverse' || input.afterDelivery) && (!input.caseId || input.caseId === "conditional")) {
    const reversal = await finance.reverse();
    const rows = (await b.admin.query(`
      SELECT record_id,body->'payload'->'entry' AS entry,
        to_char(pg_xact_commit_timestamp(xmin) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS committed_at
      FROM finnor_os.s7_economic_records WHERE tenant_id=$1 AND estimand_id=$2
        AND body->'payload'->>'entryKind'='ACCOUNTING_LINE' ORDER BY pg_xact_commit_timestamp(xmin),record_id`,
    [b.tenantId,posting.mandateRef.id])).rows;
    expect(rows.map(r=>r.record_id)).toEqual([posting.postingRef.id,reversal.correction.id]);
    const current = await signed.read('works/'+b.workId);
    expect(current.status).toBe(200);
    const after = current.body.work.standingSettlement.find((row:{effectId:string})=>row.effectId===effectId);
    expect(after?.verifiedReceipt).toEqual(receipt);
    await writeFile(join(input.evidenceDirectory,'later-reversal.json'),
      JSON.stringify({workId:b.workId,tenantId:b.tenantId,effectId,rows,reversal,receipt:after.verifiedReceipt})+'\n',
      {flag:'wx',mode:0o600});
  }
  await writeFile(join(input.evidenceDirectory,'protected.json'),JSON.stringify(await finance.readProtected()),{flag:'wx',mode:0o600});
  return evidence;
}

export async function finishHeldJourney(input: {
  signed: Signed; b: Basis; capacity: Prepared; finance: Finance; settlement: Settlement;
  review: Awaited<ReturnType<typeof inspectReview>>; caseId: string; evidenceDirectory: string;
}) {
  const { signed, b, capacity, finance, settlement, review, caseId } = input;
  const { workId, tenantId, actorId } = b;
  const { effectId } = settlement;
  await writeFile(join(input.evidenceDirectory,'protected.json'),JSON.stringify(await finance.readProtected()),{flag:'wx',mode:0o600});
  const projection = { id: finance.intendedRef.id, workId, effectId, projection: "supplier-credit-posting" };
  const [reviewed, historical, denied, history] = await Promise.all([
    exactDownload(signed, b.documentId, b.versionId, b.currentBytes),
    exactDownload(signed, b.documentId, b.priorVersionId, b.priorBytes),
    signed.request("economic-outcomes/read", projection),
    signed.request("economic-outcomes/field-test-history", {mandateRecordId:finance.mandateRef.id}),
  ]);
  const financeLines = (await b.admin.query(`
    SELECT record_id,body->'payload'->>'entryKind' AS kind,to_char(pg_xact_commit_timestamp(xmin) AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS committed_at
    FROM finnor_os.s7_economic_records WHERE tenant_id=$1 AND principal_id=$2 AND body->'payload'->>'entryKind'='ACCOUNTING_LINE'
      AND estimand_id=$3
  `, [tenantId, actorId, finance.mandateRef.id])).rows;
  const reopened = await signed.read(`works/${workId}`);
  expect(reopened.status, JSON.stringify(reopened.body)).toBe(200);
  const commitment = reopened.body.work.standingSettlement.find((row: {effectId: string}) => row.effectId === effectId);
  expect(commitment?.verifiedReceipt).toBeNull();
  expect(reopened.body.work.work.status).not.toBe("completed");
  expect(denied.status).toBe(404);
  expect(history.status).toBe(200);
  expect(financeLines).toEqual([]);
  const evidence = {
    schema: "finnor.v5.supplier-held-case.v1", caseId, workId, tenantId, sourceCut: settlement.sourceCut,
    reviewed, historical, review, capacity, settlement, evidenceAt: new Date().toISOString(),
    reopened: { status: reopened.status, work: reopened.body.work.work, commitment },
    finance: { projection, denied, history, financeLines },
  };
  await writeFile(join(input.evidenceDirectory, `v5-${caseId}.json`), JSON.stringify(evidence, null, 2) + "\n");
}
