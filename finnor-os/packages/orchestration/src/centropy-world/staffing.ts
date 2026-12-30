import { z } from "zod";
import type { PoolClient } from "pg";
import { readWorkforceAuthoritySourcesTx, canExerciseAuthorityBatchTx } from "../../../authority/src/index";
import { Instant, type AcceptedMandate } from "../../../shared-types/src/mandate-v1";
import type { AuthorityRequest, TenantContext } from "../../../shared-types/src/index";
import type { ActivitySource } from "../mandate-journeys";
import { observationRows } from "./exports";
import type { Review } from "./statement";

const shift = z.strictObject({
  process:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/), delegationId:z.string().uuid(),
  availableFrom:Instant,availableUntil:Instant,actionType:z.string().regex(/^[a-z][a-z0-9_]{0,95}$/),
  amountUsd:z.string().regex(/^(0|[1-9]\d{0,11})(\.\d{1,12})?$/),
});
type Slot = z.infer<typeof shift> & {book:ActivitySource};
type Delegation = {id:string; target_id:string; completion_deadline:Date; company:string};

// The schedule is a claim, never a grant or acceptance. Only a native
// employee acceptance on this exact Work and company can introduce the
// substitute. No uploaded employee ID or supposed approver list is used.
export async function staffingTx(client: PoolClient, ctx: TenantContext, m: AcceptedMandate,
  activity: ActivitySource[], now: number): Promise<Review | null | undefined> {
  const books = activity.filter(b=>b.workBound && /delegation[ _-]?id/i.test(b.content));
  const slots:Slot[] = [];
  const seen = new Set<string>();
  for (const book of books) {
    const raw = observationRows(book.content);
    if (!raw?.some(r=>r && typeof r==="object" && "delegationId" in r)) continue;
    for (const r of raw) {
      const item = shift.safeParse(r);
      if (!item.success || seen.has(item.data.delegationId) ||
          Date.parse(item.data.availableFrom)>=Date.parse(item.data.availableUntil)) return null;
      seen.add(item.data.delegationId);
      slots.push({...item.data,book});
      if (slots.length>128) return null;
    }
  }
  if (!slots.length) return;
  const {rows} = await client.query<Delegation>(`
    SELECT d.id,d.target_id,d.completion_deadline,d.evidence_refs#>>'{0,entityId}' AS company
      FROM finnor_os.delegations d
      WHERE d.tenant_id=$1 AND d.work_id=$2 AND d.created_by=$3 AND d.id=ANY($4::uuid[])
        AND (d.objective_loop_id IS NULL OR d.objective_loop_id=$5)
        AND d.target_type='employee' AND d.target_id<>$3 AND d.status='accepted'
        AND d.accepted_at<=statement_timestamp() AND d.cancelled_at IS NULL AND d.completed_at IS NULL
        AND d.completion_deadline>statement_timestamp() AND jsonb_array_length(d.evidence_refs)=1
        AND d.evidence_refs#>>'{0,entityType}'='external_organization'
        AND EXISTS (SELECT FROM finnor_os.delegation_events e WHERE e.tenant_id=d.tenant_id
          AND e.delegation_id=d.id AND e.actor_id=d.target_id AND e.to_status='accepted')
      ORDER BY d.id FOR SHARE OF d`,[ctx.tenantId,m.workId,ctx.userId,[...seen],m.loopId]);
  const visible = await canExerciseAuthorityBatchTx(ctx,rows.map(r=>({operation:"query",risk:"low",
    workId:m.workId,capability:"query:employee",resource:{type:"employee",id:r.target_id}})),client);
  const accepted = new Map(rows.filter((_,i)=>visible[i]).map(d=>[d.id,d]));
  let next = Infinity;
  const requests = new Map<string,AuthorityRequest[]>();
  for (const s of slots) {
    const start = Date.parse(s.availableFrom), end = Date.parse(s.availableUntil);
    if (start>now) { next=Math.min(next,start); continue; }
    if (end<=now) continue;
    next=Math.min(next,end);
    const d = accepted.get(s.delegationId);
    if (!d || d.company!==s.book.companyId || +d.completion_deadline<=now) continue;
    next=Math.min(next,+d.completion_deadline);
    const req: AuthorityRequest = {operation:"approval",capability:"approve:"+s.actionType,
      resource:{type:"external_organization",id:d.company},workId:m.workId,risk:"high",exactAmountUsd:s.amountUsd};
    requests.set(d.target_id,[...requests.get(d.target_id) ?? [],req]);
  }
  const workforce = await readWorkforceAuthoritySourcesTx(ctx,requests,client);
  const covered = new Set<string>();
  for (const [employee,source] of workforce) {
    if (source.validUntil) next=Math.min(next,Date.parse(source.validUntil));
    // Simultaneous demands on one employee do not provide spare capacity.
    if (source.proofs.length===1 && source.proofs[0]?.allowed && !source.proofs[0].executionAuthorityGranted)
      covered.add(employee);
  }
  const versions = [...new Set(slots.map(s=>s.book.origin.versionId))].sort();
  const origin = slots.find(s=>s.book.origin.versionId===versions[0])!.book.origin;
  const confirmed = slots.filter(s=>{
    const d = accepted.get(s.delegationId);
    return d && covered.has(d.target_id) && d.company===s.book.companyId &&
      Date.parse(s.availableFrom)<=now && Date.parse(s.availableUntil)>now;
  });
  return {origin,versions,disputed:!confirmed.length,recheckAt:Number.isFinite(next)?next:undefined,topics:[
    confirmed.length ? "Accepted shift with current company, action and amount coverage" : "Approval coverage unconfirmed",
    "A schedule is an assertion. Recheck the assignment, exact resources, conflicts and authority at use",
    "No approval or execution permission is conveyed",
  ]};
}
