import { z } from "zod";
import type { PeClient } from "../repository";
import { PeDomainError } from "../types";

const statement = z.string().trim().min(1).max(800);
const returnBps = z.number().int().min(-10_000).max(1_000_000);

// The event is observable for a declined target too. Do not label a target's
// performance as the return the fund could have earned by owning it.
export const CapitalForecastSchema = z.object({
  horizon: z.string().datetime().refine(value => !/\.\d{4,}Z$/.test(value)),
  benchmark: z.string().trim().min(1).max(120),
  currency: z.string().regex(/^[A-Z]{3}$/),
  probabilityTargetBeatsBenchmark: z.number().min(0).max(1),
  expectedTargetReturnBps: returnBps,
  lowReturnBps: returnBps,
  highReturnBps: returnBps,
  regime: z.enum(["expansion", "contraction", "stress", "transition", "unknown"]),
  risk: z.enum(["underwriting", "pricing", "diligence", "timing", "execution", "financing", "negotiation"]),
  thesis: statement,
  competingExplanation: statement,
  criticalAssumption: statement,
  reversalCondition: statement,
  alternatives: z.array(z.object({
    action: z.enum(["acquire", "follow_on", "operate", "refinance", "divest", "retain_cash", "renegotiate"]),
    terms: statement,
    expectedReturnBps: returnBps,
    downsideBps: returnBps,
  }).strict()).min(1).max(8),
}).strict();

export type CapitalForecast = z.infer<typeof CapitalForecastSchema>;

export function parseForecast(value: unknown): CapitalForecast | undefined {
  if (value === undefined) return;
  const result = CapitalForecastSchema.safeParse(value);
  if (!result.success || result.data.lowReturnBps > result.data.expectedTargetReturnBps
      || result.data.expectedTargetReturnBps > result.data.highReturnBps
      || result.data.alternatives.some(a => a.downsideBps > a.expectedReturnBps)) {
    throw new PeDomainError("IC_INVALID_INPUT", "Check the forecast, competing terms and downside ranges.");
  }
  return result.data;
}

/** Pin identities inside finalization's serializable snapshot. Replaying by
 * wall clock alone could pick up concurrent or backdated revisions. The
 * snapshot bytes remain with the canonical owner, under its access checks. */
export async function decisionBasisTx(client: PeClient, tenantId: string, caseId: string) {
  const result = await client.query<{ kind: string; id: string; version: number; hash: string | null }>(
    `WITH basis AS (
        SELECT 'pe_investment_case' kind,id,version FROM finnor_os.pe_investment_cases WHERE tenant_id=$1 AND id=$2
        UNION ALL SELECT 'pe_thesis',id,version FROM finnor_os.pe_theses
          WHERE tenant_id=$1 AND investment_case_id=$2 AND state='active'
        UNION ALL SELECT 'pe_assumption',id,version FROM finnor_os.pe_assumptions
          WHERE tenant_id=$1 AND investment_case_id=$2 AND state='active'
      )
      SELECT b.kind,b.id,v.entity_version AS version,v.snapshot_hash hash FROM basis b
      LEFT JOIN LATERAL (
        SELECT entity_version,snapshot_hash,snapshot FROM finnor_os.canonical_entity_versions
        WHERE tenant_id=$1 AND entity_type=b.kind AND entity_id=b.id
        ORDER BY entity_version DESC LIMIT 1
      ) v ON v.snapshot->>'version'=b.version::text
        AND v.snapshot_hash=encode(pg_catalog.sha256(convert_to(v.snapshot::text,'UTF8')),'hex')
      ORDER BY b.kind,b.id`, [tenantId, caseId]);
  if (!result.rows.length || result.rows.some(row => !row.hash)) {
    throw new PeDomainError("IC_HISTORY_HASH_MISMATCH", "The current investment basis has an unrecorded revision.");
  }
  return result.rows;
}
