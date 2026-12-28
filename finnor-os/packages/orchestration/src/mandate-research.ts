import { createHash } from "node:crypto";
import { volumeChange } from "./strategy-credit";
import { unrelatedTable, type OperatingSource } from "./strategy-operations";
import type { PoolClient } from "pg";
import { canExerciseAuthorityTx } from "../../authority/src/index";
import type { TenantContext } from "../../shared-types/src/index";
import type { AcceptedMandate } from "../../shared-types/src/mandate-v1";
import type { ResearchSignal, StrategyProposal } from "../../shared-types/src/mission-ports";
import { sha256 } from "../../planning/src/canonical";
import { decimal, fixed } from "./mandate-intake";

// Work-scoped, lexical recall. Keep untrusted document text out of decision
// instructions. No external embedding, cross-employee thread or model call.
export async function recallMissionEvidenceTx(client: PoolClient, ctx: TenantContext, m: AcceptedMandate,
  exports?: OperatingSource[]): Promise<ResearchSignal[]> {
  if (!m.root) return [];
  const { rows } = await client.query<{ source_id: string; version_id: string; content_hash: string }>(`
    SELECT DISTINCT c.source_id, c.version_id, v.content_hash
    FROM finnor_os.evidence_chunks c
    JOIN finnor_os.evidence_sources s ON s.tenant_id=c.tenant_id AND s.id=c.source_id
    JOIN finnor_os.evidence_source_versions v ON v.tenant_id=c.tenant_id AND v.id=c.version_id AND v.source_id=c.source_id
    WHERE c.tenant_id=$1 AND c.scope='tenant' AND s.scope='tenant' AND v.scope='tenant'
      AND s.source_type <> 'primary_record' AND c.entity_refs @> $2::jsonb AND v.as_of<=statement_timestamp()
      AND NOT EXISTS (SELECT 1 FROM finnor_os.evidence_source_versions newer
        WHERE newer.tenant_id=c.tenant_id AND newer.source_id=c.source_id AND newer.version_number>v.version_number
          AND newer.as_of<=statement_timestamp())
    ORDER BY c.source_id,c.version_id LIMIT 9`, [m.tenantId, JSON.stringify([{ type: m.root.entityType, id: m.root.entityId }])]);
  // A partial register might omit the withdrawal of a right or a cost.
  // Preserve lexical recall but withhold the comparison on a truncated cut.
  const signals: ResearchSignal[] = [];
  const canPrice = exports && m.basis && rows.length <= 8 && ctx.role === "owner" && ctx.employeeId === ctx.userId;
  const counts: ResearchSignal[] = [];
  const contracts: (ResearchSignal & { content: string })[] = [];
  for (const row of rows.slice(0,8)) {
    if (!await canExerciseAuthorityTx(ctx, { operation: "query", capability: "query:evidence_source",
      resource: { type: "evidence_source", id: row.source_id }, risk: "low", workId: m.workId }, client)) continue;
    const { rows: [version] } = await client.query<{ excerpt: string; original: boolean; register: unknown; count_source: boolean }>(`
      SELECT left(v.content,8192) AS excerpt,
        ($5 AND s.source_type='tenant_observation' AND s.scope='tenant' AND v.scope='tenant'
          AND s.metadata = '{}'::jsonb AND v.snapshot='{}'::jsonb AND v.retrieved_at<=statement_timestamp()
          AND v.created_at<=statement_timestamp() AND NOT EXISTS (SELECT 1 FROM finnor_os.evidence_chunks x
            WHERE x.tenant_id=v.tenant_id AND x.source_id=v.source_id AND x.version_id=v.id
              AND (x.entity_refs IS DISTINCT FROM $7::jsonb OR x.time_refs IS DISTINCT FROM '[]'::jsonb))) AS original,
        CASE WHEN $5 AND s.source_type='tenant_observation' THEN EXISTS (
          SELECT 1 FROM finnor_os.pe_metric_observations o
          JOIN finnor_os.pe_metric_series series ON series.tenant_id=o.tenant_id AND series.id=o.metric_series_id
          WHERE o.tenant_id=v.tenant_id AND o.evidence_source_id=v.source_id AND o.evidence_version_id=v.id
            AND series.subject_type='external_organization' AND series.subject_id::text=$6 AND series.active
            AND series.unit='available_units' AND series.frequency='instant' AND o.superseded_at IS NULL
            AND o.period_start=o.period_end AND o.period_end<=statement_timestamp()
          ) ELSE false END AS count_source,
        CASE WHEN $5 AND s.source_type='tenant_observation' AND v.snapshot->>'companyId'=$6
          AND v.snapshot ?| ARRAY['stock','orders','movements','batches','terms','rows']
          AND NOT EXISTS (SELECT 1 FROM finnor_os.evidence_chunks x WHERE x.tenant_id=v.tenant_id
            AND x.source_id=v.source_id AND x.version_id=v.id AND x.entity_refs IS DISTINCT FROM $7::jsonb)
          THEN CASE WHEN octet_length(v.snapshot::text)<=65536 THEN v.snapshot ELSE '{}'::jsonb END END AS register
      FROM finnor_os.evidence_source_versions v JOIN finnor_os.evidence_sources s
        ON s.tenant_id=v.tenant_id AND s.id=v.source_id
      WHERE v.tenant_id=$1 AND v.source_id=$2 AND v.id=$3 AND v.content_hash=$4`,
    [m.tenantId, row.source_id, row.version_id, row.content_hash, Boolean(canPrice), m.basis?.companyId ?? null,
      JSON.stringify([{ type: m.root.entityType, id: m.root.entityId }])]);
    if (!version) continue;
    const flags = {
      price: /\b(invoice|billing|discount|refund|pricing|invoiced)\b/i,
      cost: /\b(procurement|suppl(?:ier|y)|rebate|purchasing|freight)\b/i,
      capacity: /\b(capacity|vacancy|idle|downtime|utilization)\b/i,
      renewal: /\b(retention|churn|renewal|cancellation)\b/i,
    };
    const topics = Object.entries(flags).filter(([, rx]) => rx.test(version.excerpt)).map(([key]) => key);
    const operating = version.register && !unrelatedTable(version.register);
    if (operating) exports?.push({ version: row.version_id, snapshot: version.register });
    const signal = { sourceId: row.source_id, versionId: row.version_id, contentHash: row.content_hash, topics };
    if (version.original && createHash("sha256").update(version.excerpt).digest("hex") === row.content_hash)
      contracts.push({ ...signal, content:version.excerpt });
    if (topics.length || operating) signals.push(signal);
    else if (version.count_source) counts.push(signal);
  }
  const volume = volumeChange(m, contracts, Date.now());
  if (volume) for (const row of contracts) {
    if (!volume.versions.includes(row.versionId)) continue;
    const { content: _content, ...signal } = row;
    if (!signals.some(x => x.versionId === row.versionId)) signals.push(signal);
    if (row.versionId === volume.versions[0]) signals.find(x => x.versionId === row.versionId)!.volume = volume;
  }
  // Only the observation identity wakes an active comparison. Read the
  // measured value through the authorized, metered world-state query.
  return exports?.length ? [...signals, ...counts] : signals;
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

export function draftInvestigationMethod(inputId: string, constraint: string, evidenceDigest: string,
  input?: NonNullable<StrategyProposal["production"]>["missingInput"]) {
  const content = [
    "---", "name: verify-eligible-population", "version: 1", "status: draft", "---",
    "# Establish the eligible population", "",
    "1. Require current read access and bind the perimeter and comparator to the original input " + inputId + ".",
    "2. Check the recorded constraint. " + constraint + ".",
    ...(input ? [
      "   Test whether " + input.extra + " additional units of " + input.sku + " can be released before " + input.by + ".",
      "   Verify the usable yield, current rights and displaced work. Keep existing obligations covered.",
      "   Stop if total incremental cost reaches " + input.costToTie + " or gross cash exceeds " + input.availableOutlay +
        " in the reporting currency. Reprice the orders before any commitment.",
    ] : []),
    "3. Reconcile a sample of delivered units, reversals and costs to a separate control source.",
    "4. Test displacement and the loss of the largest exposure against every dated obligation.",
    "5. Return source identities and gaps. Leave unsupported amounts unavailable. Do not dispatch effects.",
    "", "Evidence revision " + evidenceDigest, "",
  ].join("\n");
  return { file: "SKILL.md" as const, version: 1 as const, content, digest: sha256(content), status: "draft" as const };
}
