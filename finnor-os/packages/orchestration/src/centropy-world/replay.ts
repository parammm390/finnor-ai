import { transactionClient, type Db } from "@finnor/db";
import { lockCurrentAuthorityTx } from "../../../authority/src/index";
import { connectedEvidenceAvailable } from "../../../security/src/connections";
import { Instant } from "../../../shared-types/src/mandate-v1";
import { MissionEvidence, type Journey } from "../../../shared-types/src/mission-evidence";
import type { TenantContext } from "../../../shared-types/src/index";


export function journeyVersions(j: Journey) {
  return new Set([...j.tickets,...j.registers,...j.outcomes,...j.controls ?? [],...j.disputed ?? [],
    ...j.split?.queues ?? [],...j.split?.dispatches ?? [],...j.split?.returns ?? [],
    ...j.perimeter?.frames ?? [],...j.perimeter?.witnesses ?? [],...j.perimeter?.anchors ?? []]);
}

// An immutable inspection, never a second controller or a historical grant.
// First use is the first *committed* cut for this owner, input and epoch.
// Never return past proposals or instructions, even to the current owner.
export async function replayWorldEvidenceTx(db: Db, ctx: TenantContext, workId: string, asOf: string) {
  if (!Instant.safeParse(asOf).success || ctx.role!=="owner" || ctx.employeeId!==ctx.userId) return null;
  const {readMandateProgressTx} = await import("../mandate-progress");
  const current = await readMandateProgressTx(db,ctx,workId);
  if (!current?.fieldEvidence || current.fieldEvidence.limited || !current.mandate.root) return null;
  const client = transactionClient(db), m = current.mandate;
  const args = [ctx.tenantId,workId,m.loopId,m.workInputId,ctx.userId,current.generation,
    String(current.policy?.epoch ?? 1),asOf,current.revision];
  const {rows:[record]} = await client.query<{cut:unknown; revision:number; committed:Date|null; authority:string;
    digest:string; first_use:Record<string,string|null>}>(`
    WITH history AS MATERIALIZED (
      SELECT revision,body, CASE WHEN current_setting('track_commit_timestamp')='on'
        THEN pg_xact_commit_timestamp(xmin) END AS stamp
      FROM finnor_os.work_mandate_revisions
      WHERE tenant_id=$1 AND work_id=$2 AND loop_id=$3 AND work_input_id=$4 AND owner_id=$5
        AND generation=$6 AND coalesce(body#>>'{policy,epoch}','1')=$7 AND revision<=$9
    ), chosen AS (
      SELECT * FROM history WHERE stamp<=$8::timestamptz AND $8::timestamptz<=statement_timestamp()
        AND NOT EXISTS (SELECT FROM history WHERE stamp IS NULL)
      ORDER BY revision DESC LIMIT 1
    )
    SELECT c.revision,c.stamp AS committed,c.body->'fieldEvidence' AS cut,
      c.body->>'authorityRevision' AS authority,c.body->>'evidenceDigest' AS digest,
      (SELECT jsonb_object_agg(v,first_at) FROM (
        SELECT o->>'versionId' AS v,min(h.stamp) AS first_at FROM history h
        CROSS JOIN LATERAL jsonb_array_elements(h.body#>'{fieldEvidence,origins}') o
        WHERE h.revision<=c.revision AND h.body#>>'{fieldEvidence,limited}'='false'
        GROUP BY 1) uses) AS first_use
    FROM chosen c`,args);
  if (!record?.committed || record.authority !== String(current.authorityRevision)) return null;
  const parsed = MissionEvidence.safeParse(record.cut);
  if (!parsed.success || parsed.data.limited || !parsed.data.origins.length) return null;
  const cut = parsed.data;
  const live = new Map(current.fieldEvidence.origins.map(o=>[o.sourceId,o]));
  const versions = cut.origins.map(o=>o.versionId);
  const replacements = new Map<string,string>();
  for (const o of cut.origins) {
    const next = live.get(o.sourceId);
    if (!next || (o.expiresAt && Date.parse(o.expiresAt)<=Date.now()) || !record.first_use?.[o.versionId]) return null;
    if (next.versionId !== o.versionId) replacements.set(o.versionId,next.versionId);
  }
  // An edition can change audience. Require identical original/current
  // entity bindings and the connected reader's consent on the older version.
  const checked = await client.query(`
    SELECT old.version_id FROM finnor_os.evidence_chunks old
    JOIN unnest($2::uuid[],$3::uuid[],$4::uuid[]) x(prior,fresh,source)
      ON old.version_id=x.prior AND old.source_id=x.source
    JOIN finnor_os.evidence_chunks fresh ON fresh.tenant_id=old.tenant_id AND fresh.version_id=x.fresh
      AND fresh.source_id=x.source AND fresh.ordinal=1 AND fresh.scope='tenant'
    WHERE old.tenant_id=$1 AND old.scope='tenant' AND old.ordinal=1 AND old.entity_refs=fresh.entity_refs`,
    [ctx.tenantId,versions,cut.origins.map(o=>live.get(o.sourceId)!.versionId),cut.origins.map(o=>o.sourceId)]);
  if (checked.rowCount!==versions.length || !await connectedEvidenceAvailable({tenantId:ctx.tenantId,actorId:ctx.userId,
    root:current.mandate.root,sourceIds:cut.origins.map(o=>o.sourceId),versionIds:versions},client) ||
    await lockCurrentAuthorityTx(ctx,client)!==current.authorityRevision ||
    current.fieldEvidence.recheckAt && Date.parse(current.fieldEvidence.recheckAt)<=Date.now()) return null;
  const changes = cut.journeys.flatMap(j=>{
    const changed = [...journeyVersions(j)].filter(id=>replacements.has(id));
    return changed.length ? [{basis:j.forecast.basis,replaced:changed.map(id=>({from:id,to:replacements.get(id)!}))}] : [];
  });
  return {revision:record.revision,committedAt:record.committed.toISOString(),ownerId:ctx.userId,workId,
    workInputId:m.workInputId,generation:current.generation,policyEpoch:current.policy?.epoch ?? 1,
    authorityRevision:current.authorityRevision,evidenceDigest:record.digest,cut,changes,
    uses:cut.origins.map(o=>({versionId:o.versionId,firstCommittedAt:new Date(record.first_use[o.versionId]!).toISOString()}))};
}
