import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type pg from "pg";
import { getPool, type ComputeResourceLease, type WorkloadClass } from "@finnor/db";
import type { JobExecutionContext } from "../../apps/worker/src/queue";

export const resourceKey = "proof:resident-foreground-reserve";
export const jobTypes: Record<WorkloadClass, string> = {
  REALTIME: "resident_replay_realtime",
  INTERACTIVE: "resident_replay_interactive",
  BACKGROUND: "resident_replay_background",
  HEAVY: "resident_replay_heavy",
};
export type Claim = Readonly<JobExecutionContext>;
export type Progress = { cursor: number; chain: string; deadline_ms: string; input_digest: string; claim_until_ms: string };
export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const append = (chain: string, output: unknown) => digest([chain, output]);

export const schema = `
CREATE TABLE resident_replay_progress(
  job_id uuid PRIMARY KEY REFERENCES jobs(id), cursor integer NOT NULL DEFAULT 0 CHECK(cursor>=0),
  chain text NOT NULL, input_digest text NOT NULL, deadline_ms bigint NOT NULL
);
CREATE TABLE resident_replay_admission(
  job_id uuid PRIMARY KEY REFERENCES jobs(id), tenant_id uuid UNIQUE NOT NULL,
  claim_token uuid NOT NULL, claim_fence bigint NOT NULL
);
CREATE TABLE resident_replay_exec_events(
  job_id uuid NOT NULL REFERENCES jobs(id), cursor integer NOT NULL, claim_fence bigint NOT NULL,
  seat integer NOT NULL, lease_token uuid NOT NULL, lease_fence bigint NOT NULL,
  chained_result text NOT NULL, recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(job_id,cursor)
);`;

export async function stage(claim: Claim, inputDigest: string, deadline: number, permits: readonly ComputeResourceLease[]): Promise<Progress | undefined> {
  if (permits.length < 1 || permits.length > 2) throw new Error("Invalid preparation seat count");
  const result = await getPool().query<Progress & { staged: boolean }>(`
    WITH authorized AS (
      SELECT j.id,j.tenant_id,j.claim_token,j.claim_fence,extract(epoch FROM j.lease_expires_at)*1000 claim_until_ms
        FROM jobs j JOIN resident_replay_progress p ON p.job_id=j.id
       WHERE j.id=$1 AND j.tenant_id=$2 AND j.claim_token=$3 AND j.claim_fence=$4
         AND j.status='running' AND j.lease_expires_at>clock_timestamp()
         AND p.input_digest=$5 AND p.deadline_ms=$6 AND p.deadline_ms>1000*extract(epoch FROM clock_timestamp())
         AND $9::int=(SELECT count(*) FROM compute_resource_leases l
            JOIN jsonb_to_recordset($7::jsonb) t(token uuid,fence bigint,owner text)
              ON l.lease_token=t.token AND l.fence=t.fence AND l.owner_id=t.owner
           WHERE l.resource_key=$8 AND l.released_at IS NULL AND l.expires_at>clock_timestamp())
       FOR UPDATE OF j
    ), staged AS (
      INSERT INTO resident_replay_admission(job_id,tenant_id,claim_token,claim_fence)
      SELECT id,tenant_id,claim_token,claim_fence FROM authorized
      ON CONFLICT DO NOTHING RETURNING job_id
    )
    SELECT p.cursor,p.chain,p.deadline_ms,p.input_digest,a.claim_until_ms,s.job_id IS NOT NULL staged
      FROM authorized a JOIN resident_replay_progress p ON p.job_id=a.id LEFT JOIN staged s ON s.job_id=a.id`,
  [claim.jobId, claim.tenantId, claim.claimToken, claim.claimFence, inputDigest, deadline,
    JSON.stringify(permits.map(lease => ({ token: lease.token, fence: lease.fence, owner: lease.ownerId }))), resourceKey, permits.length]);
  const row = result.rows[0];
  if (!row) throw new Error("Pure work preparation fence or original binding changed");
  return row.staged ? row : undefined;
}

export async function validateDispatch(claim: Claim, permit: ComputeResourceLease, input: string, frontier: number, seat: number) {
  const result = await getPool().query(`
    SELECT j.id FROM jobs j JOIN resident_replay_admission a ON a.job_id=j.id
      JOIN resident_replay_progress p ON p.job_id=j.id
      JOIN compute_resource_leases l ON l.lease_token=$4 AND l.fence=$5 AND l.owner_id=$6
       AND l.resource_key=$7 AND l.released_at IS NULL AND l.expires_at>clock_timestamp()
      JOIN resident_replay_seats s ON s.token=l.lease_token AND s.fence=l.fence AND s.owner_id=l.owner_id
       AND s.seat=$10 AND s.observed_closed_at IS NULL
     WHERE j.id=$1 AND j.status='running' AND j.claim_token=$2 AND j.claim_fence=$3 AND j.lease_expires_at>clock_timestamp()
       AND a.tenant_id=j.tenant_id AND a.claim_token=j.claim_token AND a.claim_fence=j.claim_fence
       AND p.input_digest=$8 AND p.cursor=$9 AND p.deadline_ms>1000*extract(epoch FROM clock_timestamp())`,
    [claim.jobId, claim.claimToken, claim.claimFence, permit.token, permit.fence, permit.ownerId, resourceKey, input, frontier, seat]);
  if (result.rowCount !== 1) throw new Error("Resident execution dispatch fence lost");
}

export function checkpoint(claim: Claim, permit: ComputeResourceLease, progress: Progress, chain: string, seat: number) {
  return checkpointBatch(claim, permit, progress, [chain], seat);
}

/** The verified units form one consecutive prefix. Persist the frontier and
 * every original audit cursor in the same fenced transaction. */
export async function checkpointBatch(claim: Claim, permit: ComputeResourceLease, progress: Progress,
  chains: readonly string[], seat: number) {
  if (!chains.length || chains.length > 8) throw new Error("Unbounded resident checkpoint");
  const next = await getPool().query(`
    WITH authorized AS MATERIALIZED (
      SELECT j.id FROM jobs j JOIN resident_replay_admission a ON a.job_id=j.id
        JOIN compute_resource_leases l ON l.lease_token=$7 AND l.fence=$8 AND l.owner_id=$9
         AND l.resource_key=$10 AND l.released_at IS NULL AND l.expires_at>clock_timestamp()
        JOIN resident_replay_seats s ON s.token=l.lease_token AND s.fence=l.fence AND s.owner_id=l.owner_id
         AND s.seat=$13 AND s.observed_closed_at IS NULL
       WHERE j.id=$1 AND j.status='running' AND j.claim_token=$2 AND j.claim_fence=$3
         AND j.lease_expires_at>clock_timestamp() AND a.tenant_id=j.tenant_id
         AND a.claim_token=$2 AND a.claim_fence=$3
         AND $4::int+cardinality($14::text[])<=jsonb_array_length(j.payload->'units')
       FOR UPDATE OF j FOR SHARE OF s
    ), advanced AS (
      UPDATE resident_replay_progress p SET cursor=p.cursor+cardinality($14::text[]),chain=$6
       FROM authorized a WHERE p.job_id=a.id AND p.cursor=$4 AND p.chain=$5
         AND p.input_digest=$11 AND p.deadline_ms=$12 AND p.deadline_ms>1000*extract(epoch FROM clock_timestamp())
      RETURNING p.job_id,p.cursor,p.chain
    )
    INSERT INTO resident_replay_exec_events(job_id,cursor,claim_fence,seat,lease_token,lease_fence,chained_result)
    SELECT job_id,$4+cuts.ordinal,$3,$13,$7,$8,cuts.chain
    FROM advanced CROSS JOIN unnest($14::text[]) WITH ORDINALITY AS cuts(chain,ordinal) RETURNING cursor`,
    [claim.jobId, claim.claimToken, claim.claimFence, progress.cursor, progress.chain, chains.at(-1),
      permit.token, permit.fence, permit.ownerId, resourceKey, progress.input_digest, progress.deadline_ms, seat, chains]);
  if (next.rowCount !== chains.length) throw new Error("Resident continuation fence lost");
}

export async function unstage(claim: Claim) {
  const result = await getPool().query(
    "DELETE FROM resident_replay_admission WHERE job_id=$1 AND claim_token=$2 AND claim_fence=$3",
    [claim.jobId, claim.claimToken, claim.claimFence]);
  assert.equal(result.rowCount, 1, "Original staged tenant reservation already changed");
}

export async function enroll(admin: pg.Client) {
  await admin.query(schema);
  for (const [kind, type] of Object.entries(jobTypes)) {
    await admin.query(`INSERT INTO compute_job_type_policies(job_type,default_class,allowed_classes,
      classification_rule,tenant_scope,obligation_kind,policy_revision,rationale)
      VALUES($1,$2,ARRAY[$2::text],'fixed','tenant','required',1,'Resident pure work replay')`, [type, kind]);
  }
  await admin.query(`INSERT INTO compute_resource_policies(resource_key,capacity,per_tenant_capacity,interactive_reserve,lease_seconds,source)
    VALUES($1,2,1,1,120,'Resident replay CPU seats')`, [resourceKey]);
}
