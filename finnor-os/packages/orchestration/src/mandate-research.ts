import type { PoolClient } from "pg";
import { canExerciseAuthorityTx } from "../../authority/src/index";
import type { TenantContext } from "../../shared-types/src/index";
import type { AcceptedMandate } from "../../shared-types/src/mandate-v1";
import type { ResearchSignal, StrategyProposal } from "../../shared-types/src/mission-ports";
import { sha256 } from "../../planning/src/canonical";
import { decimal, fixed } from "./mandate-intake";

// Work-scoped, lexical recall. Keep untrusted document text out of decision
// instructions. No external embedding, cross-employee thread or model call.
export async function recallMissionEvidenceTx(client: PoolClient, ctx: TenantContext, m: AcceptedMandate, sealed: string[] = []): Promise<ResearchSignal[]> {
  if (!m.root) return [];
  const { rows } = await client.query<{ source_id: string; version_id: string; content_hash: string }>(`
    SELECT DISTINCT c.source_id, c.version_id, v.content_hash
    FROM finnor_os.evidence_chunks c
    JOIN finnor_os.evidence_sources s ON s.tenant_id=c.tenant_id AND s.id=c.source_id
    JOIN finnor_os.evidence_source_versions v ON v.tenant_id=c.tenant_id AND v.id=c.version_id AND v.source_id=c.source_id
    WHERE c.tenant_id=$1 AND c.scope='tenant' AND s.scope='tenant' AND v.scope='tenant'
      AND s.source_type <> 'primary_record' AND NOT (s.id=ANY($3::uuid[])) AND c.entity_refs @> $2::jsonb AND v.as_of<=statement_timestamp()
      AND NOT EXISTS (SELECT 1 FROM finnor_os.evidence_source_versions newer
        WHERE newer.tenant_id=c.tenant_id AND newer.source_id=c.source_id AND newer.version_number>v.version_number
          AND newer.as_of<=statement_timestamp())
    ORDER BY c.source_id,c.version_id LIMIT 8`, [m.tenantId, JSON.stringify([{ type: m.root.entityType, id: m.root.entityId }]), sealed]);
  const signals: ResearchSignal[] = [];
  for (const row of rows) {
    if (!await canExerciseAuthorityTx(ctx, { operation: "query", capability: "query:evidence_source",
      resource: { type: "evidence_source", id: row.source_id }, risk: "low", workId: m.workId }, client)) continue;
    const { rows: [version] } = await client.query<{ excerpt: string }>(`SELECT left(content,8192) AS excerpt
      FROM finnor_os.evidence_source_versions WHERE tenant_id=$1 AND source_id=$2 AND id=$3 AND content_hash=$4`,
    [m.tenantId, row.source_id, row.version_id, row.content_hash]);
    if (!version) continue;
    const flags = {
      price: /\b(invoice|billing|discount|refund|pricing|invoiced)\b/i,
      cost: /\b(procurement|suppl(?:ier|y)|rebate|purchasing|freight)\b/i,
      capacity: /\b(capacity|vacancy|idle|downtime|utilization)\b/i,
      renewal: /\b(retention|churn|renewal|cancellation)\b/i,
    };
    const topics = Object.entries(flags).filter(([, rx]) => rx.test(version.excerpt)).map(([key]) => key);
    if (topics.length) signals.push({ sourceId: row.source_id, versionId: row.version_id, contentHash: row.content_hash, topics });
  }
  return signals;
}

// Exact break-even sensitivity, computed independently from each proposed
// estimate. Losing the most valuable exposure is a stress, never a forecast.
export function stressBundle(proposals: StrategyProposal[], selected: string[], gap: string | null) {
  const chosen = proposals.filter(p => selected.includes(p.key) && p.projectedNet !== null && !p.objections.length);
  const amounts = chosen.map(p => fixed(p.projectedNet!));
  const contribution = amounts.reduce((a,b) => a+b, 0n);
  const worstLoss = amounts.reduce((a,b) => a>b ? a : b, 0n);
  const after = contribution - worstLoss;
  const required = gap === null ? null : fixed(gap) - after;
  return { version: 1 as const, scenario: "largest_exposure_lost" as const,
    contribution: decimal(contribution), afterLoss: decimal(after),
    remaining: required === null ? null : decimal(required > 0n ? required : 0n) };
}

export function draftInvestigationMethod(inputId: string, constraint: string, evidenceDigest: string) {
  const content = [
    "---", "name: verify-eligible-population", "version: 1", "status: draft", "---",
    "# Establish the eligible population", "",
    "1. Require current read access and bind the perimeter and comparator to the original input " + inputId + ".",
    "2. Check the recorded constraint. " + constraint + ".",
    "3. Reconcile a sample of delivered units, reversals and costs to a separate control source.",
    "4. Test displacement and the loss of the largest exposure against every dated obligation.",
    "5. Return source identities and gaps. Leave unsupported amounts unavailable. Do not dispatch effects.",
    "", "Evidence revision " + evidenceDigest, "",
  ].join("\n");
  return { file: "SKILL.md" as const, version: 1 as const, content, digest: sha256(content), status: "draft" as const };
}
