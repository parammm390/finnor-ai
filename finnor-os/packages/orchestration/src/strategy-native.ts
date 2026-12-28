import { z } from "zod";
import { performance } from "node:perf_hooks";
import { withDatabaseExecutionDeadline, withTenantTransaction } from "@finnor/db";
import type { PeMutationContext } from "../../private-equity/src/types";
import type { StrategyReviewRequest } from "../../private-equity/src/economic-orchestration/api";
import { readPrimaryResearch, PRIMARY_RESEARCH_LIMITS } from "../../private-equity/src/economic-orchestration/research";
import { readAllocationSnapshot } from "../../private-equity/src/allocation-store";
import { unavailable } from "../../private-equity/src/evidence-execution/store";
import { epistemicHash } from "../../epistemic-runtime/src/source-precedence";
import { assignmentCapacityKey, compareStrategies, resolveStrategyBook, type StrategyContext, type StrategyFact } from "./strategies";

const observation = z.strictObject({
  workInputId: z.uuid(), bookVersionId: z.uuid(), test: z.string(), optionId: z.string(),
  passed: z.boolean(), validUntil: z.iso.datetime({ precision: 3 }),
});
const hold = (missing: string[]) => ({ status: "hold", missing, authorityGranted: false, recognizedProfitMinor: null });
function decode(value: unknown) {
  if (typeof value !== "string") return null;
  try {
    const decoded = JSON.parse(value);
    return JSON.stringify(decoded) === value ? decoded : null;
  } catch { return null }
}

const sectionKeys=["strategyOrdersA","strategyOrdersB","strategyOperationsA","strategyOperationsB"];
const sections=z.strictObject({schema:z.literal("finnor.strategy-sections.v1"),book:z.unknown(),
  digest:z.string().regex(/^[0-9a-f]{64}$/)});

/** One authorized source, at most five bounded W1 values plus a possible
 * independent observation. Never split a row or mix versions or sources. */
export function strategySourceSnapshot(book:import("./strategy-records").StrategyBook):Record<string,string>{
  const encode=(v:unknown)=>JSON.stringify(v);
  const fits=(s:string)=>Buffer.byteLength(JSON.stringify(s))<=PRIMARY_RESEARCH_LIMITS.valueBytes;
  const content=encode(book);
  if(fits(content))return {strategyV1:content};
  if(!book.field)throw Error("STRATEGY_SOURCE_TOO_LARGE");
  const {demands,activities,...field}=book.field;
  const half=(a:unknown[])=>[a.slice(0,Math.ceil(a.length/2)),a.slice(Math.ceil(a.length/2))];
  const rows=[...half(demands),...half(activities)];
  const result={strategyV1:encode({schema:"finnor.strategy-sections.v1",book:{...book,field},
    digest:epistemicHash(book)}),...Object.fromEntries(sectionKeys.map((k,i)=>[k,encode(rows[i])]))};
  if(!Object.values(result).every(fits) || Buffer.byteLength(encode(result))>PRIMARY_RESEARCH_LIMITS.snapshotBytes)
    throw Error("STRATEGY_SOURCE_TOO_LARGE");
  return result;
}

/** Disposable, owner-only review. The request names originals, never an
 * allocation, strategy, budget, quote, cross-company grant or execution key.
 * The only active experiment here is one explicitly scoped local W1 read.
 * W1 authenticates its latest version again before releasing a comparison. */
export async function readStrategyWork(owner: PeMutationContext, q: StrategyReviewRequest, signal: AbortSignal) {
  const { workId, workInputId, root, deadlineAt, sourceId } = q;
  const deadlineMs = Date.parse(deadlineAt);
  const remaining = () => deadlineMs - Date.now();
  if (signal.aborted || remaining() <= 0 || remaining() > PRIMARY_RESEARCH_LIMITS.requestMs)
    throw Error("STRATEGY_ORIGINAL_DEADLINE_REQUIRED");
  const requirement = (id: string, sourceId: string) => ({ id, sourceId, path: [id], valueType: "string",
    question: "Read the original " + id + " for this Work input." });
  const ledger = requirement("strategyV1", sourceId);
  const read = (...requirements: typeof ledger[]) => readPrimaryResearch(owner, {
    schema: "finnor.w1.primary-research-request.v1", mode: "ordinary_disposable", root,
    workId, workInputId, deadlineAt, requirements, question: "Review current economic alternatives without external action.",
  });
  return withDatabaseExecutionDeadline(performance.now() + remaining(), async () => {
    const first = await read(ledger);
    const record = first.answers[0];
    if (!record?.witness) return hold(["strategyV1"]);
    const { tenantId, userId: principalId } = owner.auth;
    const allocation = await readAllocationSnapshot(owner);
    const sources = new Set(q.observationSourceIds.filter(s => s !== sourceId));
    const rightsRevision = String(first.currentCut.rightsRevision);
    const now = Date.now();
    const ctx: StrategyContext = { tenantId, principalId, workId, workInputId, rightsRevision, now,
      maxNodes: q.maxNodes, deadlineMs, signal, allocation,
      lineage:{mandateRevision:record.witness.versionId,policyEpoch:rightsRevision,
        budgetParent:null,evidenceVersions:[record.witness.versionId]},
      canRead: (business, ref) => root.entityId === business && (ref === sourceId || ref.startsWith(sourceId + "#") || sources.has(ref)),
      canCombine: () => false, hasRight: (business, right) => business === root.entityId && right === "internal-review",
      evidence: () => null };
    const same = (a: unknown, b: unknown) => epistemicHash(a) === epistemicHash(b);
    let source=decode(record.value);
    const manifest=sections.safeParse(source);
    const parts=manifest.success?sectionKeys.map(k=>requirement(k,sourceId)):[];
    const packed=parts.length?await read(ledger,...parts):null;
    if(manifest.success && packed){
      const body=manifest.data.book as Record<string,unknown>;
      const scope=body?.field;
      if(!scope || typeof scope!=="object" || Array.isArray(scope) ||
        Object.hasOwn(scope,"demands")||Object.hasOwn(scope,"activities")||
        !same(first.currentCut,packed.currentCut)||!same(record,packed.answers[0])||
        packed.answers.some(a=>!a.witness||!same(a.witness,record.witness)))return hold(["incomplete-strategy-sections"]);
      const rows=packed.answers.slice(1).map(r=>decode(r.value));
      if(rows.length!==4||!rows.every(Array.isArray))return hold(["incomplete-strategy-sections"]);
      source={...body,field:{...scope,demands:[...rows[0]!,...rows[1]!],activities:[...rows[2]!,...rows[3]!]}};
      if(epistemicHash(source)!==manifest.data.digest)return hold(["strategy-section-identity"]);
    }
    const resolved = resolveStrategyBook(source, ctx);
    if (resolved.status === "hold") return hold(resolved.missing);
    const { book } = resolved;
    const instruction = await withTenantTransaction(tenantId, { userId: principalId, readOnly: true }, async (_db, c) =>
      (await c.query<{ instruction_text: string }>(
        "SELECT instruction_text FROM finnor_os.work_inputs WHERE tenant_id=$1 AND work_id=$2 AND id=$3 AND id=finnor_os.current_work_input_id($1,$2)",
        [tenantId, workId, workInputId])).rows[0]?.instruction_text);
    if (book.goal.wording !== instruction || epistemicHash(root) !== epistemicHash(book.goal.root)
      || book.goal.source !== sourceId || ![book.goal.baselineRef, book.goal.comparatorRef].every(s => s.startsWith(sourceId + "#"))
      || [...book.methods, ...book.needs].some(m => m.source !== sourceId || m.business !== root.entityId))
      return hold(["current-work-and-reporting-perimeter"]);
    if(book.field && [...book.field.demands,...book.field.activities,...book.field.capacity,
      ...book.field.amendments,...book.field.inquiries,...book.field.uncertainty?[book.field.uncertainty]:[]].some(row=>row.source!==sourceId))
      return hold(["unresolved-field-source"]);
    // Discovery before release is needed only to target an eligible W1
    // observation. In every case re-read the ledger and canonical S5 cut.
    const canProbe=book.experiments.filter(e=>e.kind==="verify-input" && e.costUnits===1
      && sources.has(e.source) && Date.parse(e.validUntil)>now+e.maximumMs && e.maximumMs<remaining());
    const initial=canProbe.length?compareStrategies(book,ctx):null;
    // Unit prices for these reads are fixed by this adapter. A workbook
    // cannot reprice an outside action as a free inspection.
    const questions = initial?.search.complete && initial.idle && initial.investigation?.kind === "verify-input"
      ? initial.investigation.questions : [];
    const permitted = canProbe.filter(e => e.maximumMs<remaining() && questions.some(x => x.test === e.test)).sort((a, b) => a.maximumMs - b.maximumMs || a.id.localeCompare(b.id));
    const selected = permitted[0], probe = selected && requirement("strategyObservation", selected.source);
    if (signal.aborted || remaining() <= 0) return hold(["review-deadline"]);
    const started = Date.now();
    const measured = probe ? await read(probe) : null;
    const cut = await readAllocationSnapshot(owner);
    const final = await read(ledger, ...parts, ...probe ? [probe] : []);
    if (signal.aborted || remaining() <= 0 || cut.snapshotDigest !== allocation.snapshotDigest
      || !same(first.currentCut, final.currentCut) || !same(record, final.answers[0])
      || (packed && !same(packed.answers,final.answers.slice(0,1+parts.length)))
      || (measured && (!same(measured.currentCut, final.currentCut) || !same(measured.answers[0], final.answers[1+parts.length]))))
      return hold(["current-source-and-capacity-cut"]);
    const answer = final.answers[1+parts.length], parsed = observation.safeParse(decode(answer?.value));
    const datum = parsed.success && parsed.data;
    let fact: StrategyFact | null = null;
    if (selected && answer?.witness && datum && datum.bookVersionId === record.witness.versionId
      && datum.workInputId === workInputId && datum.test === selected.test
      && questions.some(x => x.test === datum.test && x.optionId === datum.optionId)
      && Date.now() - started <= selected.maximumMs && Date.now() < Date.parse(datum.validUntil)) {
      fact = { id: answer.witness.versionId, source: selected.source, observedAt: answer.witness.asOf, passed: datum.passed,
        validUntil: new Date(Math.min(Date.parse(datum.validUntil), Date.parse(selected.validUntil))).toISOString() };
    }
    // Recheck windows at release, retaining the original economic horizon.
    const spent=initial?.search.visited??0;
    const review = compareStrategies(book, { ...ctx, now: Date.now(),maxNodes:Math.max(0,q.maxNodes-spent),
      lineage: { ...ctx.lineage!, evidenceVersions:[record.witness.versionId,...fact?[fact.id]:[]] },
      evidence: (test, id) => datum && test === datum.test && id === datum.optionId ? fact : null });
    if (signal.aborted || remaining() <= 0) return hold(["review-deadline"]);
    return { schema: "finnor.strategy-review.v1", review, workId, workInputId, priorBest: initial?initial.best:null,
      probe: selected ? { id: selected.id, test: selected.test, observed: fact, permitted: permitted.map(e => e.id) } : null,
      witnesses: final.witnesses, currentCut: final.currentCut, allocationDigest: cut.snapshotDigest,
      costs: { physicalSourceReads: [first, packed, measured, final].reduce((n, x) => n + (x?.allocation.physicalSourceReads ?? 0), 0),
        visited: spent + review.search.visited,initialNodes:spent,limit:q.maxNodes,usd:null },
      authorityGranted: false, productionActivated: false };
  });
}

/** Server-only integration for an approved original assignment. 06 supplies
 * identities. Neither a schedule nor an authority object is accepted here.
 * The original approved S5 request must already be in live-control custody. */
export type StrategyAssignment = {
  planRevision:string; generation:number; budgetParent:string; proposalId:string;
};
export async function reserveStrategyCapacity(owner:PeMutationContext, q:StrategyReviewRequest,
  assignment:StrategyAssignment, signal:AbortSignal) {
  const request=structuredClone(q), binding=structuredClone(assignment);
  const {generation,planRevision,budgetParent,proposalId}=binding;
  const key=assignmentCapacityKey(planRevision,generation,request.deadlineAt);
  if(!z.uuid().safeParse(budgetParent).success)throw Error("INCOMPLETE_ORIGINAL_ASSIGNMENT");
  const reviewed=await readStrategyWork(owner,request,signal);
  if(!("review" in reviewed) || !reviewed.review.field || reviewed.review.field.revision!==planRevision)
    throw Error("STALE_STRATEGY_REVISION");
  const {review,allocationDigest}=reviewed, field=reviewed.review.field;
  const deadline=Date.parse(request.deadlineAt);
  if(!field.complete || field.conflicts.length || !field.winners.length || field.decision!=="retain-feasible-plan"
    || field.strategyTree || field.winners.some(w=>w.reuse || w.classifiedAs==="unvalidated service")
    || !field.currentPlan || !field.lineage || !z.uuid().safeParse(proposalId).success || !review.search.complete)
    throw Error("UNRESOLVED_STRATEGY_ORIGINAL");
  const {workInputId,workId,sourceId,root}=request;
  const {tenantId,userId}=owner.auth;
  const {sessionRow,branchRow,proposalRow,actor}=await import("../../private-equity/src/live-controls/store");
  const proposal=async(client:import("pg").PoolClient)=>{
    const row=(await client.query<{session_id:string;dispatch_digest:string}>(`SELECT p.session_id,
        d.refs->>'requestDigest' dispatch_digest FROM finnor_os.v5_proposals p
        JOIN finnor_os.v5_dispatch_custody d ON d.tenant_id=p.tenant_id AND d.proposal_id=p.id AND d.principal_id=p.principal_id
        JOIN finnor_os.v5_dispatch_refs r ON r.tenant_id=p.tenant_id AND r.proposal_id=p.id AND r.principal_id=p.principal_id
        WHERE p.tenant_id=$1 AND p.principal_id=$2 AND p.id=$3 AND p.evaluation_id=$4 AND p.expires_at>clock_timestamp()
          AND r.status='SUBMITTING' AND d.refs->'originalComputeDebit'->>'identity'=p.id::text`,
      [tenantId,userId,proposalId,budgetParent])).rows[0];
    if(!row || actor(owner)!==userId)throw Error("MISSING_APPROVED_STRATEGY_ASSIGNMENT");
    // The public proposal is deliberately redacted. Resolve the author's
    // original branch and the signed, narrowed request through the owner.
    const session=await sessionRow(owner,row.session_id,client);
    const original=await proposalRow(owner,session,proposalId,client);
    const branch=await branchRow(owner,session,original.branch_id,client);
    const native=original.native_request as {kind:string;request:import("@finnor/shared-types").AllocationClearingInput};
    if(session.work_id!==workId || epistemicHash(root)!==epistemicHash(session.root)
      || branch.principal_id!==userId || branch.intent.kind!=="S5_ALLOCATION" || branch.intent.handoff!==null
      || branch.intent.request.idempotencyKey!==key || native.kind!=="S5_ALLOCATION"
      || native.request?.idempotencyKey!=="v5-dispatch:"+branch.id
      || original.request_digest!==row.dispatch_digest || signal.aborted || Date.now()>=deadline)
      throw Error("MISSING_APPROVED_STRATEGY_ASSIGNMENT");
    return {native_request:native, request_digest:original.request_digest};
  };
  const selected=await withTenantTransaction(tenantId,{userId,readOnly:true},(_db,c)=>proposal(c));
  const {clearEnterprisePortfolio}=await import("../../private-equity/src/enterprise-allocation");
  const {assertNativeControlActionTx}=await import("../../private-equity/src/live-controls/service");
  const {authorizeBeliefResources,authorizeBeliefSourceScopes}=await import("../../private-equity/src/enterprise-beliefs");
  let fenced=false;
  const result=await clearEnterprisePortfolio(owner,selected.native_request.request,async(client,problem,cert)=>{
    const authority=await assertNativeControlActionTx(owner,proposalId,client,{acquireMaterialFence:true});
    if(!authority || (await proposal(client)).request_digest!==selected.request_digest
      || cert.snapshotDigest!==allocationDigest || problem.snapshotDigest!==allocationDigest
      || cert.tenantId!==tenantId || cert.principalId!==userId) throw Error("STRATEGY_AUTHORITY_OR_STOCK_CHANGED");
    await client.query("SELECT id FROM finnor_os.evidence_sources WHERE tenant_id=$1 AND id=$2 FOR SHARE",[tenantId,sourceId]);
    const rights=await authorizeBeliefResources(owner,[{type:root.entityType,id:root.entityId},{type:"work",id:workId}],client);
    await authorizeBeliefSourceScopes(owner,root,[sourceId],client);
    const cut=(await client.query(`SELECT v.id FROM finnor_os.evidence_source_versions v
        WHERE v.tenant_id=$1 AND v.source_id=$2 AND v.scope='tenant'
        AND finnor_os.current_work_input_id($1,$3)=$4
        AND EXISTS (SELECT 1 FROM finnor_os.works w WHERE w.tenant_id=$1 AND w.id=$3
          AND w.status NOT IN ('completed','failed','cancelled','blocked') AND (w.created_by=$5 OR w.current_owner_id=$5))
        ORDER BY v.version_number DESC LIMIT 1`,[tenantId,sourceId,workId,workInputId,userId])).rows[0];
    const links=await client.query(`SELECT 1 FROM finnor_os.pe_evidence_links WHERE tenant_id=$1 AND evidence_source_id=$2
      AND world_root_type=$3 AND world_root_id=$4 AND archived_at IS NULL AND (evidence_version_id IS NULL OR evidence_version_id=$5)`,
      [tenantId,sourceId,root.entityType,root.entityId,cut?.id]);
    if(!links.rowCount || cut?.id!==field.lineage!.mandateRevision || String(rights.revision)!==field.scope.rightsRevision)
      throw Error("STRATEGY_ORIGINAL_CHANGED");
    const remaining=new Map(cert.check.envelopes.map(e=>[e.resourceId,e]));
    const required=new Map<string,bigint[]>();
    for(const slot of field.currentPlan!.schedule) {
      const choice=field.winners.find(w=>w.id===slot.id);
      if(!choice || Date.parse(slot.debitAt)<Date.now() || choice.validUntil<=Date.now()) throw Error("STALE_STRATEGY_SCHEDULE");
      for(const use of choice.resources) {
        const e=remaining.get(use.id);
        if(!e || e.unit!==use.unit || e.kind!=="OCCUPANCY"
          || Date.parse(e.horizon.startAt)+slot.start*e.horizon.periodMs!==Date.parse(slot.debitAt)
          || slot.endExclusive>e.horizon.periods) throw Error("STRATEGY_ASSET_MISMATCH");
        const amounts=required.get(use.id)??Array<bigint>(e.horizon.periods+1).fill(0n);
        for(let i=slot.start;i<slot.endExclusive;i++) amounts[i]=amounts[i]!+BigInt(use.amount);
        required.set(use.id,amounts);
      }
    }
    for(const e of remaining.values()) {
      const amounts=(required.get(e.resourceId)??Array<bigint>(e.horizon.periods+1).fill(0n)).map(String);
      if(epistemicHash(e.quantities)!==epistemicHash(amounts) || epistemicHash(e.minimumQuantities)!==epistemicHash(amounts))
        throw Error("STRATEGY_QUANTITY_MISMATCH");
    }
    if(signal.aborted || Date.now()>=deadline) throw Error("STRATEGY_ASSIGNMENT_EXPIRED");
    fenced=true;
    return authority;
  });
  if(result.reservation && !fenced) throw Error("RESERVATION_REQUIRES_ORIGINAL_READBACK");
  return {planRevision,generation,budgetParent,workId,workInputId,proposalId,requestDigest:selected.request_digest,
    reservation:result.reservation?.ref??null,certificate:result.certificate?.ref??null,status:result.status,
    executionAuthorityGranted:false,contactAuthorized:false};
}
