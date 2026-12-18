import { createHmac } from "node:crypto";
import { transactionClient, withTenant, type Db } from "@finnor/db";
import { sha256, type CompletionProof } from "@finnor/planning";
import { publishStandingResult } from "@finnor/orchestration/objective-loop";
import { finishClaimedDelivery, StandingPublicationRefusal, type JobExecutionContext } from "../queue";

type Scope = { tenantId: string; workId: string };
type Claim = Pick<JobExecutionContext, "jobId" | "workerId" | "claimToken" | "claimFence" | "deliveryAttemptId">;
type Publication = { proof: CompletionProof; digest: string; seal: string };
type Source = Claim & {
  assignment: string; loop: string; step: string; revision: number; owner: string; effect: string;
  generation: number; binding: unknown; until: Date; publication?: Publication;
};

const publicationKey = (scope: Scope, effect: string) => `standing-publication:${scope.tenantId}:${effect}`;

// A scheduled settlement check doubles as the private publication record. The
// original claim token never leaves the queue; only its holder can seal a result.
async function source(db: Db, scope: Scope, effectId: string, assignmentId: string | null, lock = false) {
  const { rows } = await transactionClient(db).query<Source>(`
    SELECT j.id AS "jobId",a.id AS "deliveryAttemptId",a.worker_id AS "workerId",
      a.claim_token AS "claimToken",a.claim_fence::int AS "claimFence",
      w.id AS assignment,l.id AS loop,s.id AS step,l.revision,s.claim_owner AS owner,
      c.effect_id AS effect,c.delivery_generation AS generation,
      least(l.deadline_at,c.original_deadline_at,w.lease_until,s.claim_until,j.lease_expires_at) AS until,
      jsonb_build_array(c.tenant_id,c.work_id,c.effect_id,e.semantic_hash,c.command_id,c.decision_digest,
        c.original_deadline_at,c.settled_at,c.source_version_id,b.operation_id,b.evidence,e.verification,
        p.id,p.work_input_id,l.id,l.revision,l.deadline_at,s.id,s.claim_owner,s.decision,w.id,
        j.id,a.id,a.worker_id,a.claim_fence) AS binding, wake.payload->'publication' AS publication
    FROM finnor_os.standing_settlement_commitments c
    JOIN finnor_os.business_effects e ON e.tenant_id=c.tenant_id AND e.id=c.effect_id
      AND e.status='verified' AND e.effect #> '{delta,values,supplierRight}' IS NOT NULL
    JOIN finnor_os.standing_settlement_readbacks b ON b.tenant_id=c.tenant_id AND b.effect_id=c.effect_id
      AND b.classification='present' AND c.settled_at IN (b.recorded_at,b.checked_at)
    JOIN finnor_os.work_plan_revisions p ON p.tenant_id=c.tenant_id AND p.id=c.plan_revision_id
      AND p.work_id=c.work_id AND p.status='active' AND p.work_input_id=finnor_os.current_work_input_id(c.tenant_id,c.work_id)
    JOIN finnor_os.work_objective_loops l ON l.tenant_id=c.tenant_id AND l.work_id=c.work_id
      AND l.id=p.objective_loop_id AND l.state='continue'
    JOIN finnor_os.work_objective_steps s ON s.tenant_id=c.tenant_id AND s.work_id=c.work_id AND s.objective_loop_id=l.id
      AND s.objective_revision=l.revision AND s.plan_revision_id=p.id AND s.execution_role='node'
      AND s.phase='observing' AND s.decision_kind='complete' AND s.completed_at IS NULL
    JOIN finnor_os.workforce_assignments w ON w.tenant_id=c.tenant_id AND w.work_id=c.work_id AND w.plan_revision_id=p.id
      AND w.objective_step_id=s.id AND w.objective_loop_id=l.id AND w.lease_owner=s.claim_owner
      AND w.state='running' AND w.capability='check:objective_success'
    JOIN finnor_os.jobs j ON j.tenant_id=c.tenant_id AND j.type='run_workforce_assignment' AND j.status='running'
      AND j.payload->>'workforceAssignmentId'=w.id::text AND j.payload->>'workId'=c.work_id::text
      AND j.payload->>'objectiveLoopId'=l.id::text
    JOIN finnor_os.job_delivery_attempts a ON a.tenant_id=j.tenant_id AND a.job_id=j.id AND a.outcome='running'
      AND a.finished_at IS NULL AND a.worker_id=j.lease_owner AND a.claim_token=j.claim_token AND a.claim_fence=j.claim_fence
    LEFT JOIN finnor_os.jobs wake ON wake.idempotency_key=$5 AND wake.tenant_id=c.tenant_id
      AND wake.type='recover_standing_settlement'
    WHERE c.tenant_id=$1 AND c.work_id=$2 AND c.effect_id=$3
      AND ($4::uuid IS NULL OR w.id=$4) AND c.settled_at<c.original_deadline_at AND c.next_check_at IS NOT NULL
      AND w.lease_until>clock_timestamp() AND s.claim_until>clock_timestamp() AND j.lease_expires_at>clock_timestamp()
      AND least(l.deadline_at,c.original_deadline_at)>clock_timestamp()
      AND NOT EXISTS (SELECT FROM finnor_os.standing_settlement_readbacks r
        WHERE r.tenant_id=c.tenant_id AND r.effect_id=c.effect_id AND r.checked_at>=b.checked_at
          AND (r.classification='divergent' OR (r.classification='present'
            AND r.evidence->'observed' IS DISTINCT FROM b.evidence->'observed')))
    LIMIT 2 ${lock ? "FOR UPDATE OF w,s,j,a FOR SHARE OF c,e,p,l" : ""}`,
    [scope.tenantId, scope.workId, effectId, assignmentId, publicationKey(scope, effectId)]);
  return rows.length === 1 ? rows[0] : undefined;
}

function seal(row: Source, digest: string) {
  return createHmac("sha256", row.claimToken).update(sha256([row.binding, digest])).digest("hex");
}

export async function preparePublication(scope: Scope, execution: Claim, assignment: string, owner: string,
  step: string, revision: number, effectId: string, proof: CompletionProof) {
  await withTenant(scope.tenantId, async db => {
    const row = await source(db, scope, effectId, assignment);
    if (!row) return;
    if (row.owner !== owner || row.step !== step || row.revision !== revision || row.jobId !== execution.jobId
        || row.claimToken !== execution.claimToken || row.claimFence !== execution.claimFence
        || row.workerId !== execution.workerId || row.deliveryAttemptId !== execution.deliveryAttemptId)
      throw Error("Standing publication lost the original claim");
    const digest = sha256(proof);
    const publication = { proof, digest, seal: seal(row, digest) };
    await transactionClient(db).query(`INSERT INTO finnor_os.jobs
      (tenant_id,type,payload,run_at,idempotency_key,lane,protocol_version)
      VALUES ($1,'recover_standing_settlement',$2,clock_timestamp()+interval '350 milliseconds',$3,'batch',1)
      ON CONFLICT (idempotency_key) DO NOTHING`, [scope.tenantId,
      JSON.stringify({ ...scope, effectId: row.effect, generation: row.generation, publication }), publicationKey(scope, effectId)]);
  });
}

function authentic(row: Source, publication: Publication) {
  return !!publication.proof && publication.digest === sha256(publication.proof) && publication.seal === seal(row, publication.digest);
}

// A missing live join is not permission to start another objective iteration.
// Only a committed copy of this proof makes a duplicate wake a harmless no-op.
async function unavailable(scope: Scope, effect: string) {
  const { rows: [checkpoint] } = await withTenant(scope.tenantId, db => transactionClient(db).query(`
    SELECT c.original_deadline_at<=clock_timestamp() AS late,
      p.status='completed' AND p.completion_proof=j.payload#>'{publication,proof}' AS published
    FROM finnor_os.jobs j
    LEFT JOIN finnor_os.standing_settlement_commitments c
      ON c.tenant_id=j.tenant_id AND c.work_id=$2 AND c.effect_id=$3
    LEFT JOIN finnor_os.work_plan_revisions p ON p.tenant_id=c.tenant_id AND p.id=c.plan_revision_id
    WHERE j.tenant_id=$1 AND j.idempotency_key=$4 AND j.type='recover_standing_settlement'`,
    [scope.tenantId, scope.workId, effect, publicationKey(scope, effect)]));
  if (!checkpoint) return false;
  if (checkpoint.published) return true;
  throw new StandingPublicationRefusal(checkpoint.late ? "late" : "unknown", "Standing publication lost its original fences");
}

export async function recoverPublication(scope: Scope, effectId: string, execution: JobExecutionContext) {
  const row = await withTenant(scope.tenantId, db => source(db, scope, effectId, null));
  if (!row?.publication) return unavailable(scope, effectId);
  const publication = row.publication;
  if (!authentic(row, publication)) throw new StandingPublicationRefusal("unknown", "Standing publication digest or claim mismatch");
  let until = row.until;
  let published = false;
  await publishStandingResult(scope.tenantId, row.loop, row.step, publication.proof, async db => {
    const current = await source(db, scope, effectId, row.assignment, true);
    if (!current?.publication || current.publication.seal !== publication.seal || !authentic(current, current.publication)) return false;
    until = current.until;
    return true;
  }, async (client, assignment) => {
    if (assignment !== row.assignment || execution.leaseLossSignal?.aborted)
      throw new StandingPublicationRefusal("unknown", "Standing publication lost ownership");
    await finishClaimedDelivery(client, row);
    const live = await client.query(`SELECT FROM finnor_os.jobs WHERE id=$1 AND tenant_id=$2
      AND type='recover_standing_settlement' AND status='running' AND lease_owner=$3 AND claim_token=$4 AND claim_fence=$5
      AND lease_expires_at>clock_timestamp() AND $6::timestamptz>clock_timestamp() FOR SHARE`,
      [execution.jobId, scope.tenantId, execution.workerId, execution.claimToken, execution.claimFence, until]);
    if (live.rowCount !== 1) throw new StandingPublicationRefusal("late", "Standing publication expired before commit");
    return () => { published = true; };
  });
  return published || unavailable(scope, effectId);
}
