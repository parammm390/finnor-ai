import { z } from "zod";
import type { PoolClient } from "pg";
import type { AcceptedMandate } from "../../../shared-types/src/mandate-v1";
import type { MandateRevision } from "../../../shared-types/src/mission-ports";
import type { Origin } from "../../../shared-types/src/mission-evidence";
import { observationRows } from "./exports";

// A receipt references the immutable question, never a label supplied by
// the planner. The source and the supporting register still need current
// read rights. A response must not become a general-purpose report.
const request = z.strictObject({
  version: z.literal(1), workId: z.string().uuid(), workInputId: z.string().uuid(),
  revision: z.int().positive().max(2147483647), evidenceDigest: z.string().regex(/^[a-f0-9]{64}$/),
  versionId: z.string().uuid(), row: z.int().min(1).max(4096),
});
type Target = { intake: string; row: number; process: string; route: string; dependencies: string[] };
type Receipt = { version_id: string; source_id: string; version_number: number; committed_at: Date | null;
  snapshot: Record<string, unknown>; source_type: string; checked_at: Date; as_of: Date };
type Probe = { revision: number; evidence: string; committed: Date | null; company: string;
  process: string; intake: string; row: number; route: string; dependencies: string[] };

export async function permittedReplies(client: PoolClient, m: AcceptedMandate, head: MandateRevision, authority: number,
  rows: Receipt[], originals: ReadonlyMap<string,Origin>, companies: ReadonlyMap<string,string>) {
  const targets = new Map<string,Target>();
  const replies = rows.flatMap(row => {
    const pin = request.safeParse(row.snapshot.responseTo);
    if (!pin.success || pin.data.workId !== m.workId || pin.data.workInputId !== m.workInputId ||
        pin.data.revision > head.revision || row.source_type !== "tenant_observation" || !row.committed_at ||
        !companies.has(row.version_id) || originals.get(row.version_id)?.derivedFrom.length !== 0) return [];
    return [{ row, pin: pin.data }];
  });
  if (!replies.length) return targets;
  const { rows: probes } = await client.query<Probe>(`
    SELECT r.revision,r.body->>'evidenceDigest' AS evidence,
      CASE WHEN current_setting('track_commit_timestamp')='on' THEN pg_xact_commit_timestamp(r.xmin) END AS committed,
      j->>'companyId' AS company, j->>'process' AS process,j#>>'{probe,versionId}' AS intake,
      (j#>>'{probe,row}')::int AS row,j#>>'{probe,route}' AS route,
      ARRAY(SELECT jsonb_array_elements_text((j->'tickets') || (j->'registers') || (j->'outcomes')
        || coalesce(j->'controls','[]'::jsonb))) AS dependencies
    FROM finnor_os.work_mandate_revisions r
    CROSS JOIN LATERAL jsonb_array_elements(r.body#>'{fieldEvidence,journeys}') j
    WHERE r.tenant_id=$1 AND r.work_id=$2 AND r.loop_id=$3 AND r.work_input_id=$4 AND r.owner_id=$5
      AND r.generation=$6 AND r.revision=ANY($7::int[]) AND j ? 'probe'
      AND r.body#>>'{fieldEvidence,limited}'='false' AND r.body->>'authorityRevision'=$8
      AND coalesce(r.body#>>'{policy,epoch}','1')=$9`,
    [m.tenantId, m.workId, m.loopId, m.workInputId, head.ownerId, head.generation,
      [...new Set(replies.map(q => q.pin.revision))], String(authority), String(head.policy?.epoch ?? 1)]);
  const deadline = Math.min(Date.parse(m.grant.controllerDeadline), m.period ? Date.parse(m.period.endAt) : Infinity);
  for (const { row, pin } of replies) {
    if (!row.committed_at) continue;
    const matches = probes.filter(p => p.revision === pin.revision && p.evidence === pin.evidenceDigest &&
      p.company === companies.get(row.version_id) && p.intake === pin.versionId && p.row === pin.row);
    const question = matches[0], at = question?.committed;
    if (matches.length !== 1 || !question || !at || +row.committed_at <= +at || +row.as_of <= +at ||
        +row.committed_at >= deadline || +row.as_of >= deadline ||
        question.dependencies.some(id => originals.get(id)?.derivedFrom.length !== 0 ||
          originals.get(id)?.sourceId === row.source_id || companies.get(id) !== question.company)) continue;
    targets.set(row.version_id, question);
  }
  return targets;
}

const key = z.object({ caseId: z.string(), process: z.string(), route: z.string() });
const response = z.strictObject({ caseId: z.string(), process: z.string(), currency: z.string(),
  occurredAt: z.string(), contribution: z.string(), status: z.string(), competitorId: z.string().optional() });

export function answers(target: Target, content: string, bodies: ReadonlyMap<string,string>) {
  const intake = bodies.get(target.intake);
  if (!intake) return false;
  const requested = key.safeParse(observationRows(intake)?.[target.row-1]);
  const rows = observationRows(content);
  if (!requested.success || rows?.length !== 1 || requested.data.process !== target.process ||
      requested.data.route !== target.route) return false;
  const answer = response.safeParse(rows[0]);
  return answer.success && answer.data.caseId === requested.data.caseId && answer.data.process === target.process;
}
