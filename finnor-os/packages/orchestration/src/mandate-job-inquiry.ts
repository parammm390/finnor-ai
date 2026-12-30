import type { PoolClient } from "pg";
import { sha256 } from "../../planning/src/canonical";
import type { MandateRevision } from "../../shared-types/src/mission-ports";
import { fixed } from "./mandate-intake";
import { availableHeadroom, challengeStrategies } from "./mandate-strategy";
import { activityFor, restriction } from "./mission-policy";
import { investigateJobs, type JobSource } from "./job-investigation";

// Only the budgeted check can propose a question. The ordinary authenticated
// read can invalidate it, but cannot create a commitment or run a trial.
export async function proposeJobInquiry(client: PoolClient,r: MandateRevision,books: JobSource[], unallocated=false) {
  const m=r.mandate;
  if (!m.root || !m.basis || !m.period || !m.reportingCurrency || (r.method && !unallocated) || r.measures.gap==="0" ||
      !books.length || r.proposals.length>=40 || r.fieldEvidence?.limited ||
      // An inferred lever can span several activities. Its name cannot
      // narrow a reservation or turn a frozen decision into a funded read.
      restriction("other",m.basis.reservedDecisions,r.policy)) return;
  const cash=availableHeadroom(m);
  if (cash===null || cash<0n) return;
  const base=challengeStrategies(m,r.proposals,r.measures.gap,r.unknowns,r.policy,new Date(),r.fieldEvidence);
  const other=base.proposals.filter(p=>base.selected.includes(p.key)).reduce((sum,p)=>sum+fixed(p.projectedNet!),0n);
  // Round the displaced offer up and free cash down on the ledger grid.
  const unit=100000000n;
  const {rows}=await client.query<{key:string;at:Date|null}>(`
    SELECT p->>'key' AS key,CASE WHEN current_setting('track_commit_timestamp')='on'
      THEN pg_xact_commit_timestamp(r.xmin) END AS at
    FROM finnor_os.work_mandate_revisions r
      CROSS JOIN LATERAL jsonb_array_elements(r.body->'proposals') p
    WHERE r.tenant_id=$1 AND r.work_id=$2 AND r.body->>'event'='proposed'
      AND p->>'key' LIKE 'contrast/%'
    ORDER BY r.revision LIMIT 33`,[m.tenantId,m.workId]);
  if (rows.length>32) return;
  const found=investigateJobs({
    now: Date.now(), until:Math.min(Date.parse(m.period.endAt),Date.parse(m.grant.controllerDeadline)),
    scope:sha256([m.workInputId,r.generation,r.ownerId,m.basis,m.root,r.policy ?? null]),
    currency:m.reportingCurrency, fallback:Number((other+unit-1n)/unit),
    cash:Number(cash/unit>1000000000000n ? 1000000000000n : cash/unit),
    sources:books,history:rows.map(x=>({key:x.key,at:x.at?.getTime() ?? 0})),
  });
  if (!found || Date.parse(found.expires)<=Date.now()) return;
  r.method={ file:"SKILL.md",version:1,status:"draft",content:found.content,digest:sha256(found.content) };
  r.proposals.push({ key:found.key,lever:"Reconfigure "+found.process,activity:activityFor(found.axis) === "other" ? activityFor(found.process) : activityFor(found.axis),
    experiment:found.summary,exposure:found.process,source:"evidence_source_version:"+found.source,
    projectedNet:found.projected,cashRequired:found.setup,expiresAt:found.expires,objections:[],
    ...(found.gross && {estimate:{contribution:found.gross,incrementalCost:found.setup}}) });
}
